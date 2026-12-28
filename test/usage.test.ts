import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCredential } from "../server/cred.ts";
import { loadSelection, saveSelection } from "../server/selection.ts";
import {
	fetchReport,
	listAccounts,
	listWorkspacesForUsage,
	opencodeZenUsageSource,
} from "../server/usage.ts";
import { readFreshCredential } from "../server/plumbing.ts";
import type { Credential } from "../server/types.ts";
import { usageAccountInputSchema } from "../shared/schema.ts";
interface FetchCall {
	url: string;
	headers?: Record<string, string>;
}

const realFetch = globalThis.fetch;
let calls: FetchCall[] = [];
let responses: { status: number; body: unknown }[] = [];
let installed: string | null = null;

beforeEach(() => {
	installed = mkdtempSync(join(tmpdir(), "paseo-usage-"));
	process.env.XDG_DATA_HOME = installed;
	calls = [];
	responses = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const headers = init?.headers ? (init.headers as Record<string, string>) : undefined;
		calls.push({ url: String(input), headers });
		const next = responses.shift();
		if (!next) throw new Error(`unexpected fetch ${input}`);
		const text = typeof next.body === "string" ? next.body : JSON.stringify(next.body);
		return new Response(text, { status: next.status, headers: { "Content-Type": "application/json" } });
	}) as typeof fetch;
});

afterEach(() => {
	globalThis.fetch = realFetch;
	if (installed) {
		rmSync(installed, { recursive: true, force: true });
		installed = null;
	}
	delete process.env.XDG_DATA_HOME;
});

const credential = (overrides: Partial<Credential> = {}): Credential => ({
	access: "access",
	refresh: "refresh",
	expires: Date.now() + 3_600_000,
	identity: { email: "alice@example.com", sub: "user_alice" },
	storedAt: Date.now(),
	...overrides,
});

async function saveOnly(): Promise<void> {
	await saveCredential(credential());
}

async function respondOrgs(orgsResponse: unknown): Promise<void> {
	await saveCredential(credential());
	responses.push({ status: 200, body: orgsResponse });
}

describe("usageAccountInputSchema", () => {
	test("rejects empty workspaceId", () => {
		const parsed = usageAccountInputSchema.safeParse({});
		assert.strictEqual(parsed.success, false);
	});

	test("rejects extra fields", () => {
		const parsed = usageAccountInputSchema.safeParse({ workspaceId: "wrk_1", extra: true });
		assert.strictEqual(parsed.success, false);
	});

	test("accepts a workspace id only", () => {
		const parsed = usageAccountInputSchema.safeParse({ workspaceId: "wrk_1" });
		assert.strictEqual(parsed.success, true);
	});
});

describe("listAccounts", () => {
	test("returns [] when no credential is stored", async () => {
		const accounts = await listAccounts({ kind: "global" });
		assert.deepStrictEqual(accounts, []);
	});

	test("returns [] when scope is session and provider is not opencode", async () => {
		await respondOrgs([{ id: "wrk_1", name: "Only" }]);
		const accounts = await listAccounts({
			kind: "session",
			provider: "anthropic",
			env: {},
		});
		assert.deepStrictEqual(accounts, []);
	});

	test("returns one account per workspace with harness + label", async () => {
		await respondOrgs([
			{ id: "wrk_alpha", name: "Alpha" },
			{ id: "wrk_beta", name: "Beta" },
		]);
		const accounts = await listAccounts({ kind: "global" });
		assert.strictEqual(accounts.length, 2);
		assert.partialDeepStrictEqual(accounts[0], {
			harness: "opencode",
			label: "Alpha — alice@example.com",
			input: { workspaceId: "wrk_alpha" },
		});
		assert.strictEqual(accounts[1]?.label, "Beta — alice@example.com");
		assert.strictEqual(new Set(accounts.map((a) => a.key)).size, 2);
	});

	test("tolerates org response with `orgs` envelope", async () => {
		await respondOrgs({ orgs: [{ id: "wrk_env", name: "Enveloped" }] });
		const accounts = await listAccounts({ kind: "global" });
		assert.strictEqual(accounts.length, 1);
		assert.deepStrictEqual(accounts[0]?.input, { workspaceId: "wrk_env" });
	});
});

