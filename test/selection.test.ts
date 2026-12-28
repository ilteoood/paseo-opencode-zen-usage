import { afterEach, beforeEach, describe, test, type TestContext } from "node:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ensureSeeded,
	loadSelection,
	saveSelection,
	selectionPath,
	selectionStatus,
} from "../server/selection.ts";
let installed: string | null = null;

beforeEach(() => {
	installed = mkdtempSync(join(tmpdir(), "paseo-selection-"));
	process.env.XDG_DATA_HOME = installed;
});

afterEach(() => {
	if (installed) {
		rmSync(installed, { recursive: true, force: true });
		installed = null;
	}
	delete process.env.XDG_DATA_HOME;
});

describe("selection store", () => {
	test("returns null when no file exists", async (t: TestContext) => {
		t.assert.strictEqual(await loadSelection(), null);
	});

	test("round-trips a selection through disk", async (t: TestContext) => {
		await saveSelection(["wrk_a", "wrk_b"]);
		t.assert.deepStrictEqual(await loadSelection(), { workspaceIds: ["wrk_a", "wrk_b"] });
	});

	test("writes the file with mode 0600", async (t: TestContext) => {
		await saveSelection(["wrk_a"]);
		const mode = statSync(selectionPath()).mode & 0o777;
		t.assert.strictEqual(mode, 0o600);
	});

	test("ensureSeeded writes a new file when missing", async (t: TestContext) => {
		const result = await ensureSeeded(["wrk_a", "wrk_b"]);
		t.assert.deepStrictEqual(result, { workspaceIds: ["wrk_a", "wrk_b"] });
		t.assert.deepStrictEqual(await loadSelection(), { workspaceIds: ["wrk_a", "wrk_b"] });
	});

	test("ensureSeeded keeps an existing file untouched even when orgs differ", async (t: TestContext) => {
		await saveSelection(["wrk_a"]);
		const result = await ensureSeeded(["wrk_a", "wrk_b", "wrk_c"]);
		t.assert.deepStrictEqual(result, { workspaceIds: ["wrk_a"] });
		t.assert.deepStrictEqual(await loadSelection(), { workspaceIds: ["wrk_a"] });
	});

	test("ensureSeeded is a no-op when an existing file has zero entries", async (t: TestContext) => {
		await saveSelection([]);
		const result = await ensureSeeded(["wrk_a", "wrk_b"]);
		t.assert.deepStrictEqual(result, { workspaceIds: [] });
	});

	test("saveSelection dedupes input ids", async (t: TestContext) => {
		await saveSelection(["wrk_a", "wrk_a", "wrk_b", "wrk_a"]);
		t.assert.deepStrictEqual(await loadSelection(), { workspaceIds: ["wrk_a", "wrk_b"] });
	});

	test("saveSelection drops empty and non-string entries", async (t: TestContext) => {
		await saveSelection(["wrk_a", "", "wrk_b"] as string[]);
		t.assert.deepStrictEqual(await loadSelection(), { workspaceIds: ["wrk_a", "wrk_b"] });
	});

	test("returns null when stored file is corrupt", async (t: TestContext) => {
		const fs = await import("node:fs/promises");
		const path = selectionPath();
		await fs.mkdir(path.replace(/\/selection\.json$/, ""), { recursive: true });
		await fs.writeFile(path, "not-json");
		t.assert.strictEqual(await loadSelection(), null);
	});

	test("returns null when stored file has wrong shape", async (t: TestContext) => {
		const fs = await import("node:fs/promises");
		const path = selectionPath();
		await fs.mkdir(path.replace(/\/selection\.json$/, ""), { recursive: true });
		await fs.writeFile(path, JSON.stringify({ wrong: "shape" }));
		t.assert.strictEqual(await loadSelection(), null);
	});

	test("selectionStatus reports absent when the file is missing", async (t: TestContext) => {
		t.assert.deepStrictEqual(await selectionStatus(), { kind: "absent" });
	});

	test("selectionStatus reports valid for a well-formed file", async (t: TestContext) => {
		await saveSelection(["wrk_a"]);
		t.assert.deepStrictEqual(await selectionStatus(), {
			kind: "valid",
			value: { workspaceIds: ["wrk_a"] },
		});
	});

	test("selectionStatus reports corrupt for a non-JSON file", async (t: TestContext) => {
		const fs = await import("node:fs/promises");
		const path = selectionPath();
		await fs.mkdir(path.replace(/\/selection\.json$/, ""), { recursive: true });
		await fs.writeFile(path, "not-json");
		t.assert.deepStrictEqual(await selectionStatus(), { kind: "corrupt" });
	});

	test("ensureSeeded leaves a corrupt file untouched and returns empty", async (t: TestContext) => {
		const fs = await import("node:fs/promises");
		const path = selectionPath();
		await fs.mkdir(path.replace(/\/selection\.json$/, ""), { recursive: true });
		await fs.writeFile(path, "not-json");
		const result = await ensureSeeded(["wrk_a", "wrk_b"]);
		t.assert.deepStrictEqual(result, { workspaceIds: [] });
		t.assert.strictEqual(await loadSelection(), null);
		const raw = await fs.readFile(path, "utf8");
		t.assert.strictEqual(raw, "not-json");
	});
});