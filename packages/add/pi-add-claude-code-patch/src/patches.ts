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
		// Emalincic's shape: a tool result whose own text after an image is the
		// scale note, plus gvkhosla's: Claude Code merges text around images, so
		// the in-order type match runs out of blocks. Both brick the session.
		id: "#71 lost a text/image block",
		file: "src/claude-cli.ts",
		hunks: [
			{
				find: "  for (const block of canonical) {",
				replace: "  for (const [position, block] of canonical.entries()) {",
			},
			{
				find: "      if (isImageScaleNote(wire[cursor])) output.push(withoutCacheControl(wire[cursor++]));",
				replace: lines(
					"      // A tool (e.g. html_preview) may already carry the note in Pi's history;",
					"      // then the canonical note claims the wire copy itself.",
					"      if (isImageScaleNote(wire[cursor]) && !isImageScaleNote(canonical[position + 1])) {",
					"        output.push(withoutCacheControl(wire[cursor++]));",
					"      }",
				),
			},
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
	{
		// arhen's unmerged PR: Claude Code 2.1.31x marks injected reminders and tool
		// results 5m, Pi adds 1h after them, Anthropic rejects the order on every
		// tool round. Demotes the later 1h markers instead of dropping the cache.
		id: "#15 cache_control ttl order",
		file: "src/claude-cli.ts",
		hunks: [
			{
				find: lines(
					"  const last = system.at(-1);",
					'  if (last && typeof last === "object") {',
					'    (last as Record<string, unknown>).cache_control = { type: "ephemeral", ttl: "1h" };',
					"  }",
					"}",
					"",
					"export function rewriteInitialRequest(",
				),
				replace: lines(
					"  const last = system.at(-1);",
					'  if (last && typeof last === "object") {',
					'    (last as Record<string, unknown>).cache_control = { type: "ephemeral", ttl: "1h" };',
					"  }",
					"}",
					"",
					"function enforceCacheTtlOrder(payload: { tools?: unknown; system?: unknown; messages?: NativeRequestMessage[] }): void {",
					"  // Anthropic rejects a 1h breakpoint that follows a 5m one, and Claude Code",
					"  // (2.1.31x) places 5m breakpoints on injected system messages and tool",
					"  // results. Demote later 1h markers so a replay never overshoots that order.",
					"  let sawShortTtl = false;",
					"  const visit = (blocks: unknown): void => {",
					"    if (!Array.isArray(blocks)) return;",
					"    for (const block of blocks) {",
					'      if (!block || typeof block !== "object") continue;',
					"      const cache = (block as Record<string, unknown>).cache_control as Record<string, unknown> | undefined;",
					'      if (!cache || cache.type !== "ephemeral") continue;',
					'      if (cache.ttl === "1h") {',
					"        if (sawShortTtl) delete cache.ttl;",
					"      } else {",
					"        sawShortTtl = true;",
					"      }",
					"    }",
					"  };",
					"  visit(payload.tools);",
					"  visit(payload.system);",
					"  for (const message of payload.messages ?? []) visit(message.content);",
					"}",
					"",
					"export function rewriteInitialRequest(",
				),
			},
			{
				find: lines(
					"  if (initialSystemMessages?.length || nativeSystemInjections) setReplayCacheBreakpoints(messages!);",
					"",
					"  return Buffer.from(JSON.stringify(payload));",
				),
				replace: lines(
					"  if (initialSystemMessages?.length || nativeSystemInjections) setReplayCacheBreakpoints(messages!);",
					"",
					"  enforceCacheTtlOrder(payload);",
					"  return Buffer.from(JSON.stringify(payload));",
				),
			},
		],
	},
	{
		// aeries0x's PR: Anthropic rejects non-text content on an error tool result,
		// and Claude's copy of it is text-only, so Pi's canonical copy must be text too.
		id: "#58 is_error tool_result as text",
		file: "src/transcript.ts",
		hunks: [
			{
				find: lines(
					"  const hasImages = message.content.some((block) => block.type === \"image\");",
					"  if (!hasImages) {",
				),
				replace: lines(
					"  const hasImages = message.content.some((block) => block.type === \"image\");",
					"  // Anthropic rejects non-text content on an error result, and Claude Code",
					"  // sends error results as their joined text, so images are dropped here.",
					"  if (!hasImages || message.isError) {",
				),
			},
		],
	},
];