describe("fetchReport", () => {
	test("returns a window + balance per policy when the response is non-empty", async () => {
		await saveOnly();
		await saveSelection(["wrk_1"]);
		responses.push({
			status: 200,
			body: [
				{
					policyID: "policy_legacy_budget_88619",
					ruleID: "rule_legacy_budget_88619",
					limitDollars: 50,
					scope: "each",
					per: "set",
					spentDollars: 14.43382314,
					modelCount: 0,
				},
				{
					policyID: "policy_extra_budget_42",
					ruleID: "rule_extra_budget_42",
					limitDollars: 10,
					scope: "each",
					per: "set",
					spentDollars: 9,
					modelCount: 1,
				},
			],
		});
		const report = await fetchReport({ workspaceId: "wrk_1" });
		assert.strictEqual(report.status, "available");
		if (report.status === "available") {
			assert.strictEqual(report.windows.length, 2);
			assert.strictEqual(report.balances?.length, 2);
			const [first, second] = report.windows;
			assert.ok(first?.id.includes("rule_legacy_budget_88619"));
			assert.strictEqual(first?.label, "rule_legacy_budget_88619");
			assert.strictEqual(first?.shortLabel, "mo");
			assert.strictEqual(first?.summary, true);
			assert.ok(Math.abs((first?.usedPct ?? 0) - (14.43382314 / 50) * 100) < 5e-6);
			assert.strictEqual(second?.summary, undefined);
			const [firstBalance] = report.balances ?? [];
			assert.partialDeepStrictEqual(firstBalance, {
				unit: "usd",
				limit: 50,
				remaining: 50 - 14.43382314,
			});
		}
		assert.strictEqual(calls[0]?.headers?.["x-org-id"], "wrk_1");
		assert.ok(calls[0]?.url.includes("/api/policies/current-budgets"));
	});

	test("returns unavailable{no_quota} when the response is empty", async () => {
		await saveOnly();
		await saveSelection(["wrk_1"]);
		responses.push({ status: 200, body: [] });
		const report = await fetchReport({ workspaceId: "wrk_1" });
		assert.strictEqual(report.status, "unavailable");
		if (report.status === "unavailable" && report.problem.kind === "no_quota") {
			assert.match(report.problem.detail, /current-budgets/);
		} else {
			throw new Error("expected unavailable {no_quota}");
		}
	});

	test("returns unavailable{expired} on 401", async () => {
		await saveCredential(credential({ expires: Date.now() + 10 * 60_000 }));
		await saveSelection(["wrk_1"]);
		responses.push({ status: 401, body: { _tag: "Unauthorized" } });
		const report = await fetchReport({ workspaceId: "wrk_1" });
		assert.strictEqual(report.status, "unavailable");
		if (report.status === "unavailable" && report.problem.kind === "expired") {
			assert.strictEqual(typeof report.problem.expiresAt, "string");
		} else {
			throw new Error("expected unavailable {expired}");
		}
	});

	test("returns no_quota on 403", async () => {
		await saveCredential(credential({ expires: Date.now() + 10 * 60_000 }));
		await saveSelection(["wrk_1"]);
		responses.push({ status: 403, body: { _tag: "Forbidden" } });
		const report = await fetchReport({ workspaceId: "wrk_1" });
		assert.strictEqual(report.status, "unavailable");
		if (report.status === "unavailable" && report.problem.kind === "no_quota") {
			assert.strictEqual(typeof report.problem.detail, "string");
		} else {
			throw new Error("expected unavailable {no_quota}");
		}
	});

	test("returns error when input fails schema", async () => {
		const report = await fetchReport({});
		assert.strictEqual(report.status, "error");
	});

	test("returns error when response shape is unexpected", async () => {
		await saveOnly();
		await saveSelection(["wrk_1"]);
		responses.push({ status: 200, body: { _: "not an array" } });
		const report = await fetchReport({ workspaceId: "wrk_1" });
		assert.strictEqual(report.status, "error");
	});

	test("returns unavailable{no_quota} when the workspace is not on the watchlist", async () => {
		await saveOnly();
		await saveSelection(["wrk_other"]);
		const report = await fetchReport({ workspaceId: "wrk_1" });
		assert.strictEqual(report.status, "unavailable");
		if (report.status === "unavailable" && report.problem.kind === "no_quota") {
			assert.match(report.problem.detail, /watchlist/);
		} else {
			throw new Error("expected unavailable {no_quota}");
		}
		assert.strictEqual(calls.length, 0);
	});
});

