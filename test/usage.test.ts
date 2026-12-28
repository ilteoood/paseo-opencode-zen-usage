import { afterEach, beforeEach, describe, test, type TestContext } from "node:test";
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
	test("rejects empty workspaceId", (t: TestContext) => {
		const parsed = usageAccountInputSchema.safeParse({});
		t.assert.strictEqual(parsed.success, false);
	});

	test("rejects extra fields", (t: TestContext) => {
		const parsed = usageAccountInputSchema.safeParse({ workspaceId: "wrk_1", extra: true });
		t.assert.strictEqual(parsed.success, false);
	});

	test("accepts a workspace id only", (t: TestContext) => {
		const parsed = usageAccountInputSchema.safeParse({ workspaceId: "wrk_1" });
		t.assert.strictEqual(parsed.success, true);
	});
});

describe("listAccounts", () => {
	test("returns [] when no credential is stored", async (t: TestContext) => {
		const accounts = await listAccounts({ kind: "global" });
		t.assert.deepStrictEqual(accounts, []);
	});

	test("returns [] when scope is session and provider is not opencode", async (t: TestContext) => {
		await respondOrgs([{ id: "wrk_1", name: "Only" }]);
		const accounts = await listAccounts({
			kind: "session",
			provider: "anthropic",
			env: {},
		});
		t.assert.deepStrictEqual(accounts, []);
	});

	test("returns one account per workspace with harness + label", async (t: TestContext) => {
		await respondOrgs([
			{ id: "wrk_alpha", name: "Alpha" },
			{ id: "wrk_beta", name: "Beta" },
		]);
		const accounts = await listAccounts({ kind: "global" });
		t.assert.strictEqual(accounts.length, 2);
		t.assert.partialDeepStrictEqual(accounts[0], {
			harness: "opencode",
			label: "Alpha — alice@example.com",
			input: { workspaceId: "wrk_alpha" },
		});
		t.assert.strictEqual(accounts[1]?.label, "Beta — alice@example.com");
		t.assert.strictEqual(new Set(accounts.map((a) => a.key)).size, 2);
	});

	test("tolerates org response with `orgs` envelope", async (t: TestContext) => {
		await respondOrgs({ orgs: [{ id: "wrk_env", name: "Enveloped" }] });
		const accounts = await listAccounts({ kind: "global" });
		t.assert.strictEqual(accounts.length, 1);
		t.assert.deepStrictEqual(accounts[0]?.input, { workspaceId: "wrk_env" });
	});
});

describe("fetchReport", () => {
	test("returns a window + balance per policy when the response is non-empty", async (t: TestContext) => {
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
		t.assert.strictEqual(report.status, "available");
		if (report.status === "available") {
			t.assert.strictEqual(report.windows.length, 2);
			t.assert.strictEqual(report.balances?.length, 2);
			const [first, second] = report.windows;
			t.assert.ok(first?.id.includes("rule_legacy_budget_88619"));
			t.assert.strictEqual(first?.label, "rule_legacy_budget_88619");
			t.assert.strictEqual(first?.shortLabel, "mo");
			t.assert.strictEqual(first?.summary, true);
			t.assert.ok(Math.abs((first?.usedPct ?? 0) - (14.43382314 / 50) * 100) < 5e-6);
			t.assert.strictEqual(second?.summary, undefined);
			const [firstBalance] = report.balances ?? [];
			t.assert.partialDeepStrictEqual(firstBalance, {
				unit: "usd",
				limit: 50,
				remaining: 50 - 14.43382314,
			});
		}
		t.assert.strictEqual(calls[0]?.headers?.["x-org-id"], "wrk_1");
		t.assert.ok(calls[0]?.url.includes("/api/policies/current-budgets"));
	});

	test("returns unavailable{no_quota} when the response is empty", async (t: TestContext) => {
		await saveOnly();
		await saveSelection(["wrk_1"]);
		responses.push({ status: 200, body: [] });
		const report = await fetchReport({ workspaceId: "wrk_1" });
		t.assert.strictEqual(report.status, "unavailable");
		if (report.status === "unavailable" && report.problem.kind === "no_quota") {
			t.assert.match(report.problem.detail, /current-budgets/);
		} else {
			throw new Error("expected unavailable {no_quota}");
		}
	});

	test("returns unavailable{expired} on 401", async (t: TestContext) => {
		await saveCredential(credential({ expires: Date.now() + 10 * 60_000 }));
		await saveSelection(["wrk_1"]);
		responses.push({ status: 401, body: { _tag: "Unauthorized" } });
		const report = await fetchReport({ workspaceId: "wrk_1" });
		t.assert.strictEqual(report.status, "unavailable");
		if (report.status === "unavailable" && report.problem.kind === "expired") {
			t.assert.strictEqual(typeof report.problem.expiresAt, "string");
		} else {
			throw new Error("expected unavailable {expired}");
		}
	});

	test("returns no_quota on 403", async (t: TestContext) => {
		await saveCredential(credential({ expires: Date.now() + 10 * 60_000 }));
		await saveSelection(["wrk_1"]);
		responses.push({ status: 403, body: { _tag: "Forbidden" } });
		const report = await fetchReport({ workspaceId: "wrk_1" });
		t.assert.strictEqual(report.status, "unavailable");
		if (report.status === "unavailable" && report.problem.kind === "no_quota") {
			t.assert.strictEqual(typeof report.problem.detail, "string");
		} else {
			throw new Error("expected unavailable {no_quota}");
		}
	});

	test("returns error when input fails schema", async (t: TestContext) => {
		const report = await fetchReport({});
		t.assert.strictEqual(report.status, "error");
	});

	test("returns error when response shape is unexpected", async (t: TestContext) => {
		await saveOnly();
		await saveSelection(["wrk_1"]);
		responses.push({ status: 200, body: { _: "not an array" } });
		const report = await fetchReport({ workspaceId: "wrk_1" });
		t.assert.strictEqual(report.status, "error");
	});

	test("returns unavailable{no_quota} when the workspace is not on the watchlist", async (t: TestContext) => {
		await saveOnly();
		await saveSelection(["wrk_other"]);
		const report = await fetchReport({ workspaceId: "wrk_1" });
		t.assert.strictEqual(report.status, "unavailable");
		if (report.status === "unavailable" && report.problem.kind === "no_quota") {
			t.assert.match(report.problem.detail, /watchlist/);
		} else {
			throw new Error("expected unavailable {no_quota}");
		}
		t.assert.strictEqual(calls.length, 0);
	});
});

