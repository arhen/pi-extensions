/**
 * Source patches for the installed pi-claude-code provider.
 *
 * That provider is installed from git, so a fix only lands when upstream ships
 * it. Each entry rewrites one file in place, idempotently, keyed by the
 * upstream issue it unblocks. Add one entry per issue; drop it once upstream
 * releases the same fix (the hunks then report as missing and get removed).
 */
export interface Hunk {
	find: string;
	replace: string;
}

export interface Patch {
	/** Upstream issue this unblocks, e.g. "#71". */
	id: string;
	/** Path inside the pi-claude-code package root. */
	file: string;
	hunks: Hunk[];
}

const lines = (...text: string[]): string => text.join("\n");

export const PATCHES: Patch[] = [
	{
		// gvkhosla's shape: Claude Code merges text around images, so the in-order
		// type match runs out of blocks and bricks the session. Upstream now keeps
		// Pi's own image scale note (#68), so only the alignment fallback remains.
		id: "#71 lost a text/image block",
		file: "src/claude-cli.ts",
		hunks: [
			{
				// biome-ignore lint/suspicious/noTemplateCurlyInString: literal provider source
				find: "    const content = alignCanonicalContent(canonical[index]!.message.content, wire, `user message ${index}`);",
				replace: lines(
					"    let content: unknown[];",
					"    try {",
					"      content = alignCanonicalContent(canonical[index]!.message.content, wire, `user message ${index}`);",
					"    } catch (error) {",
					"      // Claude Code reshaped text around images in a way we cannot align.",
					"      // Send Pi's own content rather than failing every later request; a lost",
					"      // tool_result still throws, so a request that lies about history is refused.",
					"      if (!(error instanceof Error) || !/lost an? (text|image) block/u.test(error.message)) throw error;",
					"      content = structuredClone(canonical[index]!.message.content);",
					"    }",
				),
			},
		],
	},
];