describe("workspace watchlist", () => {
	test("listAccounts seeds selection.json with every org on first run", async () => {
		await respondOrgs([
			{ id: "wrk_alpha", name: "Alpha" },
			{ id: "wrk_beta", name: "Beta" },
		]);
		const accounts = await listAccounts({ kind: "global" });
		assert.strictEqual(accounts.length, 2);
		const selection = await loadSelection();
		assert.deepStrictEqual(selection?.workspaceIds, ["wrk_alpha", "wrk_beta"]);
	});

	test("listAccounts filters to the intersection of selection and /api/orgs", async () => {
		await respondOrgs([
			{ id: "wrk_alpha", name: "Alpha" },
			{ id: "wrk_beta", name: "Beta" },
		]);
		await saveSelection(["wrk_alpha", "wrk_ghost"]);
		const accounts = await listAccounts({ kind: "global" });
		assert.strictEqual(accounts.length, 1);
		assert.deepStrictEqual(accounts[0]?.input, { workspaceId: "wrk_alpha" });
	});

	test("listAccounts returns [] when selection has no overlap with /api/orgs", async () => {
		await respondOrgs([{ id: "wrk_alpha", name: "Alpha" }]);
		await saveSelection(["wrk_other"]);
		const accounts = await listAccounts({ kind: "global" });
		assert.deepStrictEqual(accounts, []);
	});

	test("listAccounts returns [] without seeding when /api/orgs is empty", async () => {
		await saveCredential(credential());
		responses.push({ status: 200, body: [] });
		const accounts = await listAccounts({ kind: "global" });
		assert.deepStrictEqual(accounts, []);
		assert.strictEqual(await loadSelection(), null);
	});

	test("listWorkspacesForUsage tags each entry with its selected state", async () => {
		await respondOrgs([
			{ id: "wrk_alpha", name: "Alpha" },
			{ id: "wrk_beta", name: "Beta" },
		]);
		await saveSelection(["wrk_alpha"]);
		const credentialSnap = credential();
		const result = await listWorkspacesForUsage(credentialSnap.access);
		assert.strictEqual(result.totalCount, 2);
		assert.deepStrictEqual(result.entries, [
			{ id: "wrk_alpha", name: "Alpha", selected: true, present: true },
			{ id: "wrk_beta", name: "Beta", selected: false, present: true },
		]);
	});

	test("listWorkspacesForUsage returns ghost entries for picks no longer in /api/orgs", async () => {
		await respondOrgs([{ id: "wrk_alpha", name: "Alpha" }]);
		await saveSelection(["wrk_alpha", "wrk_ghost"]);
		const credentialSnap = credential();
		const result = await listWorkspacesForUsage(credentialSnap.access);
		assert.strictEqual(result.totalCount, 1);
		assert.deepStrictEqual(result.entries, [
			{ id: "wrk_alpha", name: "Alpha", selected: true, present: true },
			{ id: "wrk_ghost", name: "wrk_ghost", selected: true, present: false },
		]);
	});

	test("listWorkspacesForUsage works after refreshing a near-expiry credential", async () => {
		await saveCredential(credential({ expires: Date.now() + 30_000, refresh: "rotating" }));
		responses.push({
			status: 200,
			body: { access_token: "rotated-acc", refresh_token: "rotated-ref", expires_in: 3600 },
		});
		responses.push({
			status: 200,
			body: [
				{ id: "wrk_alpha", name: "Alpha" },
				{ id: "wrk_beta", name: "Beta" },
			],
		});
		const fresh = await readFreshCredential();
		assert.notStrictEqual(fresh, null);
		const result = await listWorkspacesForUsage(fresh!.access);
		assert.strictEqual(result.totalCount, 2);
		assert.deepStrictEqual(result.entries.map((entry) => entry.id), ["wrk_alpha", "wrk_beta"]);
		const orgsCall = calls.find((call) => call.url.includes("/api/orgs"));
		assert.strictEqual((orgsCall?.headers as Record<string, string> | undefined)?.Authorization, "Bearer rotated-acc");
	});
});

describe("opencodeZenUsageSource", () => {
	test("points at an icon file that ships with the plugin", () => {
		assert.strictEqual(opencodeZenUsageSource.icon, "icon.svg");
		assert.ok(existsSync(join(import.meta.dirname, "..", "icon.svg")));
	});
});