describe("workspace watchlist", () => {
	test("listAccounts seeds selection.json with every org on first run", async (t: TestContext) => {
		await respondOrgs([
			{ id: "wrk_alpha", name: "Alpha" },
			{ id: "wrk_beta", name: "Beta" },
		]);
		const accounts = await listAccounts({ kind: "global" });
		t.assert.strictEqual(accounts.length, 2);
		const selection = await loadSelection();
		t.assert.deepStrictEqual(selection?.workspaceIds, ["wrk_alpha", "wrk_beta"]);
	});

	test("listAccounts filters to the intersection of selection and /api/orgs", async (t: TestContext) => {
		await respondOrgs([
			{ id: "wrk_alpha", name: "Alpha" },
			{ id: "wrk_beta", name: "Beta" },
		]);
		await saveSelection(["wrk_alpha", "wrk_ghost"]);
		const accounts = await listAccounts({ kind: "global" });
		t.assert.strictEqual(accounts.length, 1);
		t.assert.deepStrictEqual(accounts[0]?.input, { workspaceId: "wrk_alpha" });
	});

	test("listAccounts returns [] when selection has no overlap with /api/orgs", async (t: TestContext) => {
		await respondOrgs([{ id: "wrk_alpha", name: "Alpha" }]);
		await saveSelection(["wrk_other"]);
		const accounts = await listAccounts({ kind: "global" });
		t.assert.deepStrictEqual(accounts, []);
	});

	test("listAccounts returns [] without seeding when /api/orgs is empty", async (t: TestContext) => {
		await saveCredential(credential());
		responses.push({ status: 200, body: [] });
		const accounts = await listAccounts({ kind: "global" });
		t.assert.deepStrictEqual(accounts, []);
		t.assert.strictEqual(await loadSelection(), null);
	});

	test("listWorkspacesForUsage tags each entry with its selected state", async (t: TestContext) => {
		await respondOrgs([
			{ id: "wrk_alpha", name: "Alpha" },
			{ id: "wrk_beta", name: "Beta" },
		]);
		await saveSelection(["wrk_alpha"]);
		const credentialSnap = credential();
		const result = await listWorkspacesForUsage(credentialSnap.access);
		t.assert.strictEqual(result.totalCount, 2);
		t.assert.deepStrictEqual(result.entries, [
			{ id: "wrk_alpha", name: "Alpha", selected: true, present: true },
			{ id: "wrk_beta", name: "Beta", selected: false, present: true },
		]);
	});

	test("listWorkspacesForUsage returns ghost entries for picks no longer in /api/orgs", async (t: TestContext) => {
		await respondOrgs([{ id: "wrk_alpha", name: "Alpha" }]);
		await saveSelection(["wrk_alpha", "wrk_ghost"]);
		const credentialSnap = credential();
		const result = await listWorkspacesForUsage(credentialSnap.access);
		t.assert.strictEqual(result.totalCount, 1);
		t.assert.deepStrictEqual(result.entries, [
			{ id: "wrk_alpha", name: "Alpha", selected: true, present: true },
			{ id: "wrk_ghost", name: "wrk_ghost", selected: true, present: false },
		]);
	});

	test("listWorkspacesForUsage works after refreshing a near-expiry credential", async (t: TestContext) => {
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
		t.assert.notStrictEqual(fresh, null);
		const result = await listWorkspacesForUsage(fresh!.access);
		t.assert.strictEqual(result.totalCount, 2);
		t.assert.deepStrictEqual(result.entries.map((entry) => entry.id), ["wrk_alpha", "wrk_beta"]);
		const orgsCall = calls.find((call) => call.url.includes("/api/orgs"));
		t.assert.strictEqual((orgsCall?.headers as Record<string, string> | undefined)?.Authorization, "Bearer rotated-acc");
	});
});

describe("opencodeZenUsageSource", () => {
	test("points at an icon file that ships with the plugin", (t: TestContext) => {
		t.assert.strictEqual(opencodeZenUsageSource.icon, "icon.svg");
		t.assert.ok(existsSync(join(import.meta.dirname, "..", "icon.svg")));
	});
});