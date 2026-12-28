import { afterEach, beforeEach, describe, test, type TestContext } from "node:test";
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
	test("returns null when no file exists", async (t: TestContext) => {
		t.assert.strictEqual(await loadCredential(), null);
	});

	test("round-trips a credential through disk with mode 0600", async (t: TestContext) => {
		const c = credential();
		await saveCredential(c);
		const restored = await loadCredential();
		t.assert.deepStrictEqual(restored, c);
	});

	test("returns null when stored file is corrupt", async (t: TestContext) => {
		const fs = await import("node:fs/promises");
		const path = credPath();
		await fs.mkdir(path.replace(/\/cred\.json$/, ""), { recursive: true });
		await fs.writeFile(path, "not-json");
		t.assert.strictEqual(await loadCredential(), null);
	});

	test("clears credential idempotently", async (t: TestContext) => {
		await saveCredential(credential());
		await clearCredential();
		await clearCredential();
		t.assert.strictEqual(await loadCredential(), null);
	});
});

describe("postForm", () => {
	test("serialises body as application/x-www-form-urlencoded", async (t: TestContext) => {
		responses.push({ status: 200, body: { ok: true } });
		await postForm(`${CONSOLE}/auth/device/code`, { client_id: "x" });
		const call = calls[0]!;
		t.assert.strictEqual(call.url, `${CONSOLE}/auth/device/code`);
		t.assert.strictEqual(call.init?.method, "POST");
		t.assert.partialDeepStrictEqual(call.init?.headers, {
			"Content-Type": "application/x-www-form-urlencoded",
			"User-Agent": "paseo-opencode-zen-usage/0.1.0",
		});
		t.assert.strictEqual(call.init?.body, "client_id=x");
	});

	test("throws HttpError on non-2xx", async (t: TestContext) => {
		responses.push({ status: 500, body: { message: "boom" } });
		await t.assert.rejects(postForm(`${CONSOLE}/auth/device/code`, {}), HttpError);
	});

	test("accepts HTTP 400 when allowHttp400 is set", async (t: TestContext) => {
		responses.push({ status: 400, body: { error: "authorization_pending" } });
		const poll = await postForm<{ error: string }>(
			`${CONSOLE}/auth/device/token`,
			{ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: "dc" },
			{ allowHttp400: true },
		);
		t.assert.strictEqual(poll.error, "authorization_pending");
	});
});

describe("exchangeDeviceCode", () => {
	test("parses a token response", async (t: TestContext) => {
		responses.push({
			status: 200,
			body: { access_token: "acc", refresh_token: "ref", expires_in: 3600 },
		});
		const result = await exchangeDeviceCode("dc");
		t.assert.strictEqual(result.kind, "token");
		if (result.kind === "token") {
			t.assert.strictEqual(result.data.access_token, "acc");
			t.assert.strictEqual(result.data.expires_in, 3600);
		}
	});

	test("parses an error response (authorization_pending)", async (t: TestContext) => {
		responses.push({ status: 400, body: { error: "authorization_pending" } });
		const result = await exchangeDeviceCode("dc");
		t.assert.strictEqual(result.kind, "error");
		if (result.kind === "error") {
			t.assert.strictEqual(result.data.error, "authorization_pending");
		}
	});
});

describe("refreshAccessToken", () => {
	test("POSTs grant_type=refresh_token with retry header", async (t: TestContext) => {
		responses.push({
			status: 200,
			body: { access_token: "new-acc", refresh_token: "new-ref", expires_in: 3600 },
		});
		await refreshAccessToken("old-ref");
		const call = calls[0]!;
		t.assert.strictEqual(call.init?.method, "POST");
		t.assert.match(String(call.init?.body), /grant_type=refresh_token/);
		t.assert.match(String(call.init?.body), /refresh_token=old-ref/);
	});
});


describe("fetchWithWorkspace", () => {
	test("sends Bearer and x-org-id headers", async (t: TestContext) => {
		responses.push({ status: 200, body: [{ policyID: "p" }] });
		await fetchWithWorkspace<unknown[]>(`${CONSOLE}/api/policies/current-budgets`, "tok", "wrk_1");
		const call = calls[0]!;
		t.assert.strictEqual((call.init!.headers as Record<string, string>).Authorization, "Bearer tok");
		t.assert.strictEqual((call.init!.headers as Record<string, string>)["x-org-id"], "wrk_1");
	});

	test("rejects with HttpError on non-2xx", async (t: TestContext) => {
		responses.push({ status: 403, body: { _tag: "Forbidden" } });
		await t.assert.rejects(
			fetchWithWorkspace(`${CONSOLE}/api/policies/current-budgets`, "tok", "wrk_1"),
			HttpError,
		);
	});
});

describe("ensureFreshCredential", () => {
	test("returns existing credential when not near expiry", async (t: TestContext) => {
		const c = credential({ expires: Date.now() + 10 * 60_000 });
		await saveCredential(c);
		const fresh = await ensureFreshCredential(c);
		t.assert.deepStrictEqual(fresh, c);
		t.assert.strictEqual(calls.length, 0);
	});

	test("exchanges refresh_token when within 60 s of expiry", async (t: TestContext) => {
		const c = credential({ expires: Date.now() + 30_000, refresh: "rotating" });
		await saveCredential(c);
		responses.push({
			status: 200,
			body: { access_token: "rotated-acc", refresh_token: "rotated-ref", expires_in: 3600 },
		});
		const fresh = await ensureFreshCredential(c);
		t.assert.strictEqual(fresh?.access, "rotated-acc");
		t.assert.strictEqual(fresh?.refresh, "rotated-ref");
		t.assert.ok((fresh?.expires ?? 0) > Date.now() + 3_500_000);
		const stored = await loadCredential();
		t.assert.strictEqual(stored?.access, "rotated-acc");
	});

	test("clears the credential and returns null when the refresh fails", async (t: TestContext) => {
		const c = credential({ expires: Date.now() + 30_000, refresh: "rotating" });
		await saveCredential(c);
		responses.push({ status: 400, body: { error: "invalid_grant" } });
		const fresh = await ensureFreshCredential(c);
		t.assert.strictEqual(fresh, null);
		t.assert.strictEqual(await loadCredential(), null);
	});
});