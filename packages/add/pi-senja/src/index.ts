/**
 * Senja — fork of pi-haiku 0.2.0 by nocte (MIT).
 *
 * Layout:
 *   • Line 1: location left, provider ▪ model ▪ effort right
 *   • Line 2: working/done timer + stats left, context bar + % + size right
 *   • Line 3 (optional): raw extension statuses
 *
 * Usage:
 *   /senja            Toggle on/off
 *   /fast on|off      OpenAI Fast mode (service_tier: priority)
 *   /ultrafast on|off  OpenAI Ultrafast mode (service_tier: ultrafast)
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AssistantMessage, ThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { createTranscriptView, formatDuration, installToolGroups } from "./tool-groups.ts";

// ── Visual primitives ────────────────────────────────────────────────────────

const GLYPH = {
	dot: "·",
	square: "▪",
	barFull: "█",
	barEmpty: "░",
	bracketL: "[",
	bracketR: "]",
	pipe: "|",
} as const;

interface RenderHandle {
	requestRender(): void;
}

type SpeedTier = "fast" | "ultrafast";
type TierIssue = "unsupported" | "unverified";

// The public model list has no speed-tier metadata for either sign-in method.
const SPEED_TIER_SUPPORT: Record<SpeedTier, ReadonlySet<string>> = {
	fast: new Set([
		"gpt-5.5",
		"gpt-5.6-luna",
		"gpt-5.6-sol",
		"gpt-5.6-terra",
		"gpt-6-astra",
		"gpt-6-luna",
		"gpt-6-sol",
		"gpt-6.1-sol",
		"gpt-6.1-terra",
		"gpt-6.2-astra",
		"gpt-6.2-sol",
	]),
	ultrafast: new Set(["gpt-6.1-sol", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-astra"]),
};

const wireTier = (tier: SpeedTier) => (tier === "fast" ? "priority" : "ultrafast");

async function getTierIssue(
	ctx: ExtensionContext,
	model: NonNullable<ExtensionContext["model"]>,
	tier: SpeedTier,
): Promise<TierIssue | undefined> {
	const codex = model.provider === "openai-codex";
	const base = codex ? "https://chatgpt.com/backend-api" : "https://api.openai.com/v1";
	if (model.baseUrl?.replace(/\/$/, "") !== base) return "unsupported";
	if (!codex || !ctx.modelRegistry.isUsingOAuth(model)) {
		return SPEED_TIER_SUPPORT[tier].has(model.id) ? undefined : "unsupported";
	}
	try {
		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		if (!auth.ok || !auth.apiKey) return "unverified";
		if (auth.baseUrl && auth.baseUrl.replace(/\/$/, "") !== base) return "unsupported";
		const headers = new Headers({ Authorization: `Bearer ${auth.apiKey}` });
		const account = auth.headers?.["chatgpt-account-id"];
		if (account) headers.set("ChatGPT-Account-ID", account);
		const response = await fetch(`${base}/codex/models?client_version=0.166.0`, {
			headers,
			redirect: "error",
			signal: AbortSignal.timeout(5000),
		});
		if (!response.ok) return "unverified";
		const catalog = (await response.json()) as { models?: unknown } | null;
		if (!Array.isArray(catalog?.models)) return "unverified";
		const entry = catalog.models.find((m: { slug?: string } | null) => m?.slug === model.id);
		if (!entry) return "unsupported";
		const tiers = Array.isArray(entry.service_tiers)
			? entry.service_tiers.map((t: { id?: string } | null) => t?.id)
			: entry.additional_speed_tiers;
		if (!Array.isArray(tiers)) return "unverified";
		return tiers.includes(wireTier(tier)) || tiers.includes(tier) ? undefined : "unsupported";
	} catch {
		return "unverified";
	}
}

function tierIssueMessage(issue: TierIssue, key: string, tier: SpeedTier): string {
	return issue === "unsupported"
		? `${tier}: not supported for ${key}`
		: `Cannot verify ${tier} for ${key}; not enabled.`;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Replace $HOME with ~, mirroring Pi's built-in footer logic. */
