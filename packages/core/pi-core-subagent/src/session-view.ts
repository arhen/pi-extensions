import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	AssistantMessageComponent,
	CustomEditor,
	calculateContextTokens,
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ExtensionAPI,
	getMarkdownTheme,
	getSelectListTheme,
	type KeybindingsManager,
	parseSessionEntries,
	type Theme,
	type ThemeColor,
	ToolExecutionComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	Key,
	matchesKey,
	Spacer,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { PeekTask } from "./peek.ts";
import type { TaskRef } from "./types.ts";
import { currentBranch } from "./worktree.ts";

const POLL_MS = 700;
const BRANCH_TTL_MS = 3000;
/** The newest replies that the speed is taken from, as pi-core-tps-stats counts. */
export const MAX_SAMPLES = 200;
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const BUILTIN_TOOLS: Record<string, (cwd: string) => any> = {
	bash: createBashToolDefinition,
	read: createReadToolDefinition,
	edit: createEditToolDefinition,
	write: createWriteToolDefinition,
	grep: createGrepToolDefinition,
	find: createFindToolDefinition,
	ls: createLsToolDefinition,
};

function userText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part) => part?.type === "text")
		.map((part) => part.text)
		.join("\n");
}

// Mirrors pi-senja's footer so the subagent view reads like the leader's.
const PROVIDER_COLOR: Record<string, ThemeColor> = {
	anthropic: "accent",
	openai: "success",
	"openai-codex": "success",
	google: "warning",
	"google-vertex": "warning",
	"amazon-bedrock": "thinkingHigh",
	"github-copilot": "mdLink",
	deepseek: "thinkingLow",
	xai: "error",
	groq: "error",
	"opencode-go": "accent",
};
const stressColor = (pct: number): ThemeColor => (pct >= 90 ? "error" : pct >= 70 ? "warning" : "accent");

function tokens(n: number): string {
	if (n < 1000) return String(n);
	if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
	return `${(n / 1_000_000).toFixed(1)}M`;
}

