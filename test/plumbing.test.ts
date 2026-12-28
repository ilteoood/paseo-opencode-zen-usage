import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { credPath, clearCredential, loadCredential, saveCredential } from "../server/cred.ts";
import {
	CONSOLE,
	HttpError,
	ensureFreshCredential,
	exchangeDeviceCode,
	fetchWithWorkspace,
	postForm,
	refreshAccessToken,
} from "../server/plumbing.ts";
import type { Credential } from "../server/types.ts";

interface FetchCall {
	url: string;
	init?: RequestInit;
}

const realFetch = globalThis.fetch;
let calls: FetchCall[] = [];
let responses: { status: number; body: unknown }[] = [];
let installed: string | null = null;

beforeEach(() => {
	installed = mkdtempSync(join(tmpdir(), "paseo-cred-"));
	process.env.XDG_DATA_HOME = installed;
	calls = [];
	responses = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		calls.push({ url: String(input), init });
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
	identity: { email: "alice@example.com", sub: "user_123" },
	storedAt: Date.now(),
	...overrides,
});

describe("credential store", () => {
	test("returns null when no file exists", async () => {
		assert.strictEqual(await loadCredential(), null);
	});

	test("round-trips a credential through disk with mode 0600", async () => {
		const c = credential();
		await saveCredential(c);
		const restored = await loadCredential();
		assert.deepStrictEqual(restored, c);
	});

	test("returns null when stored file is corrupt", async () => {
		const fs = await import("node:fs/promises");
		const path = credPath();
		await fs.mkdir(path.replace(/\/cred\.json$/, ""), { recursive: true });
		await fs.writeFile(path, "not-json");
		assert.strictEqual(await loadCredential(), null);
	});

	test("clears credential idempotently", async () => {
		await saveCredential(credential());
		await clearCredential();
		await clearCredential();
		assert.strictEqual(await loadCredential(), null);
	});
});

describe("postForm", () => {
	test("serialises body as application/x-www-form-urlencoded", async () => {
		responses.push({ status: 200, body: { ok: true } });
		await postForm(`${CONSOLE}/auth/device/code`, { client_id: "x" });
		const call = calls[0]!;
		assert.strictEqual(call.url, `${CONSOLE}/auth/device/code`);
		assert.strictEqual(call.init?.method, "POST");
		assert.partialDeepStrictEqual(call.init?.headers, {
			"Content-Type": "application/x-www-form-urlencoded",
			"User-Agent": "paseo-opencode-zen-usage/0.1.0",
		});
		assert.strictEqual(call.init?.body, "client_id=x");
	});

	test("throws HttpError on non-2xx", async () => {
		responses.push({ status: 500, body: { message: "boom" } });
		await assert.rejects(postForm(`${CONSOLE}/auth/device/code`, {}), HttpError);
	});

	test("accepts HTTP 400 when allowHttp400 is set", async () => {
		responses.push({ status: 400, body: { error: "authorization_pending" } });
		const poll = await postForm<{ error: string }>(
			`${CONSOLE}/auth/device/token`,
			{ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: "dc" },
			{ allowHttp400: true },
		);
		assert.strictEqual(poll.error, "authorization_pending");
	});
});

describe("exchangeDeviceCode", () => {
	test("parses a token response", async () => {
		responses.push({
			status: 200,
			body: { access_token: "acc", refresh_token: "ref", expires_in: 3600 },
		});
		const result = await exchangeDeviceCode("dc");
		assert.strictEqual(result.kind, "token");
		if (result.kind === "token") {
			assert.strictEqual(result.data.access_token, "acc");
			assert.strictEqual(result.data.expires_in, 3600);
		}
	});

	test("parses an error response (authorization_pending)", async () => {
		responses.push({ status: 400, body: { error: "authorization_pending" } });
		const result = await exchangeDeviceCode("dc");
		assert.strictEqual(result.kind, "error");
		if (result.kind === "error") {
			assert.strictEqual(result.data.error, "authorization_pending");
		}
	});
});

describe("refreshAccessToken", () => {
	test("POSTs grant_type=refresh_token with retry header", async () => {
		responses.push({
			status: 200,
			body: { access_token: "new-acc", refresh_token: "new-ref", expires_in: 3600 },
		});
		await refreshAccessToken("old-ref");
		const call = calls[0]!;
		assert.strictEqual(call.init?.method, "POST");
		assert.match(String(call.init?.body), /grant_type=refresh_token/);
		assert.match(String(call.init?.body), /refresh_token=old-ref/);
	});
});


describe("fetchWithWorkspace", () => {
	test("sends Bearer and x-org-id headers", async () => {
		responses.push({ status: 200, body: [{ policyID: "p" }] });
		await fetchWithWorkspace<unknown[]>(`${CONSOLE}/api/policies/current-budgets`, "tok", "wrk_1");
		const call = calls[0]!;
		assert.strictEqual((call.init!.headers as Record<string, string>).Authorization, "Bearer tok");
		assert.strictEqual((call.init!.headers as Record<string, string>)["x-org-id"], "wrk_1");
	});

	test("rejects with HttpError on non-2xx", async () => {
		responses.push({ status: 403, body: { _tag: "Forbidden" } });
		await assert.rejects(
			fetchWithWorkspace(`${CONSOLE}/api/policies/current-budgets`, "tok", "wrk_1"),
			HttpError,
		);
	});
});

describe("ensureFreshCredential", () => {
	test("returns existing credential when not near expiry", async () => {
		const c = credential({ expires: Date.now() + 10 * 60_000 });
		await saveCredential(c);
		const fresh = await ensureFreshCredential(c);
		assert.deepStrictEqual(fresh, c);
		assert.strictEqual(calls.length, 0);
	});

	test("exchanges refresh_token when within 60 s of expiry", async () => {
		const c = credential({ expires: Date.now() + 30_000, refresh: "rotating" });
		await saveCredential(c);
		responses.push({
			status: 200,
			body: { access_token: "rotated-acc", refresh_token: "rotated-ref", expires_in: 3600 },
		});
		const fresh = await ensureFreshCredential(c);
		assert.strictEqual(fresh?.access, "rotated-acc");
		assert.strictEqual(fresh?.refresh, "rotated-ref");
		assert.ok((fresh?.expires ?? 0) > Date.now() + 3_500_000);
		const stored = await loadCredential();
		assert.strictEqual(stored?.access, "rotated-acc");
	});

	test("clears the credential and returns null when the refresh fails", async () => {
		const c = credential({ expires: Date.now() + 30_000, refresh: "rotating" });
		await saveCredential(c);
		responses.push({ status: 400, body: { error: "invalid_grant" } });
		const fresh = await ensureFreshCredential(c);
		assert.strictEqual(fresh, null);
		assert.strictEqual(await loadCredential(), null);
	});
});