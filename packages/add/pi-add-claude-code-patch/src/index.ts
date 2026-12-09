/**
 * claude-code-patch — rewrites the installed pi-claude-code provider source so
 * upstream bugs stop bricking sessions, without forking the provider.
 *
 * Runs at extension load (before the provider module is imported, when pi loads
 * packages in settings order) and reports through session_start. Applied hunks
 * live on disk until the next `pi update` of that package, which this extension
 * re-patches on the following start.
 */

import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { applyPatches, findPackageRoot } from "./apply.ts";
import { PATCHES } from "./patches.ts";

export default function claudeCodePatch(pi: ExtensionAPI): void {
	const root = findPackageRoot(getAgentDir());
	const results = root ? applyPatches(root, PATCHES) : [];
	const applied = results.reduce((total, result) => total + result.applied.length, 0);
	const missing = results.flatMap((result) => result.missing.map((hunk) => `${result.patch}: ${hunk}`));

	pi.on("session_start", (_event, ctx) => {
		if (applied > 0) {
			ctx.ui.notify(`claude-code-patch: ${applied} hunk(s) written to ${root}; restart pi to load them`, "info");
		}
		if (missing.length > 0) {
			ctx.ui.notify(`claude-code-patch: source moved upstream, review ${missing.join("; ")}`, "warning");
		}
	});
}
