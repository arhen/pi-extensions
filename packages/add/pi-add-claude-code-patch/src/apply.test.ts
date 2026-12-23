import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyPatches, findPackageRoot } from "./apply.ts";
import { PATCHES, type Patch } from "./patches.ts";

const dirs: string[] = [];
const temp = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "cc-patch-"));
	dirs.push(dir);
	return dir;
};

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SOURCE = "keep\n  const a = 1;\n  const b = 2;\n";

const patches: Patch[] = [
	{
		id: "#1",
		file: "src/target.ts",
		hunks: [{ find: "  const a = 1;", replace: "  const [a] = [1];" }],
	},
	{
		id: "#2",
		file: "src/target.ts",
		hunks: [{ find: "  const b = 2;", replace: "  const b = 2 + 0;" }],
	},
];

const fixture = (): string => {
	const root = temp();
	mkdirSync(join(root, "src"), { recursive: true });
	writeFileSync(join(root, "src/target.ts"), SOURCE);
	return root;
};

describe("applyPatches", () => {
	test("writes every hunk once and keeps the rest of the file", () => {
		const root = fixture();
		const results = applyPatches(root, patches);

		expect(results.map((result) => result.applied)).toEqual([["const a = 1;"], ["const b = 2;"]]);
		expect(readFileSync(join(root, "src/target.ts"), "utf8")).toBe("keep\n  const [a] = [1];\n  const b = 2 + 0;\n");
	});

	test("is idempotent: a second run writes nothing", () => {
		const root = fixture();
		applyPatches(root, patches);
		const second = applyPatches(root, patches);

		expect(second.flatMap((result) => result.applied)).toHaveLength(0);
		expect(second.map((result) => result.skipped)).toEqual([1, 1]);
	});

	test("reports upstream drift instead of guessing, and leaves the file alone", () => {
		const root = fixture();
		writeFileSync(join(root, "src/target.ts"), "keep\n  const a = 1;\n  const b = 3;\n");
		const results = applyPatches(root, patches);

		expect(results[1]?.missing).toHaveLength(1);
		expect(readFileSync(join(root, "src/target.ts"), "utf8")).not.toContain("2 + 0");
	});

	test("writes nothing when any hunk of a patch drifted", () => {
		const root = fixture();
		writeFileSync(join(root, "src/target.ts"), "keep\n  const a = 1;\n  const b = 3;\n");
		const results = applyPatches(root, [
			{
				id: "#3",
				file: "src/target.ts",
				hunks: [
					{ find: "  const a = 1;", replace: "  const [a] = [1];" },
					{ find: "  const b = 4;", replace: "  const b = 4 + 0;" },
				],
			},
		]);

		expect(results[0]?.missing).toEqual(["const b = 4;"]);
		expect(results[0]?.applied).toEqual([]);
		expect(readFileSync(join(root, "src/target.ts"), "utf8")).toBe("keep\n  const a = 1;\n  const b = 3;\n");
	});

	test("reports a missing file without throwing", () => {
		const root = temp();
		expect(applyPatches(root, patches)[0]?.missing).toEqual(["src/target.ts"]);
	});
});

test("findPackageRoot finds the git install and ignores an empty agent dir", () => {
	const empty = temp();
	expect(findPackageRoot(empty)).toBeUndefined();

	const agent = temp();
	const root = join(agent, "git", "github.com", "earendil-works", "pi-claude-code");
	mkdirSync(root, { recursive: true });
	expect(findPackageRoot(agent)).toBe(root);
});

// Guards the shipped hunks against a typo that would silently never match.
test("every shipped hunk is a single, non-empty replacement", () => {
	for (const patch of PATCHES) {
		expect(patch.hunks.length).toBeGreaterThan(0);
		for (const hunk of patch.hunks) {
			expect(hunk.find.length).toBeGreaterThan(0);
			expect(hunk.replace.length).toBeGreaterThan(0);
			expect(hunk.replace).not.toBe(hunk.find);
		}
	}
});
