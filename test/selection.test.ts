import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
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
	test("returns null when no file exists", async () => {
		assert.strictEqual(await loadSelection(), null);
	});

	test("round-trips a selection through disk", async () => {
		await saveSelection(["wrk_a", "wrk_b"]);
		assert.deepStrictEqual(await loadSelection(), { workspaceIds: ["wrk_a", "wrk_b"] });
	});

	test("writes the file with mode 0600", async () => {
		await saveSelection(["wrk_a"]);
		const mode = statSync(selectionPath()).mode & 0o777;
		assert.strictEqual(mode, 0o600);
	});

	test("ensureSeeded writes a new file when missing", async () => {
		const result = await ensureSeeded(["wrk_a", "wrk_b"]);
		assert.deepStrictEqual(result, { workspaceIds: ["wrk_a", "wrk_b"] });
		assert.deepStrictEqual(await loadSelection(), { workspaceIds: ["wrk_a", "wrk_b"] });
	});

	test("ensureSeeded keeps an existing file untouched even when orgs differ", async () => {
		await saveSelection(["wrk_a"]);
		const result = await ensureSeeded(["wrk_a", "wrk_b", "wrk_c"]);
		assert.deepStrictEqual(result, { workspaceIds: ["wrk_a"] });
		assert.deepStrictEqual(await loadSelection(), { workspaceIds: ["wrk_a"] });
	});

	test("ensureSeeded is a no-op when an existing file has zero entries", async () => {
		await saveSelection([]);
		const result = await ensureSeeded(["wrk_a", "wrk_b"]);
		assert.deepStrictEqual(result, { workspaceIds: [] });
	});

	test("saveSelection dedupes input ids", async () => {
		await saveSelection(["wrk_a", "wrk_a", "wrk_b", "wrk_a"]);
		assert.deepStrictEqual(await loadSelection(), { workspaceIds: ["wrk_a", "wrk_b"] });
	});

	test("saveSelection drops empty and non-string entries", async () => {
		await saveSelection(["wrk_a", "", "wrk_b"] as string[]);
		assert.deepStrictEqual(await loadSelection(), { workspaceIds: ["wrk_a", "wrk_b"] });
	});

	test("returns null when stored file is corrupt", async () => {
		const fs = await import("node:fs/promises");
		const path = selectionPath();
		await fs.mkdir(path.replace(/\/selection\.json$/, ""), { recursive: true });
		await fs.writeFile(path, "not-json");
		assert.strictEqual(await loadSelection(), null);
	});

	test("returns null when stored file has wrong shape", async () => {
		const fs = await import("node:fs/promises");
		const path = selectionPath();
		await fs.mkdir(path.replace(/\/selection\.json$/, ""), { recursive: true });
		await fs.writeFile(path, JSON.stringify({ wrong: "shape" }));
		assert.strictEqual(await loadSelection(), null);
	});

	test("selectionStatus reports absent when the file is missing", async () => {
		assert.deepStrictEqual(await selectionStatus(), { kind: "absent" });
	});

	test("selectionStatus reports valid for a well-formed file", async () => {
		await saveSelection(["wrk_a"]);
		assert.deepStrictEqual(await selectionStatus(), {
			kind: "valid",
			value: { workspaceIds: ["wrk_a"] },
		});
	});

	test("selectionStatus reports corrupt for a non-JSON file", async () => {
		const fs = await import("node:fs/promises");
		const path = selectionPath();
		await fs.mkdir(path.replace(/\/selection\.json$/, ""), { recursive: true });
		await fs.writeFile(path, "not-json");
		assert.deepStrictEqual(await selectionStatus(), { kind: "corrupt" });
	});

	test("ensureSeeded leaves a corrupt file untouched and returns empty", async () => {
		const fs = await import("node:fs/promises");
		const path = selectionPath();
		await fs.mkdir(path.replace(/\/selection\.json$/, ""), { recursive: true });
		await fs.writeFile(path, "not-json");
		const result = await ensureSeeded(["wrk_a", "wrk_b"]);
		assert.deepStrictEqual(result, { workspaceIds: [] });
		assert.strictEqual(await loadSelection(), null);
		const raw = await fs.readFile(path, "utf8");
		assert.strictEqual(raw, "not-json");
	});
});