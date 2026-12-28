import { afterEach, beforeEach, describe, test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONSOLE } from "../server/plumbing.ts";
import { disconnect, pollDeviceSession, startDeviceSession } from "../server/auth.ts";
import { loadCredential } from "../server/cred.ts";
import { loadSelection, saveSelection } from "../server/selection.ts";

interface FetchCall {
	url: string;
	body?: URLSearchParams;
}

const realFetch = globalThis.fetch;
let calls: FetchCall[] = [];
let responses: { status: number; body: unknown }[] = [];
let installed: string | null = null;
let now = Date.now();

beforeEach(() => {
	installed = mkdtempSync(join(tmpdir(), "paseo-auth-"));
	process.env.XDG_DATA_HOME = installed;
	calls = [];
	responses = [];
	now = Date.now();
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const body = init?.body && typeof init.body === "string" ? new URLSearchParams(init.body) : undefined;
		calls.push({ url, body });
		const next = responses.shift();
		if (!next) throw new Error(`unexpected fetch ${url}`);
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

const VERIFICATION_PATH = "/console/device?user_code=ABCD-EFGH";
const START_BODY = {
	device_code: "dc",
	user_code: "ABCD-EFGH",
	verification_uri_complete: VERIFICATION_PATH,
	expires_in: 600,
	interval: 0.001,
};

function accessTokenJws(claims: Record<string, unknown>): string {
	const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
	const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
	return `${header}.${payload}.fake-signature`;
}

describe("startDeviceSession", () => {
	test("emits pending state with the verification URL at console origin", async (t: TestContext) => {
		responses.push({ status: 200, body: START_BODY });
		const state = await startDeviceSession(now);
		t.assert.strictEqual(state.status, "pending");
		t.assert.strictEqual(state.verificationUri, `https://opencode.ai${VERIFICATION_PATH}`);
		t.assert.strictEqual(state.userCode, "ABCD-EFGH");
		t.assert.strictEqual(state.pollIntervalSeconds, 1);
		t.assert.strictEqual(state.expiresAt, now + 600_000);
		const call = calls[0];
		t.assert.strictEqual(call?.url, `${CONSOLE}/auth/device/code`);
		t.assert.strictEqual(call?.body?.get("client_id"), "paseo-opencode-zen-usage");
	});
});

describe("pollDeviceSession", () => {
	function queuePending() {
		responses.push({ status: 400, body: { error: "authorization_pending" } });
	}

	test("returns pending without expiry when polling repeats", async (t: TestContext) => {
		responses.push({ status: 200, body: START_BODY });
		await startDeviceSession(now);
		queuePending();
		const state = await pollDeviceSession(now + 2_000);
		t.assert.strictEqual(state.status, "pending");
	});

	test("transitions to connected on token receipt and persists cred with decoded email", async (t: TestContext) => {
		responses.push({ status: 200, body: START_BODY });
		await startDeviceSession(now);
		responses.push({
			status: 200,
			body: {
				access_token: accessTokenJws({ email: "alice@example.com", sub: "user_alice" }),
				refresh_token: "rotating",
				expires_in: 3600,
			},
		});
		const state = await pollDeviceSession(now + 5_000);
		t.assert.strictEqual(state.status, "connected");
		t.assert.strictEqual(state.identityEmail, "alice@example.com");
		const stored = await loadCredential();
		t.assert.strictEqual(stored?.identity.email, "alice@example.com");
		t.assert.strictEqual(stored?.refresh, "rotating");
	});

	test("transitions to denied on access_denied", async (t: TestContext) => {
		responses.push({ status: 200, body: START_BODY });
		await startDeviceSession(now);
		responses.push({ status: 400, body: { error: "access_denied", error_description: "no thanks" } });
		const state = await pollDeviceSession(now + 5_000);
		t.assert.strictEqual(state.status, "denied");
		t.assert.strictEqual(state.error, "no thanks");
	});

	test("marks expired when deadline passes", async (t: TestContext) => {
		responses.push({ status: 200, body: START_BODY });
		await startDeviceSession(now);
		const state = await pollDeviceSession(now + 601_000);
		t.assert.strictEqual(state.status, "expired");
	});

	test("slow_down grows the polling interval", async (t: TestContext) => {
		responses.push({ status: 200, body: START_BODY });
		await startDeviceSession(now);
		responses.push({ status: 400, body: { error: "slow_down" } });
		queuePending();
		const state = await pollDeviceSession(now + 5_000);
		t.assert.strictEqual(state.status, "pending");
		t.assert.ok((state.pollIntervalSeconds ?? 0) >= 5);
	});

	test("discarded session after disconnect does not save the credential", async (t: TestContext) => {
		responses.push({ status: 200, body: START_BODY });
		await startDeviceSession(now);
		responses.push({
			status: 200,
			body: {
				access_token: accessTokenJws({ email: "ghost@example.com", sub: "user_ghost" }),
				refresh_token: "should-not-stick",
				expires_in: 3600,
			},
		});
		await disconnect();
		const state = await pollDeviceSession(now + 5_000);
		t.assert.strictEqual(state.status, "idle");
		t.assert.strictEqual(await loadCredential(), null);
	});

	test("falls back to account.email when the top-level claim is missing", async (t: TestContext) => {
		responses.push({ status: 200, body: START_BODY });
		await startDeviceSession(now);
		responses.push({
			status: 200,
			body: {
				access_token: accessTokenJws({ account: { email: "nested@example.com" }, sub: "user_nested" }),
				refresh_token: "r",
				expires_in: 3600,
			},
		});
		const state = await pollDeviceSession(now + 5_000);
		t.assert.strictEqual(state.status, "connected");
		t.assert.strictEqual(state.identityEmail, "nested@example.com");
		const stored = await loadCredential();
		t.assert.strictEqual(stored?.identity.email, "nested@example.com");
		t.assert.strictEqual(stored?.identity.sub, "user_nested");
	});

	test("falls back to sub when no email claim is present", async (t: TestContext) => {
		responses.push({ status: 200, body: START_BODY });
		await startDeviceSession(now);
		responses.push({
			status: 200,
			body: {
				access_token: accessTokenJws({ sub: "user_subonly" }),
				refresh_token: "r",
				expires_in: 3600,
			},
		});
		const state = await pollDeviceSession(now + 5_000);
		t.assert.strictEqual(state.status, "connected");
		t.assert.strictEqual(state.identityEmail, null);
		const stored = await loadCredential();
		t.assert.strictEqual(stored?.identity.email, null);
		t.assert.strictEqual(stored?.identity.sub, "user_subonly");
	});
});

describe("disconnect", () => {
	test("clears the on-disk credential", async (t: TestContext) => {
		responses.push({ status: 200, body: START_BODY });
		await startDeviceSession(now);
		responses.push({
			status: 200,
			body: { access_token: accessTokenJws({ email: "bob@example.com", sub: "user_bob" }), refresh_token: "r", expires_in: 3600 },
		});
		await pollDeviceSession(now + 1_000);
		t.assert.notStrictEqual(await loadCredential(), null);
		const result = await disconnect();
		t.assert.strictEqual(result.ok, true);
		t.assert.strictEqual(await loadCredential(), null);
	});
	test("preserves any selection.json across disconnect", async (t: TestContext) => {
		responses.push({ status: 200, body: START_BODY });
		await startDeviceSession(now);
		responses.push({
			status: 200,
			body: { access_token: accessTokenJws({ email: "carol@example.com", sub: "user_carol" }), refresh_token: "r", expires_in: 3600 },
		});
		await pollDeviceSession(now + 1_000);
		await saveSelection(["wrk_a", "wrk_b"]);
		t.assert.deepStrictEqual(await loadSelection(), { workspaceIds: ["wrk_a", "wrk_b"] });
		const result = await disconnect();
		t.assert.strictEqual(result.ok, true);
		t.assert.strictEqual(await loadCredential(), null);
		t.assert.deepStrictEqual(await loadSelection(), { workspaceIds: ["wrk_a", "wrk_b"] });
	});
});