function formatCwd(cwd: string): string {
	const home = process.env.HOME || process.env.USERPROFILE;
	if (!home) return cwd;

	const resolvedCwd = resolve(cwd);
	const resolvedHome = resolve(home);
	const rel = relative(resolvedHome, resolvedCwd);
	const insideHome = rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));

	if (!insideHome) return cwd;
	return rel === "" ? "~" : `~${sep}${rel}`;
}

/** Compact token formatter. */
function fmtTokens(n: number): string {
	if (n < 1000) return n.toString();
	if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
	if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
	if (n < 10_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	return `${Math.round(n / 1_000_000)}M`;
}

/** Right-align two text blocks, truncating left if they don't both fit. */
function alignRight(left: string, right: string, width: number, theme: Theme): string {
	const rightW = visibleWidth(right);
	if (rightW > width) {
		right = truncateToWidth(right, width, theme.fg("dim", "…"));
	}
	const leftW = visibleWidth(left);
	const rightW2 = visibleWidth(right);
	const pad = width - leftW - rightW2;
	if (pad >= 1) {
		return left + " ".repeat(pad) + right;
	}
	const availableForLeft = Math.max(0, width - rightW2 - 1);
	const truncatedLeft = availableForLeft > 0 ? truncateToWidth(left, availableForLeft, theme.fg("dim", "…")) : "";
	return truncatedLeft ? `${truncatedLeft} ${right}` : right;
}

/** Theme color for a provider name. */
function providerColor(provider: string): ThemeColor {
	switch (provider.toLowerCase()) {
		case "anthropic":
			return "accent";
		case "openai":
		case "openai-codex":
			return "success";
		case "google":
		case "google-vertex":
			return "warning";
		case "amazon-bedrock":
			return "thinkingHigh";
		case "github-copilot":
			return "mdLink";
		case "deepseek":
			return "thinkingLow";
		case "xai":
		case "groq":
			return "error";
		case "opencode-go":
			return "accent";
		default:
			return "muted";
	}
}

/** Theme color for an effort/thinking level. */
function effortColor(level: ThinkingLevel | string | undefined): ThemeColor {
	switch (level) {
		case "minimal":
			return "thinkingMinimal";
		case "low":
			return "thinkingLow";
		case "medium":
			return "thinkingMedium";
		case "high":
			return "thinkingHigh";
		case "xhigh":
			return "thinkingXhigh";
		case "max":
			return "thinkingMax";
		default:
			return "thinkingMedium";
	}
}

/** Color scale for percentage values (context usage / cache hit). */
function stressColor(value: number, warn = 70, danger = 90): ThemeColor {
	if (value >= danger) return "error";
	if (value >= warn) return "warning";
	return "accent";
}

/** Color scale for cache-hit percentage: low is red, high is green. */
function cacheHitColor(value: number): ThemeColor {
	if (value < 30) return "error";
	if (value < 70) return "warning";
	return "success";
}

/** Render a horizontal progress bar. */
function renderBar(theme: Theme, pct: number, barWidth: number): string {
	const filled = Math.max(0, Math.min(barWidth, Math.round((pct / 100) * barWidth)));
	const empty = barWidth - filled;
	const color = stressColor(pct, 70, 90);

	return (
		theme.fg("dim", GLYPH.bracketL) +
		theme.fg(color, GLYPH.barFull.repeat(filled)) +
		theme.fg("dim", GLYPH.barEmpty.repeat(empty)) +
		theme.fg("dim", GLYPH.bracketR)
	);
}

function sanitizeStatus(text: string): string {
	return text
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g, "")
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, (sequence) => (/^\x1b\[[0-9;:]*m$/.test(sequence) ? sequence : ""))
		.replace(/[\r\n\t]/g, " ")
		.replace(/[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f-\x9f]|\x1b(?!\[[0-9;:]*m)/g, "")
		.replace(/ +/g, " ")
		.trim();
}

function renderHeader(theme: Theme, width: number): string[] {
	if (width <= 0) return [];
	const lines: string[] = [];

	// Column grid: 2-space indent · 8-wide eyebrow · 2-space gap · content.
	const INDENT = 2;
	const EYEBROW_W = 8;
	const GAP = 2;
	const contentStart = INDENT + EYEBROW_W + GAP;
	const contentWidth = Math.max(0, width - contentStart);

	// A keybinding pair: the key glows in accent, the verb sits quiet in dim.
	const pair = (key: string, desc: string) => `${theme.fg("accent", key)} ${theme.fg("dim", desc)}`;
	const sep = theme.fg("dim", " · ");
	const ellipsis = theme.fg("dim", "…");

	// Greedy flow: pack pairs into the content column, wrapping under the
	// eyebrow when a line would overflow. Continuation lines align with the
	// first content column so the key map reads as a tidy block.
	const flowGroup = (label: string, pairs: string[]): string[] => {
		const out: string[] = [];
		const prefix =
			" ".repeat(INDENT) +
			theme.fg("warning", label) +
			" ".repeat(Math.max(1, EYEBROW_W - visibleWidth(label))) +
			" ".repeat(GAP);
		let line = prefix;
		let lineW = contentStart;

		for (const seg of pairs) {
			const segW = visibleWidth(seg);
			if (lineW === contentStart) {
				const fit = segW <= contentWidth ? seg : truncateToWidth(seg, contentWidth, ellipsis);
				line += fit;
				lineW += visibleWidth(fit);
			} else if (lineW + visibleWidth(sep) + segW <= width) {
				line += sep + seg;
				lineW += visibleWidth(sep) + segW;
			} else {
				out.push(line);
				const fit = segW <= contentWidth ? seg : truncateToWidth(seg, contentWidth, ellipsis);
				line = " ".repeat(contentStart) + fit;
				lineW = contentStart + visibleWidth(fit);
			}
		}
		out.push(line);
		return out;
	};

	// --- Identity line: bold accent "pi", muted version, no leading spacing ---
	lines.push(`${theme.bold(theme.fg("accent", "pi"))} ${theme.fg("muted", `v${VERSION}`)}`);
	lines.push("");

	// --- Key map, grouped by intent ---
	lines.push(
		...flowGroup("control", [
			pair("esc", "interrupt"),
			pair("ctrl+c", "clear"),
			pair("ctrl+d", "exit"),
			pair("ctrl+z", "suspend"),
			pair("ctrl+k", "delete to end"),
		]),
		...flowGroup("models", [
			pair("ctrl+p", "next"),
			pair("shift+ctrl+p", "prev"),
			pair("ctrl+l", "select"),
			pair("shift+tab", "thinking"),
		]),
		...flowGroup("view", [pair("ctrl+o", "tools"), pair("ctrl+t", "thinking"), pair("ctrl+g", "editor")]),
		...flowGroup("input", [
			pair("/", "commands"),
			pair("!", "bash"),
			pair("!!", "bash·nc"),
			pair("alt+enter", "follow-up"),
			pair("alt+up", "queue"),
			pair("ctrl+v", "image"),
			pair("drop", "attach files"),
		]),
	);

	// --- Hint ---
	lines.push("");
	lines.push(" ".repeat(INDENT) + theme.fg("muted", "Pi can explain its own features and look up its docs."));

	return lines.map((line) => truncateToWidth(line, width, ellipsis));
}

function readUsage(ctx: ExtensionContext) {
	let totalInput = 0;
	let totalOutput = 0;
	let totalCost = 0;
	let latestCacheHitRate: number | undefined;

	for (const entry of ctx.sessionManager.getEntries()) {
		if (entry.type === "message" && entry.message.role === "assistant") {
			const m = entry.message;
			totalInput += m.usage.input;
			totalOutput += m.usage.output;
			totalCost += m.usage.cost.total;

			const promptTokens = m.usage.input + m.usage.cacheRead + m.usage.cacheWrite;
			latestCacheHitRate = promptTokens > 0 ? (m.usage.cacheRead / promptTokens) * 100 : undefined;
		}
	}
	return { totalInput, totalOutput, totalCost, latestCacheHitRate, contextUsage: ctx.getContextUsage() };
}

function applyHeader(
	ctx: ExtensionContext,
	starts: ReadonlyMap<string, number>,
	cancelled: ReadonlyMap<string, number | undefined>,
): void {
	ctx.ui.setHeader((tui, theme) => {
		let cached: { width: number; lines: string[] } | undefined;
		return {
			...installToolGroups(tui, theme, starts, cancelled),
			render(width: number) {
				if (cached?.width !== width) cached = { width, lines: renderHeader(theme, width) };
				return cached.lines;
			},
			invalidate() {
				cached = undefined;
			},
		};
	});
}

function restoreHeader(ctx: ExtensionContext): void {
	ctx.ui.setHeader(undefined);
}

/** Clear the visible screen and home the cursor on initial launch.
 *
 * This pushes the shell prompt and pre-Pi output out of view while keeping the
 * normal screen buffer, so the mouse wheel can still scroll the terminal page.
 * Scrollback is preserved.
 */
function clearVisibleScreenOnStartup(): void {
	if (process.stdout.isTTY) {
		process.stdout.write("\x1b[2J\x1b[H");
	}
}

// ── Extension ────────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
	let renderHandle: RenderHandle | undefined;
	let disposeFooter: (() => void) | undefined;
	let enabled = true;
	const starts = new Map<string, number>();
	const cancelled = new Map<string, number | undefined>();
	function startCall(id: string) {
		if (!starts.has(id)) starts.set(id, performance.now());
	}
	function cancelCall(id: string) {
		if (cancelled.has(id)) return;
		const start = starts.get(id);
		cancelled.set(id, start === undefined ? undefined : performance.now() - start);
		starts.delete(id);
	}
	pi.on("message_update", ({ assistantMessageEvent: update }, ctx) => {
		if (ctx.mode !== "tui" || !("contentIndex" in update)) return;
		const block = update.partial.content[update.contentIndex];
		if (block?.type === "toolCall" && block.name && block.id) startCall(block.id);
	});
	pi.on("message_end", ({ message }, ctx) => {
		if (ctx.mode !== "tui" || message.role !== "assistant" || message.stopReason !== "aborted") return;
		for (const block of message.content) {
			if (block.type === "toolCall") cancelCall(block.id);
		}
	});
	pi.on("tool_execution_start", (event, ctx) => {
		if (ctx.mode === "tui" && !event.parentToolCallId) startCall(event.toolCallId);
	});
	pi.on("tool_execution_end", (event, ctx) => {
		if (!event.parentToolCallId && event.isError && ctx.signal?.aborted && starts.has(event.toolCallId)) {
			cancelCall(event.toolCallId);
		}
		starts.delete(event.toolCallId);
	});
	let workingSince: number | undefined;
	let workingTimer: ReturnType<typeof setInterval> | undefined;
	let lastDoneIn: number | undefined;
	let modeWorkingMessage: string | undefined;
	const speedTiers = new Map<string, SpeedTier | null>();
	const unverifiedTiers = new Set<string>();

	const guide =
		"Start each codemode script with a // @title: comment describing its planned action in a short verb phrase (e.g. // @title: Find the goal notice renderer). If using // @options:, put the title on the next line.";
	const unsubscribeTranscript = pi.events.on("pi:transcript-renderer", (accept) => {
		if (enabled && typeof accept === "function") accept({ mount: createTranscriptView, codemodeGuide: guide });
	});
	pi.on("before_agent_start", (event, ctx) => {
		if (!enabled || ctx.mode !== "tui" || !event.systemPromptOptions?.selectedTools.includes("codemode")) return;
		const { promptGuidelines } = event.systemPromptOptions;
		if (!promptGuidelines.includes(guide)) promptGuidelines.push(guide);
	});

	const unsubscribeMode = pi.events.on("pi-mode:working-message", (message) => {
		if (message === undefined || typeof message === "string") modeWorkingMessage = message || undefined;
	});

	function requestFooterRender(): void {
		renderHandle?.requestRender();
	}

	function speedKey(model: ExtensionContext["model"]): string | undefined {
		if (model?.provider === "openai" || model?.provider === "openai-codex") return `${model.provider}/${model.id}`;
	}

	const speedDir = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "fast-mode");
	function speedFile(key: string): string {
		return join(speedDir, createHash("sha256").update(key).digest("hex"));
	}

	function readSpeedTier(key: string): SpeedTier | null {
		try {
			const saved = readFileSync(speedFile(key), "utf8").trim();
			return saved === "fast" || saved === "ultrafast" ? saved : null;
		} catch {
			return null;
		}
	}

	function applySpeedTier(key: string, tier: SpeedTier | null): void {
		const previous = speedTiers.get(key) ?? null;
		speedTiers.set(key, tier);
		if (previous !== tier) pi.events.emit("pi-senja:speed-tier-change", key);
	}

	async function restoreSpeedTier(ctx: ExtensionContext, retry = false) {
		const model = ctx.model;
		const key = speedKey(model);
		if (!key || !model || speedTiers.has(key)) return;
		const wasUnverified = unverifiedTiers.has(key);
		if (wasUnverified && !retry) return;
		const saved = readSpeedTier(key);
		if (!saved) {
			unverifiedTiers.delete(key);
			applySpeedTier(key, null);
			return;
		}
		const issue = await getTierIssue(ctx, model, saved);
		if (speedTiers.has(key)) return;
		if (issue === "unverified") {
			unverifiedTiers.add(key);
		} else {
			unverifiedTiers.delete(key);
			applySpeedTier(key, issue ? null : saved);
		}
		if (issue && (issue !== "unverified" || !wasUnverified) && ctx.hasUI) {
			ctx.ui.notify(tierIssueMessage(issue, key, saved), "warning");
		}
	}

	function setSpeedTier(key: string, tier: SpeedTier | null): void {
		applySpeedTier(key, tier);
		unverifiedTiers.delete(key);
		if (tier) {
			mkdirSync(speedDir, { recursive: true });
			writeFileSync(speedFile(key), `${tier}\n`);
		} else {
			rmSync(speedFile(key), { force: true });
		}
	}

	function clearWorkingTimers(): void {
		if (workingTimer !== undefined) {
			clearInterval(workingTimer);
			workingTimer = undefined;
		}
	}

	// Re-render when state that the footer displays changes.
	pi.on("thinking_level_select", requestFooterRender);
	pi.on("model_select", async (_event, ctx) => {
		await restoreSpeedTier(ctx, true);
		requestFooterRender();
	});

	// Inject the active speed tier into OpenAI requests. /fast maps to service_tier
	// "priority": the ChatGPT backend rejects the literal "fast" value.
	pi.on("before_provider_request", async (event, ctx) => {
		const model = ctx.model;
		const key = speedKey(model);
		const payload = event.payload as { model?: string; service_tier?: unknown } | undefined;
		if (!key || !model || !payload || payload.model !== model.id) return;
		await restoreSpeedTier(ctx);
		const tier = speedTiers.get(key);
		if (!tier || payload.service_tier !== undefined) return;
		return { ...payload, service_tier: wireTier(tier) };
	});

	// Track how long the current prompt has been running.
	pi.on("agent_start", (_event, ctx) => {
		clearWorkingTimers();
		workingSince = Date.now();
		lastDoneIn = undefined;

		if (ctx.mode !== "tui") return;

		let lastMessage: string | undefined;
		const tick = () => {
			if (workingSince === undefined) return;
			const elapsed = formatDuration(Date.now() - workingSince);
			const message = `${modeWorkingMessage ?? "Working…"} ${elapsed}`;
			if (message === lastMessage) return;
			try {
				ctx.ui.setWorkingMessage(message);
				lastMessage = message;
			} catch {
				// Ignore if the UI is already torn down.
			}
			requestFooterRender();
		};

		tick();
		workingTimer = setInterval(tick, 250);
	});

	pi.on("agent_start", async (_event, ctx) => {
		const key = speedKey(ctx.model);
		if (!key || !unverifiedTiers.has(key)) return;
		await restoreSpeedTier(ctx, true);
		requestFooterRender();
	});

	// Report final duration and clean up timers.
	pi.on("agent_end", (_event, ctx) => {
		starts.clear();
		clearWorkingTimers();

		if (workingSince !== undefined) {
			lastDoneIn = Date.now() - workingSince;
			workingSince = undefined;
		}

		requestFooterRender();

		// Show a notification and working message with the total elapsed time.
		// The working message area may be hidden after streaming ends, so we
		// make it visible first. The footer also displays this until the next task.
		if (lastDoneIn !== undefined && ctx.mode === "tui") {
			try {
				ctx.ui.setWorkingVisible(true);
				ctx.ui.setWorkingMessage(`Worked for ${formatDuration(lastDoneIn)}`);
				ctx.ui.notify(`Worked for ${formatDuration(lastDoneIn)}`, "info");
			} catch {
				// Ignore if the UI is already torn down.
			}
		}
	});

	function applyFooter(ctx: ExtensionContext): void {
		disposeFooter?.();
		ctx.ui.setFooter((tui, theme, footerData) => {
			disposeFooter?.();
			renderHandle = tui;
			const unsubscribeBranch = footerData.onBranchChange(() => tui.requestRender());
			let disposed = false;
			const dispose = () => {
				if (disposed) return;
				disposed = true;
				unsubscribeBranch();
				if (disposeFooter === dispose) {
					disposeFooter = undefined;
					renderHandle = undefined;
				}
			};
			disposeFooter = dispose;
			let cached: { key: string; model: ExtensionContext["model"]; usage: ReturnType<typeof readUsage> } | undefined;

			return {
				dispose,
				invalidate() {
					cached = undefined;
				},
				render(width: number): string[] {
					if (width <= 0) return [];
					const manager = ctx.sessionManager;
					// Pi's session is append-only; older hosts without the cheap entry count use the uncached path.
					const key =
						"getEntryCount" in manager && typeof manager.getEntryCount === "function"
							? `${manager.getSessionId()}:${manager.getLeafId()}:${manager.getEntryCount()}`
							: "";
					if (!cached || !key || cached.key !== key || cached.model !== ctx.model) {
						cached = { key, model: ctx.model, usage: readUsage(ctx) };
					}
					const { totalInput, totalOutput, totalCost, latestCacheHitRate, contextUsage } = cached.usage;
					const contextWindow = contextUsage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
					const contextTokens = contextUsage?.tokens ?? null;
					const contextPercent = contextUsage?.percent ?? null;
					const contextPctValue = contextPercent ?? 0;

					// ── Location / session metadata ──────────────────────────────────
					const cwd = sanitizeStatus(formatCwd(ctx.sessionManager.getCwd()));
					const branch = sanitizeStatus(footerData.getGitBranch() ?? "");
					const sessionName = sanitizeStatus(ctx.sessionManager.getSessionName() ?? "");

					// ── Provider / model / effort metadata ───────────────────────────
					const provider = sanitizeStatus(ctx.model?.provider ?? "none");
					const modelId = sanitizeStatus(ctx.model?.id ?? "no-model");
					const reasoning = ctx.model?.reasoning ?? false;
					const usingSubscription = ctx.model ? ctx.modelRegistry.isUsingOAuth(ctx.model) : false;

					// ── Line 1: location left, provider ▪ model ▪ effort right ───────
					let locationBlock = theme.fg("accent", cwd);
					if (branch) {
						locationBlock += ` ${theme.fg("dim", "branch")} ${theme.fg("success", branch)}`;
					}
					if (sessionName) {
						locationBlock += ` ${theme.fg("dim", "session")} ${theme.fg("text", sessionName)}`;
					}

					let modelBlock = `${theme.fg(providerColor(provider), provider)} ${theme.fg("dim", GLYPH.square)} ${theme.fg("text", modelId)}`;
					if (reasoning) {
						const level = pi.getThinkingLevel();
						modelBlock += ` ${theme.fg("dim", GLYPH.square)} ${theme.fg(effortColor(level), level)}`;
					}
					const modelKey = speedKey(ctx.model);
					const tier = modelKey && speedTiers.get(modelKey);
					if (tier) {
						modelBlock += ` ${theme.fg("dim", GLYPH.square)} ${theme.fg("warning", tier)}`;
					}

					const line1 = alignRight(locationBlock, modelBlock, width, theme);

					// ── Line 2: working/done timer + stats left, context right ───────
					const stats: string[] = [];

					if (totalInput > 0) {
						stats.push(`${theme.fg("dim", "in")} ${theme.fg("accent", `↑${fmtTokens(totalInput)}`)}`);
					}
					if (totalOutput > 0) {
						stats.push(`${theme.fg("dim", "out")} ${theme.fg("success", `↓${fmtTokens(totalOutput)}`)}`);
					}
					if (latestCacheHitRate !== undefined) {
						stats.push(
							`${theme.fg("dim", "cache hit")} ${theme.fg(
								cacheHitColor(latestCacheHitRate),
								`${latestCacheHitRate.toFixed(1)}%`,
							)}`,
						);
					}

					if (totalCost > 0) {
						const costText = `$${totalCost.toFixed(3)}${usingSubscription ? " (sub)" : ""}`;
						stats.push(`${theme.fg("dim", "cost")} ${theme.fg("warning", costText)}`);
					}

					const statsBlock = stats.join(` ${theme.fg("dim", GLYPH.pipe)} `);

					let contextBlock = "";
					if (contextTokens !== null && contextTokens > 0) {
						const pctText = theme.fg(stressColor(contextPctValue, 70, 90), `${contextPctValue.toFixed(1)}%`);
						const contextText = `${theme.fg("text", fmtTokens(contextTokens))}${theme.fg("dim", "/")}${theme.fg("text", fmtTokens(contextWindow))}`;
						// Fit the context block within the available width so the right-hand
						// numbers aren't truncated (e.g. 50k/500k becoming 50k/5...).
						const reserved = visibleWidth(pctText) + visibleWidth(contextText) + 4 + 2; // separators + brackets
						const barWidth = Math.max(6, Math.min(16, width - reserved));
						contextBlock = `${renderBar(theme, contextPctValue, barWidth)} ${pctText} ${theme.fg("dim", GLYPH.square)} ${contextText}`;
					}

					let timerBlock = "";
					if (workingSince !== undefined) {
						timerBlock = `${theme.fg("dim", "working")} ${theme.fg("accent", formatDuration(Date.now() - workingSince))}`;
					} else if (lastDoneIn !== undefined) {
						timerBlock = `${theme.fg("success", "worked")} ${theme.fg("text", `for ${formatDuration(lastDoneIn)}`)}`;
					}

					let rightBlock = statsBlock;
					if (contextBlock) {
						rightBlock = rightBlock ? alignRight(rightBlock, contextBlock, width, theme) : contextBlock;
					}

					let line2: string | undefined;
					if (timerBlock && rightBlock) {
						line2 = alignRight(timerBlock, rightBlock, width, theme);
					} else if (timerBlock) {
						line2 = timerBlock;
					} else if (rightBlock) {
						line2 = rightBlock;
					}

					// ── Optional line 3: raw extension statuses ──────────────────────
					const lines: string[] = [line1];
					if (line2) {
						lines.push(line2);
					}
					const extensionStatuses = footerData.getExtensionStatuses();

					if (extensionStatuses.size > 0) {
						const divider = ` ${GLYPH.pipe} `;
						const rawStatuses = Array.from(extensionStatuses.entries())
							.sort(([a], [b]) => a.localeCompare(b))
							.map(([, text]) => sanitizeStatus(text))
							.filter((text) => text.length > 0)
							.join(divider);
						if (rawStatuses) {
							lines.push(theme.fg("dim", rawStatuses));
						}
					}

					// Truncate every line to exact terminal width; no trailing spacing.
					return lines.map((line) => truncateToWidth(line, width, theme.fg("dim", "…")));
				},
			};
		});
	}

	function restoreFooter(ctx: ExtensionContext): void {
		disposeFooter?.();
		ctx.ui.setFooter(undefined);
	}

	// Toggle command.
	pi.registerCommand("senja", {
		description: "Toggle the Senja header, footer, and tool groups",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				if (ctx.hasUI) ctx.ui.notify("Senja requires terminal UI mode", "info");
				return;
			}
			enabled = !enabled;
			if (enabled) {
				applyFooter(ctx);
				applyHeader(ctx, starts, cancelled);
				ctx.ui.notify("Senja enabled", "info");
			} else {
				restoreFooter(ctx);
				restoreHeader(ctx);
				ctx.ui.notify("Default UI restored", "info");
			}
		},
	});

	const speedTierCommand = (tier: SpeedTier): Parameters<ExtensionAPI["registerCommand"]>[1] => ({
		description: `OpenAI ${tier} processing: on | off (service_tier: ${tier === "fast" ? "priority" : "ultrafast"})`,
		getArgumentCompletions: (prefix: string) =>
			["on", "off"].filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value })),
		handler: async (args, ctx) => {
			const model = ctx.model;
			const key = speedKey(model);
			let speedTier = key ? speedTiers.get(key) : null;
			const arg = args.trim().toLowerCase();
			if (arg !== "on" && arg !== "off") {
				if (ctx.hasUI) ctx.ui.notify(speedTier ?? "Fast and Ultrafast are off", "info");
				return;
			}
			if (!model || !key) {
				if (ctx.hasUI) ctx.ui.notify("Speed tiers require an OpenAI model", "warning");
				return;
			}
			if (arg === "on") {
				const issue = await getTierIssue(ctx, model, tier);
				if (issue) {
					if (speedTiers.get(key) === tier) {
						applySpeedTier(key, null);
						if (issue === "unverified") {
							speedTiers.delete(key);
							unverifiedTiers.add(key);
						}
						requestFooterRender();
					}
					if (ctx.hasUI) ctx.ui.notify(tierIssueMessage(issue, key, tier), "warning");
					return;
				}
			}
			const configuredTier = arg === "off" ? (speedTier ?? readSpeedTier(key)) : tier;
			if (arg === "on" || !configuredTier || configuredTier === tier) {
				speedTier = arg === "on" ? tier : null;
				try {
					setSpeedTier(key, speedTier);
				} catch {
					if (ctx.hasUI) ctx.ui.notify("Speed setting changed for this session but could not be saved", "warning");
				}
			}
			requestFooterRender();
			if (!ctx.hasUI) return;
			if (!speedTier) {
				ctx.ui.notify(`${tier} mode off`, "info");
				return;
			}
			ctx.ui.notify(speedTier, "info");
		},
	});

	pi.registerCommand("fast", speedTierCommand("fast"));
	pi.registerCommand("ultrafast", speedTierCommand("ultrafast"));

	pi.on("session_start", async (event, ctx) => {
		speedTiers.clear();
		unverifiedTiers.clear();
		await restoreSpeedTier(ctx);
		clearWorkingTimers();
		workingSince = undefined;
		lastDoneIn = undefined;
		disposeFooter?.();
		if (ctx.mode !== "tui") return;

		if (event.reason === "startup") {
			clearVisibleScreenOnStartup();
		}

		const result = ctx.ui.setTheme("senja");
		if (!result.success) {
			ctx.ui.notify(`Senja theme: ${result.error ?? "unknown error"}`, "warning");
		}

		if (enabled) {
			applyFooter(ctx);
			applyHeader(ctx, starts, cancelled);
		} else {
			restoreFooter(ctx);
			restoreHeader(ctx);
		}
	});

	pi.on("session_shutdown", () => {
		starts.clear();
		cancelled.clear();
		unsubscribeTranscript();
		unsubscribeMode();
		modeWorkingMessage = undefined;
		clearWorkingTimers();
		workingSince = undefined;
		lastDoneIn = undefined;
		disposeFooter?.();
		renderHandle = undefined;
	});
}