const cacheColor = (pct: number): ThemeColor => (pct < 30 ? "error" : pct < 70 ? "warning" : "success");
const speedColor = (rate: number): ThemeColor =>
	rate <= 40 ? "error" : rate <= 80 ? "warning" : rate < 100 ? "text" : "success";

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = sorted.length >> 1;
	return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function lasted(ms: number): string {
	if (ms < 10_000) return `${(ms / 1000).toFixed(1).replace(".", ",")}s`;
	const s = Math.round(ms / 1000);
	return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

export interface ChildStats {
	cwd: string;
	provider?: string;
	model?: string;
	input: number;
	output: number;
	cost: number;
	/** What the child's context holds now; 0 when unknown, as right after a compaction. */
	context: number;
	/** Percent of the latest prompt that was read from cache. */
	cacheHit?: number;
	/** Tokens per second of each reply since the model or its thinking level last changed. */
	rates: number[];
}

interface TranscriptRenderer {
	mount(
		chat: Container,
		tui: TUI,
		theme: Theme,
		starts?: ReadonlyMap<string, number>,
		cancelled?: ReadonlyMap<string, number | undefined>,
	): { root: Container; dispose(): void };
	installTitles?(pi: ExtensionAPI): void;
	trackWrites?(pi: ExtensionAPI): void;
}

export function transcriptRenderer(pi: ExtensionAPI) {
	let renderer: TranscriptRenderer | undefined;
	pi.events.emit("pi:transcript-renderer", (provider: TranscriptRenderer) => {
		if (typeof provider?.mount === "function") renderer = provider;
	});
	return renderer;
}

function transcript(
	sessionFile: string,
	tui: TUI,
	hideThinking: boolean,
	theme: Theme,
	renderer?: TranscriptRenderer,
	live?: PeekTask["transcript"],
	codemode?: SessionViewOptions["codemode"],
) {
	const root = new Container();
	const stats: ChildStats = { cwd: process.cwd(), input: 0, output: 0, cost: 0, context: 0, rates: [] };
	const pending = new Map<string, ToolExecutionComponent>();
	const cancelled = live?.cancelled ?? new Map<string, number | undefined>();
	const mounted = renderer?.mount(root, tui, theme, live?.starts, cancelled);
	const md = getMarkdownTheme();
	let cursor = 0;
	let savedRows = 0;
	let streaming: AssistantMessageComponent | undefined;
	const appendAssistant = (message: AssistantMessage, partial: boolean) => {
		const assistant = streaming ?? new AssistantMessageComponent(undefined, hideThinking, md);
		assistant.updateContent(message, partial);
		streaming = partial ? assistant : undefined;
		root.addChild(assistant);
		for (const block of message.content) {
			if (block.type !== "toolCall") continue;
			let tool = pending.get(block.id);
			if (!tool || Reflect.get(tool, "toolName") !== block.name) {
				const definition = block.name === "codemode" ? codemode : BUILTIN_TOOLS[block.name]?.(stats.cwd);
				tool = new ToolExecutionComponent(block.name, block.id, block.arguments, {}, definition, tui, stats.cwd);
				pending.set(block.id, tool);
			} else tool.updateArgs(block.arguments);
			root.addChild(tool);
			if (!partial && (message.stopReason === "aborted" || message.stopReason === "error")) {
				if (message.stopReason === "aborted" && !cancelled.has(block.id)) cancelled.set(block.id, undefined);
				tool.updateResult({
					content: [{ type: "text", text: message.errorMessage || message.stopReason }],
					isError: true,
				});
				pending.delete(block.id);
			}
		}
	};
	const stream = () => {
		root.children.length = savedRows;
		if (live?.message) appendAssistant(live.message, true);
	};
	const refresh = () => {
		let entries: any[];
		try {
			entries = parseSessionEntries(readFileSync(sessionFile, "utf8"));
		} catch {
			return;
		}
		if (entries[0]?.type === "session") stats.cwd = entries[0].cwd;
		root.children.length = savedRows;
		for (; cursor < entries.length; cursor++) {
			const entry = entries[cursor];
			if (entry.type === "model_change" || entry.type === "thinking_level_change") stats.rates = [];
			if (entry.type === "compaction") stats.context = 0;
			if (entry.type !== "message") continue;
			const message = entry.message;
			if (message.role === "user") {
				const text = userText(message.content);
				if (!text) continue;
				root.addChild(new Spacer(1));
				root.addChild(new UserMessageComponent(text, md));
			} else if (message.role === "assistant") {
				const usage = message.usage;
				if (usage) {
					stats.input += usage.input ?? 0;
					stats.output += usage.output ?? 0;
					stats.cost += usage.cost?.total ?? 0;
					const prompt = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
					stats.cacheHit = prompt > 0 ? ((usage.cacheRead ?? 0) / prompt) * 100 : undefined;
					stats.context = calculateContextTokens(usage) || stats.context;
					const took = Date.parse(entry.timestamp) - message.timestamp;
					if (usage.output > 0 && took > 0)
						stats.rates = [...stats.rates, (usage.output * 1000) / took].slice(-MAX_SAMPLES);
				}
				stats.provider = message.provider ?? stats.provider;
				stats.model = message.model ?? stats.model;
				appendAssistant(message, false);
			} else if (message.role === "toolResult") {
				pending.get(message.toolCallId)?.updateResult(message);
				pending.delete(message.toolCallId);
			}
		}
		savedRows = root.children.length;
	};
	return {
		root: mounted?.root ?? root,
		stats,
		refresh,
		stream,
		dispose: mounted?.dispose,
		live: () => pending.size > 0,
	};
}

/** pi's editor with the subagent's working state in its top border, like the leader's. */
class ChildEditor extends CustomEditor {
	status: (() => string | undefined) | undefined;

	protected override renderTopBorder(width: number, hiddenLineCount: number): string {
		const text = this.status?.();
		if (!text || width < visibleWidth(text) + 5) return super.renderTopBorder(width, hiddenLineCount);
		return this.borderColor("── ") + text + this.borderColor(` ${"─".repeat(width - visibleWidth(text) - 4)}`);
	}
}

export interface SessionViewOptions {
	tui: TUI;
	theme: Theme;
	keybindings: KeybindingsManager;
	getTasks: () => PeekTask[];
	startTask: TaskRef;
	renderer?: TranscriptRenderer;
	codemode?: ConstructorParameters<typeof ToolExecutionComponent>[4];
	leaderBusy: () => boolean;
	hideThinking: boolean;
	contextWindow: (provider: string | undefined, model: string | undefined) => number | undefined;
	/** Whether a signed-in account pays for the model instead of a key. */
	subscription?: (provider: string | undefined, model: string | undefined) => boolean;
	/** Deliver a typed message to the task; returns a short outcome for the footer. */
	send: (task: PeekTask, message: string) => string;
	close: () => void;
}

/**
 * A subagent session in the whole window, with pi's editor talking to that subagent. Not a real
 * session switch: pi's switchSession aborts the active turn and session_shutdown kills every
 * child, so the leader and the subagents keep running underneath and Esc returns to the leader.
 */
export function createSessionView(opts: SessionViewOptions) {
	const { tui, theme } = opts;
	let target = opts.startTask;
	let fromBottom = 0;
	let viewport = 10;
	let hideThinking = opts.hideThinking;
	let cache:
		| (ReturnType<typeof transcript> & { file: string; size: number; width: number; seq?: number; lines: string[] })
		| undefined;
	const reset = () => {
		cache?.dispose?.();
		cache = undefined;
	};
	let layout: { width: number; head: number; pad: number; start: number; end: number } | undefined;
	let notice: { text: string; until: number } | undefined;
	const timer = setInterval(() => tui.requestRender(), POLL_MS / 7);

	const current = () => {
		const tasks = opts.getTasks();
		// Task ids repeat across runs, so identity is the pair — never the id alone.
		const index = tasks.findIndex((t) => t.runId === target.runId && t.taskId === target.taskId);
		return { tasks, index, task: index === -1 ? undefined : tasks[index] };
	};

	const editor = new ChildEditor(
		tui,
		{ borderColor: (s) => theme.fg("borderMuted", s), selectList: getSelectListTheme() },
		opts.keybindings,
		{ paddingX: 0 },
	);
	editor.status = () => {
		const task = current().task;
		if (!task?.running) return undefined;
		const frame = SPINNER[Math.floor(Date.now() / 80) % SPINNER.length];
		const since = task.startedAt ? ` ${Math.floor((Date.now() - task.startedAt) / 1000)}s` : "";
		return `${theme.fg("accent", frame ?? "")} ${theme.fg("muted", `${task.agent} is working…${since}`)}`;
	};
	editor.onAction("app.thinking.toggle", () => {
		hideThinking = !hideThinking;
		reset();
		tui.requestRender();
	});
	editor.onSubmit = (value) => {
		const message = value.trim();
		const { task } = current();
		if (!message || !task) return;
		editor.addToHistory(message);
		fromBottom = 0;
		notice = { text: `${task.agent}: ${opts.send(task, message)}`, until: Date.now() + 4000 };
		tui.requestRender();
	};

	const body = (task: PeekTask | undefined, width: number) => {
		if (!task?.sessionFile) return { lines: [theme.fg("dim", "  (agent has not started yet)")], stats: undefined };
		let size = 0;
		try {
			size = statSync(task.sessionFile).size;
		} catch {}
		if (cache?.file !== task.sessionFile || size < cache.size) {
			reset();
			cache = {
				...transcript(task.sessionFile, tui, hideThinking, theme, opts.renderer, task.transcript, opts.codemode),
				file: task.sessionFile,
				size: -1,
				width: -1,
				lines: [],
			};
		}
		const changed = cache.size !== size;
		const seq = task.transcript?.revision;
		const streamed = seq !== cache.seq;
		if (changed) cache.refresh();
		if (streamed || changed) cache.stream();
		cache.seq = seq;
		if (changed || streamed || cache.width !== width || (opts.renderer && cache.live())) {
			const previous = cache.lines.length;
			cache.lines = [...cache.root.render(width)];
			if (fromBottom > 0 && previous) fromBottom += Math.max(0, cache.lines.length - previous);
			cache.size = size;
			cache.width = width;
		}
		return cache;
	};
	const switchTask = (step: number) => {
		const { tasks, index } = current();
		if (tasks.length === 0) return;
		const next = tasks[(Math.max(0, index) + step + tasks.length) % tasks.length]!;
		reset();
		target = { runId: next.runId, taskId: next.taskId };
		fromBottom = 0;
	};
	const scroll = (rows: number) => {
		fromBottom = Math.max(0, fromBottom + rows);
	};

	let branchSeen: { cwd: string; at: number; name: string | undefined } | undefined;
	const branchOf = (cwd: string) => {
		if (branchSeen?.cwd !== cwd || Date.now() - branchSeen.at > BRANCH_TTL_MS) {
			branchSeen = { cwd, at: Date.now(), name: currentBranch(cwd) };
		}
		return branchSeen.name;
	};

	const footer = (task: PeekTask | undefined, stats: ChildStats | undefined, width: number): string[] => {
		const dim = (s: string) => theme.fg("dim", s);
		const home = homedir();
		const cwd = stats?.cwd.startsWith(home) ? `~${stats.cwd.slice(home.length)}` : (stats?.cwd ?? "");
		const model = [
			stats?.provider && theme.fg(PROVIDER_COLOR[stats.provider.toLowerCase()] ?? "muted", stats.provider),
			stats?.model && theme.fg("text", stats.model),
			task?.thinking && theme.getThinkingBorderColor(task.thinking as never)(task.thinking),
		]
			.filter(Boolean)
			.join(dim(" ▪ "));
		// The worktree of a finished task is gone; its branch is not.
		const branch = (stats && branchOf(stats.cwd)) ?? task?.branch;
		const place = theme.fg("accent", cwd) + (branch ? ` ${dim("branch")} ${theme.fg("success", branch)}` : "");
		const left1 = truncateToWidth(place, Math.max(0, width - visibleWidth(model) - 1), "…");
		const gap1 = Math.max(1, width - visibleWidth(left1) - visibleWidth(model));
		const parts = stats
			? [
					`${dim("in")} ${theme.fg("accent", `↑${tokens(stats.input)}`)}`,
					`${dim("out")} ${theme.fg("success", `↓${tokens(stats.output)}`)}`,
					...(stats.cacheHit === undefined
						? []
						: [`${dim("cache hit")} ${theme.fg(cacheColor(stats.cacheHit), `${stats.cacheHit.toFixed(1)}%`)}`]),
					...(stats.cost > 0
						? [
								`${dim("cost")} ${theme.fg("warning", `$${stats.cost.toFixed(3)}${opts.subscription?.(stats.provider, stats.model) ? " (sub)" : ""}`)}`,
							]
						: []),
				]
			: [];
		const usageParts = stats?.rates.length ? parts.length : 0;
		if (stats?.rates.length) {
			const rate = median(stats.rates);
			parts.push(`${dim("eff")} ${theme.fg(speedColor(rate), String(Math.round(rate)))} ${dim("t/s")}`);
			const waits = task?.firstTokens?.waits;
			if (waits?.length) parts.push(`${theme.fg("warning", lasted(median(waits)))} ${dim("ttft")}`);
		}
		const window = opts.contextWindow(stats?.provider, stats?.model);
		let ctx = "";
		if (stats && window && stats.context > 0) {
			const pct = (stats.context / window) * 100;
			const pctText = theme.fg(stressColor(pct), `${pct.toFixed(1)}%`);
			const sizes = `${theme.fg("text", tokens(stats.context))}${dim("/")}${theme.fg("text", tokens(window))}`;
			const barWidth = Math.max(6, Math.min(16, width - visibleWidth(pctText) - visibleWidth(sizes) - 6));
			const filled = Math.max(0, Math.min(barWidth, Math.round((pct / 100) * barWidth)));
			const bar = `${dim("[")}${theme.fg(stressColor(pct), "█".repeat(filled))}${dim("░".repeat(barWidth - filled))}${dim("]")}`;
			ctx = `${bar} ${pctText} ${dim("▪")} ${sizes}`;
		}
		// Where it is narrow the usage goes first, as in the leader's footer.
		for (let i = 0; i < usageParts; i++) {
			if (visibleWidth(parts.join(" | ")) + visibleWidth(ctx) < width) break;
			parts.shift();
		}
		const left2 = truncateToWidth(parts.join(dim(" | ")), Math.max(0, width - visibleWidth(ctx) - 1), "…");
		const gap2 = Math.max(1, width - visibleWidth(left2) - visibleWidth(ctx));
		return [
			truncateToWidth(`${left1}${" ".repeat(gap1)}${model}`, width, "…"),
			truncateToWidth(`${left2}${" ".repeat(gap2)}${ctx}`, width, "…"),
		];
	};

	return {
		get focused() {
			return editor.focused;
		},
		set focused(value: boolean) {
			editor.focused = value;
		},
		render(width: number): string[] {
			const rows = tui.terminal.rows;
			const { tasks, index, task } = current();
			const busy = opts.leaderBusy();
			const bar = theme.bg(
				"selectedBg",
				truncateToWidth(
					` ${theme.fg("accent", "◀ Leader")} ${busy ? theme.fg("warning", "● working") : theme.fg("success", "○ idle")}${theme.fg("dim", " · esc back · tab agent · pgup/pgdn scroll · enter send · shift+enter newline")}`,
					width,
					"…",
					true,
				),
			);
			const crumb = task
				? ` ${theme.fg("accent", theme.bold(`subagent: ${task.agent}`))} ${theme.fg("muted", `${task.status} · ${index + 1}/${tasks.length}`)}`
				: theme.fg("dim", " (no subagents)");
			const head = [bar, truncateToWidth(crumb, width, "…", true)];
			const { lines, stats } = body(task, width);
			const input = editor.render(width);
			const foot = footer(task, stats, width);
			if (notice && Date.now() > notice.until) notice = undefined;
			const status = notice
				? theme.fg("accent", ` ${notice.text}`)
				: fromBottom > 0
					? theme.fg("warning", ` ↑ ${fromBottom} lines above live · pgdn / end → live`)
					: task && !task.running
						? theme.fg("dim", " end of session · typing resumes it")
						: "";
			viewport = Math.max(1, rows - head.length - 1 - input.length - foot.length);
			fromBottom = Math.min(fromBottom, Math.max(0, lines.length - viewport));
			const end = lines.length - fromBottom;
			const window = lines.slice(Math.max(0, end - viewport), end);
			// Blank filler above a short transcript shifts every row; the click mapping must know it.
			layout = {
				width,
				head: head.length,
				pad: Math.max(0, viewport - window.length),
				start: Math.max(0, end - viewport),
				end,
			};
			while (window.length < viewport) window.unshift("");
			return [
				...head,
				...window.map((l) => truncateToWidth(l, width, "", true)),
				truncateToWidth(status, width, "…", true),
				...input,
				...foot,
			];
		},
		handleInput(data: string): void {
			if (matchesKey(data, Key.escape) && !editor.isShowingAutocomplete()) {
				opts.close();
				return;
			}
			const empty = editor.getText() === "";
			if (matchesKey(data, Key.tab) && !editor.isShowingAutocomplete()) switchTask(1);
			else if (matchesKey(data, Key.shift("tab"))) switchTask(-1);
			else if (matchesKey(data, Key.pageUp)) scroll(viewport);
			else if (matchesKey(data, Key.pageDown)) scroll(-viewport);
			else if (empty && matchesKey(data, Key.home)) scroll(Number.MAX_SAFE_INTEGER);
			else if (empty && matchesKey(data, Key.end)) fromBottom = 0;
			else editor.handleInput(data);
			tui.requestRender();
		},
		handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
			if (event.type === "wheel" && event.wheelDelta) {
				scroll(-event.wheelDelta);
				return { handled: true };
			}
			if (event.type !== "click" || event.button !== "left" || !layout || !cache || layout.width !== event.width)
				return undefined;
			// The transcript is cached as flat lines; hand the click back to its own components, which
			// is what makes the thinking blocks (MouseRegion) and anything else clickable.
			const y = layout.start + event.y - layout.head - layout.pad;
			if (event.y < layout.head + layout.pad || y >= layout.end || y < 0) return undefined;
			const before = cache.lines.length;
			if (!cache.root.handleMouse({ ...event, y, height: before })) return undefined;
			cache.lines = [...cache.root.render(layout.width)];
			// Keep the clicked line under the pointer as the block grows or shrinks.
			fromBottom = Math.max(0, fromBottom + cache.lines.length - before);
			tui.requestRender();
			return { handled: true };
		},
		invalidate(): void {
			if (cache) {
				cache.root.invalidate();
				cache.width = -1;
			}
			editor.invalidate();
		},
		dispose(): void {
			reset();
			clearInterval(timer);
		},
	};
}
