import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Patch } from "./patches.ts";

export interface PatchResult {
	patch: string;
	applied: string[];
	skipped: number;
	missing: string[];
}

/** Agent-dir layouts pi uses for the two package sources; first hit wins. */
const LAYOUTS = [
	join("git", "github.com", "earendil-works", "pi-claude-code"),
	join("npm", "node_modules", "@earendil-works", "pi-claude-code"),
];

export function findPackageRoot(agentDir: string): string | undefined {
	return LAYOUTS.map((layout) => join(agentDir, layout)).find((dir) => existsSync(dir));
}

const firstLine = (text: string): string => text.trim().split("\n")[0] ?? text;

export function applyPatches(root: string, patches: Patch[]): PatchResult[] {
	return patches.map((patch) => applyPatch(root, patch));
}

function applyPatch(root: string, patch: Patch): PatchResult {
	const result: PatchResult = { patch: patch.id, applied: [], skipped: 0, missing: [] };
	const path = join(root, patch.file);
	if (!existsSync(path)) {
		result.missing.push(patch.file);
		return result;
	}

	let source = readFileSync(path, "utf8");
	for (const hunk of patch.hunks) {
		// Already patched: the replacement text is in place.
		if (source.includes(hunk.replace)) {
			result.skipped += 1;
			continue;
		}
		// Anything but exactly one match means upstream moved the code.
		if (source.split(hunk.find).length === 2) {
			source = source.replace(hunk.find, hunk.replace);
			result.applied.push(firstLine(hunk.find));
			continue;
		}
		result.missing.push(firstLine(hunk.find));
	}

	// All or nothing: a half-applied patch (call site rewritten, definition
	// drifted away) would break the provider instead of just skipping the fix.
	if (result.missing.length > 0) {
		result.applied = [];
	} else if (result.applied.length > 0) {
		writeFileSync(path, source);
	}
	return result;
}
