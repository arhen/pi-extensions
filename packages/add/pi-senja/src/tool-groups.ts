import {
	AssistantMessageComponent,
	CustomMessageComponent,
	type Theme,
	ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	foregroundAnsi,
	indexedColor,
	Markdown,
	MouseRegion,
	mixColors,
	rgbColor,
	Spacer,
	sliceByColumn,
	stripTerminalSequences,
	Text,
	type TUI,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

import { titleHeader } from "./codemode-title.ts";
import { countDiff } from "./diff-counts.ts";

type ToolRow = Component & {
	toolName: string;
	toolCallId: string;
	executionStarted?: boolean;
	args?: Record<string, unknown>;
	isPartial: boolean;
	expanded: boolean;
	outputPad?: number;
	result?: {
		isError: boolean;
		durationMs?: number;
		details?: {
			diff?: string;
			senjaCounts?: ReturnType<typeof countDiff>;
			cancelled?: boolean;
			answers?: { questionIndex: number; kind: string; answer?: string | null; selected?: string[] }[];
		};
		content?: { type: string; text?: string }[];
	};
	setExpanded(value: boolean): void;
};

function summary(value: unknown): string {
	if (typeof value !== "string") return "";
	return stripTerminalSequences(value.slice(0, 2048))
		.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
}

const graphemes = new Intl.Segmenter();
const colorSpan = /(\x1b\[38;(?:2;\d+;\d+;\d+|5;\d+)m)([^\x1b]+)/g;

function createShimmer(theme: Theme) {
	const ramps = new Map<string, string[]>();
	const target = theme.appearance === "light" ? rgbColor(0, 0, 0) : rgbColor(255, 255, 255);
	return (line: string, frame: number) => {
		const width = visibleWidth(line);
		if (width < 2) return line;
		const center = (frame * 2) % width;
		const radius = Math.min(9, width / 2);
		let column = 0;
		let cursor = 0;
		// Only tint foreground spans. Leave bold, resets, tree guides and unstyled text intact.
		return line.replace(colorSpan, (span, ansi: string, text: string, offset) => {
			column += visibleWidth(line.slice(cursor, offset));
			cursor = offset + span.length;
			let ramp = ramps.get(ansi);
			if (!ramp) {
				const [mode, r, g, b] = ansi.slice(5, -1).split(";").map(Number);
				const base = mode === 5 ? indexedColor(r!) : rgbColor(r!, g!, b!);
				ramp = Array.from({ length: 9 }, (_, i) =>
					i ? foregroundAnsi(mixColors(base, target, i / 24, "srgb"), mode === 5 ? "256color" : "truecolor") : ansi,
				);
				ramps.set(ansi, ramp);
			}
			let result = ansi;
			let previous = 0;
			for (const { segment } of graphemes.segment(text)) {
				const dx = Math.abs(column - center);
				const distance = Math.min(dx, width - dx);
				const level = distance >= radius ? 0 : Math.round(4 * (1 + Math.cos((Math.PI * distance) / radius)));
				if (level !== previous) result += ramp[level];
				result += segment;
				previous = level;
				column += visibleWidth(segment);
			}
			return previous ? result + ansi : result;
		});
	};
}

function describe(tool: ToolRow): [verb: string, subject: string, hasTitle?: boolean] {
	const a = tool.args ?? {};
	switch (tool.toolName) {
		case "read": {
			const path = summary(a.file_path ?? a.path) || ".";
			if (typeof a.offset !== "number" && typeof a.limit !== "number") return ["Explored", path];
			const start = typeof a.offset === "number" ? a.offset : 1;
			return ["Explored", `${path}:${start}${typeof a.limit === "number" ? `-${start + a.limit - 1}` : ""}`];
		}
		case "ls":
			return ["Explored", summary(a.path) || "."];
		case "find":
		case "grep":
			return ["Searched", summary(a.pattern)];
		case "web_search":
			return ["Searched the web", summary(a.query)];
		case "ask_user_question": {
			const questions = Array.isArray(a.questions) ? (a.questions as Record<string, unknown>[]) : [];
			const details = tool.result?.details;
			if (details?.cancelled) return ["Asked", `${summary(questions[0]?.header)} · declined`];
			const answers = details?.answers;
			if (!Array.isArray(answers) || questions.length === 0) return ["Asked", summary(questions[0]?.question)];
			if (questions.length > 1) return ["Asked", `${questions.length} questions`];
			return [
				"Asked",
				questions
					.map((q, i) => {
						const answer = answers.find((entry) => entry.questionIndex === i);
						if (!answer) return "";
						const value = answer.kind === "multi" ? (answer.selected ?? []).join(", ") : (answer.answer ?? "");
						return `${summary(q.header) || `Q${i + 1}`}: ${summary(value)}`;
					})
					.filter(Boolean)
					.join(" · "),
			];
		}
		case "edit":
		case "write":
			return ["", summary(a.path ?? a.file_path)];
		case "bash":
			return ["Ran", summary(a.command)];
		case "codemode": {
			const code = a.code ?? a.input ?? a.source ?? a.script;
			const title = typeof code === "string" ? titleHeader.exec(code) : undefined;
			const plan = summary(title?.[1]);
			return ["Ran", plan || summary(code), !!plan];
		}
		default:
			return ["Called", summary(a.path ?? a.query)];
	}
}

function sourceText(tool: ToolRow) {
	const args = tool.args ?? {};
	let raw: unknown;
	let first = 1;
	if (tool.toolName === "codemode") raw = args.code;
	else if (tool.toolName === "write") raw = args.content;
	else if (tool.toolName === "read" && !tool.result?.isError) {
		raw = tool.result?.content?.find((block) => block.type === "text")?.text;
		if (typeof args.offset === "number" && Number.isSafeInteger(args.offset)) first = Math.max(1, args.offset);
	}
	if (typeof raw !== "string" || !raw) return;
	return { raw, first };
}

function indentedDetails(
	tool: ToolRow,
	theme: Theme,
	previews: WeakSet<Component>,
	tui: TUI,
): Component & { guide: string; revision: number } {
	let inset = 0;
	let top = 0;
	let padTop = 0;
	let editorRows = 0;
	let padBottom = 0;
	let hiddenReadRows = 0;
	let height = 0;
	let contentWidth = 0;
	let gutter = 0;
	let outputGutter = 0;
	let codeEnd = 0;
	let previousSource: string | undefined;
	let logicalLines: string[] = [];
	let cached:
		| { lines: readonly string[]; width: number; guide: string; revision: number; first?: number; body: string[] }
		| undefined;
	const blank = /^(?:\s|\x1b\[[\d;:]*m)*$/;
	return {
		guide: "",
		revision: 0,
		invalidate: () => tool.invalidate(),
		render(width) {
			const image = tool.result?.content?.some((block) => block.type === "image");
			const source = image ? undefined : sourceText(tool);
			if (source?.raw !== previousSource) {
				previousSource = source?.raw;
				logicalLines = previousSource?.replace(/\r/g, "").replace(/\t/g, "   ").trimEnd().split("\n") ?? [];
				cached = undefined;
			}
			const digits = source ? Math.max(2, String(source.first + logicalLines.length - 1).length) : 0;
			gutter = digits && width >= 16 ? digits + 2 : 0;
			const innerPad = image ? 0 : gutter ? 2 : (tool.outputPad ?? 1);
			inset = Math.max(0, visibleWidth(this.guide) - innerPad);
			const guide = sliceByColumn(this.guide, 0, inset);
			contentWidth = Math.max(1, width - inset - gutter - (width >= 16 ? 2 : 0));
			const lines = tool.render(contentWidth);
			if (
				cached?.width === width &&
				cached.guide === this.guide &&
				cached.revision === this.revision &&
				cached.first === source?.first &&
				cached.lines.length === lines.length &&
				lines.every((line, i) => line === cached!.lines[i])
			) {
				return cached.body;
			}
			height = lines.length;
			top = 0;
			while (top < height && blank.test(lines[top]!)) top++;
			const plain = (line: string) => stripTerminalSequences(line).trim();
			const innerWidth = Math.max(1, contentWidth - 2 * (tool.outputPad ?? 1));
			const [, subject] = describe(tool);
			const titles = [`${tool.toolName} ${subject}`, tool.toolName];
			if (process.env.HOME && subject.startsWith(`${process.env.HOME}/`)) {
				titles.unshift(`${tool.toolName} ~${subject.slice(process.env.HOME.length)}`);
			}
			const headerStart = top;
			if (tool.toolName === "bash" && visibleWidth(subject) <= innerWidth - 2) titles.unshift(`$ ${subject}`);
			for (const title of titles) {
				const parts = wrapTextWithAnsi(title, innerWidth);
				if (!parts.every((part, i) => top + i < height && plain(lines[top + i]!) === part.trim())) continue;
				top += parts.length;
				while (!image && top < height && blank.test(lines[top]!)) top++;
				break;
			}
			let end = height;
			while (!image && end > top && blank.test(lines[end - 1]!)) end--;
			hiddenReadRows = tool.toolName === "read" && source ? Math.max(0, end - top - 5) : 0;
			if (end === top) return [];
			const clipped = previews.has(tool) ? hiddenReadRows : 0;
			const displayEnd = end - clipped;
			// Keep non-redundant renderer metadata (ranges, limits, invalid arguments).
			const firstLine = stripTerminalSequences(lines[top]!);
			const redundant = top === headerStart && firstLine.trimStart().startsWith(`${tool.toolName} `);
			const labelEnd = redundant
				? firstLine.length - firstLine.trimStart().length + visibleWidth(tool.toolName) + 1
				: 0;
			const numbers = new Map<number, string>();
			codeEnd = top;
			if (source) {
				let row = top;
				let started = false;
				for (const [i, logical] of logicalLines.entries()) {
					if (row >= displayEnd) break;
					if (!started && !logical.trim()) continue;
					const parts = wrapTextWithAnsi(logical, innerWidth);
					if (!parts.every((part, j) => row + j < end && plain(lines[row + j]!) === part.trim())) break;
					numbers.set(row, String(source.first + i));
					row += parts.length;
					codeEnd = Math.min(row, displayEnd);
					started = true;
				}
			}
			outputGutter =
				tool.toolName === "codemode" && codeEnd > top ? gutter : Math.max(0, innerPad - (tool.outputPad ?? 1));
			const resultIndent = " ".repeat(outputGutter);
			const fills = (["toolPendingBg", "toolSuccessBg", "toolErrorBg"] as const).map((role) => theme.getBgAnsi(role));
			const diff =
				tool.toolName === "edit" &&
				!tool.result?.isError &&
				!!(tool.result?.details?.diff || Reflect.get(tool, "rendererState")?.callComponent?.preview?.diff);
			const surface = (text: string) => theme.bg("toolSuccessBg", text.replace(/\x1b\[(?:0?|49)m/g, "$&" + fills[1]));
			const body = lines.slice(top, displayEnd).map((line, i) => {
				// Graphics sequences and their reserved rows belong to Pi's image renderer.
				if (image && (!line.trim() || line.includes("\x1b_G") || line.includes("\x1b]1337;File="))) return guide + line;
				let content = i === 0 && labelEnd ? sliceByColumn(line, labelEnd, contentWidth) : line;
				for (const fill of fills) if (fill) content = content.replaceAll(fill, "");
				const code = top + i < codeEnd;
				if (!code && !diff) return guide + resultIndent + content;
				const number = numbers.get(top + i);
				const cell = number && gutter ? ` ${theme.fg("dim", number.padStart(digits))} ` : " ".repeat(gutter);
				return guide + surface(cell + content);
			});
			editorRows = diff ? body.length : codeEnd - top;
			padTop = !image && (editorRows || body.length > 1) ? 1 : 0;
			padBottom = !image && body.length > 1 && editorRows !== body.length ? 1 : 0;
			if (padBottom) body.push(guide);
			if (editorRows) {
				const pad = guide + theme.bg("toolSuccessBg", " ".repeat(gutter + contentWidth));
				body.splice(editorRows, 0, pad);
				body.unshift(pad);
			} else if (padTop) body.unshift(guide);
			if (clipped) {
				body.push(truncateToWidth(this.guide + theme.fg("muted", `… ${clipped} more lines · click to expand`), width));
			}
			cached = { lines, width, guide: this.guide, revision: this.revision, first: source?.first, body };
			return body;
		},
		handleMouse(event) {
			if (hiddenReadRows && event.type === "click" && event.button === "left") {
				if (previews.has(tool)) previews.delete(tool);
				else previews.add(tool);
				cached = undefined;
				tui.requestRender();
				return { handled: true };
			}
			const row = event.y - padTop;
			if (row < 0 || (editorRows && row === editorRows) || event.y >= event.height - padBottom) return;
			const y = row + top - (editorRows && row > editorRows ? 1 : 0);
			const x = event.x - inset - (y < codeEnd ? gutter : outputGutter);
			if (x < 0 || x >= contentWidth) return;
			const full = tool.expanded;
			const result = tool.handleMouse?.({ ...event, x, y, width: contentWidth, height });
			if (tool.toolName === "codemode" && full && !tool.expanded) previews.add(tool);
			return result;
		},
	};
}

/** Answered questions read as Q → A instead of the tool's raw JSON arguments. */
function answeredDetails(tool: ToolRow, theme: Theme) {
	const questions = Array.isArray(tool.args?.questions) ? (tool.args.questions as Record<string, unknown>[]) : [];
	const answers = tool.result?.details?.answers ?? [];
	return {
		guide: "",
		revision: 0,
		invalidate() {},
		render(width: number) {
			const prefix = sliceByColumn(this.guide, 0, Math.max(0, visibleWidth(this.guide) - 1));
			const inner = Math.max(1, width - visibleWidth(prefix) - 1);
			const lines: string[] = [];
			for (const [i, question] of questions.entries()) {
				const header = summary(question.header) || `Q${i + 1}`;
				lines.push(
					...wrapTextWithAnsi(
						`${theme.fg("customMessageLabel", header)}  ${theme.fg("dim", summary(question.question))}`,
						inner,
					),
				);
				const answer = answers.find((entry) => entry.questionIndex === i);
				const value = !answer
					? "no answer"
					: answer.kind === "multi"
						? (answer.selected ?? []).join(", ")
						: (answer.answer ?? "");
				const parts = wrapTextWithAnsi(theme.fg("text", summary(value)), Math.max(1, inner - 4));
				parts.forEach((line, index) => {
					lines.push(`${index ? "    " : `  ${theme.fg("success", "→")} `}${line}`);
				});
				lines.push("");
			}
			if (lines.length) lines.pop();
			return [this.guide ?? "", ...lines.map((line) => truncateToWidth(`${prefix} ${line}`, width)), ""];
		},
	};
}

function isToolRow(row: Component): row is ToolRow {
	return row instanceof ToolExecutionComponent && typeof Reflect.get(row, "toolName") === "string";
}

function thinkingRow(region: MouseRegion, theme: Theme, tui: TUI): Component & { guide?: string; live: boolean } {
	const child = Reflect.get(region, "child");
	const open = child instanceof Markdown;
	const padding = open ? (Reflect.get(child, "paddingX") ?? 0) : 0;
	const margin = " ".repeat(padding);
	const glyph = "\uEA61 ";
	const litBulb = theme.fg("warning", glyph);
	const bulb = theme.fg("dim", glyph);
	const indent = " ".repeat(visibleWidth(bulb));
	return {
		live: false,
		render(width) {
			const label = theme.italic(theme.fg("thinkingText", this.live ? "Thinking…" : "Thought"));
			const guide = this.guide ?? " ";
			if (!open) return [truncateToWidth(guide + (this.live ? litBulb : bulb) + label, width)];
			const prefix = guide + indent;
			const inner = Math.max(1, width - visibleWidth(prefix));
			const lines = region.render(inner + padding).map((line) => {
				const text = line.startsWith(margin) ? line.slice(padding) : line;
				return truncateToWidth(prefix + text, width, "");
			});
			return [this.guide ?? "", ...lines, this.guide ?? ""];
		},
		handleMouse(event) {
			if (event.type !== "click" || event.button !== "left") return;
			if (open && (event.y === 0 || event.y === event.height - 1)) return;
			const inset = visibleWidth(this.guide ?? " ") + indent.length;
			const result = region.handleMouse({
				...event,
				x: Math.max(0, event.x - inset) + padding,
				y: event.y - (open ? 1 : 0),
				width: Math.max(1, event.width - inset) + padding,
				height: event.height - (open ? 2 : 0),
			});
			if (result?.handled) tui.requestRender();
			return result;
		},
		invalidate: () => region.invalidate(),
	};
}

/** Format milliseconds as a human-readable duration. */
export function formatDuration(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000));
	if (totalSeconds < 60) return `${totalSeconds}s`;

	const s = totalSeconds % 60;
	const totalMinutes = Math.floor(totalSeconds / 60);
	if (totalMinutes < 60) return `${totalMinutes}m ${s}s`;

	const m = totalMinutes % 60;
	const h = Math.floor(totalMinutes / 60);
	return `${h}h ${m}m ${s}s`;
}

export function installToolGroups(
	tui: TUI,
	theme: Theme,
	starts?: ReadonlyMap<string, number>,
	cancelled?: ReadonlyMap<string, number | undefined>,
) {
	// ponytail: Pi 1.x exposes per-tool renderers, not transcript grouping; leave unknown layouts alone until Pi ships a group hook.
	const document = tui.children?.[0];
	if (!(document instanceof Container) || document.children.length !== 3) return;
	const [header, resources, chat] = document.children;
	if (!(header instanceof Container && resources instanceof Container && chat instanceof Container)) return;

	const mounted = createTranscriptView(chat, tui, theme, starts, cancelled, () => {
		const viewport =
			"getPrimaryScrollView" in tui && typeof tui.getPrimaryScrollView === "function"
				? tui.getPrimaryScrollView()
				: undefined;
		viewport?.scrollTo(viewport.scrollTop, { disableFollow: true });
	});
	document.children[2] = mounted.root;
	return {
		dispose() {
			mounted.dispose();
			if (document.children[2] === mounted.root) document.children[2] = chat;
		},
	};
}

export function createTranscriptView(
	chat: Container,
	tui: TUI,
	theme: Theme,
	starts?: ReadonlyMap<string, number>,
	cancelled?: ReadonlyMap<string, number | undefined>,
	holdScroll?: () => void,
) {
	const blockGap = new Spacer(1);
	const branchGap: Component = {
		render: (width) => [width >= 8 ? theme.fg("dim", "   │") : ""],
		invalidate() {},
	};
	const goalRows = new WeakMap<CustomMessageComponent, MouseRegion>();
	function goalRow(card: CustomMessageComponent) {
		const message = Reflect.get(card, "message");
		if (
			message?.customType !== "goal-ui" ||
			typeof message.content !== "string" ||
			Reflect.get(card, "customRenderer")
		) {
			return;
		}
		let row = goalRows.get(card);
		if (!row) {
			const title = summary(message.content.split("\n", 1)[0]) || "Goal";
			row = new MouseRegion(
				{
					render(width) {
						const limit = Math.max(1, Math.floor(width / 2));
						const icon = theme.fg("muted", Reflect.get(card, "_expanded") ? "▾" : "▸");
						const label = ` ${theme.fg("dim", "•")} ${theme.fg("customMessageLabel", title)}`;
						return [limit <= 2 ? icon : `${truncateToWidth(label, limit - 2, "…")} ${icon}`];
					},
					invalidate() {},
				},
				(event) => {
					if (event.type !== "click" || event.button !== "left") return;
					card.setExpanded(!Reflect.get(card, "_expanded"));
					tui.requestRender();
					return { handled: true };
				},
			);
			goalRows.set(card, row);
		}
		return row;
	}

	const titles = new WeakMap<Component, Text>();
	const controls = new WeakMap<Component, MouseRegion>();
	const showAll = new WeakSet<Component>();
	const previews = new WeakSet<Component>();
	type Thought = ReturnType<typeof thinkingRow>;
	const originals = new WeakMap<Component, MouseRegion>();
	const styledMarkdown = new WeakSet<Markdown>();
	function styleFences(part: Markdown) {
		if (styledMarkdown.has(part) || Object.hasOwn(part, "renderToken")) return;
		const native = Reflect.get(part, "renderToken");
		if (typeof native !== "function") return;
		// ponytail: Pi has no block renderer hook; override this instance only while its native token method exists.
		Reflect.set(
			part,
			"renderToken",
			(token: { type: string; text: string; lang?: string; raw?: string }, width: number, ...rest: unknown[]) => {
				if (token.type !== "code" || !/^ {0,3}(?:`{3,}|~{3,})/.test(token.raw ?? "") || width < 1)
					return native.call(part, token, width, ...rest);
				const source = stripTerminalSequences(token.text)
					.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
					.replace(/\t/g, "    ")
					.split("\n");
				const lang = summary(token.lang).split(" ")[0] || "code";
				const inset = width >= 8 ? " " : "";
				const gutter = width >= 4 ? theme.fg("borderMuted", "▏") + " " : "";
				const inner = width - inset.length - visibleWidth(gutter);
				const lines = [inset + theme.fg("customMessageLabel", truncateToWidth(lang, width - inset.length, "…"))];
				for (const logical of source) {
					for (const row of wrapTextWithAnsi(logical, inner)) lines.push(inset + gutter + theme.fg("text", row));
				}
				if (rest[0] && rest[0] !== "space") lines.push("");
				return lines;
			},
		);
		styledMarkdown.add(part);
		part.invalidate();
	}
	function styleThoughts(message: AssistantMessageComponent): Thought[] | undefined {
		const [content] = message.children;
		if (message.children.length !== 1 || !(content instanceof Container)) return;
		const thoughts: Thought[] = [];
		let onlyThoughts = true;
		for (const [i, part] of content.children.entries()) {
			if (part instanceof Spacer) continue;
			if (part instanceof Markdown) styleFences(part);
			const region = originals.get(part) ?? part;
			const child = region instanceof MouseRegion ? Reflect.get(region, "child") : undefined;
			if (!(region instanceof MouseRegion) || !(child instanceof Text || child instanceof Markdown)) {
				onlyThoughts = false;
				continue;
			}
			if (child instanceof Text && Reflect.get(message, "hiddenThinkingLabel") === "") continue;
			const row = region === part ? thinkingRow(region, theme, tui) : (part as Thought);
			if (region === part) {
				originals.set(row, region);
				content.children[i] = row;
			}
			row.guide = undefined;
			row.live =
				i === content.children.length - 1 &&
				Reflect.get(message, "isStreaming") === true &&
				Reflect.get(message, "lastMessage")?.content.at(-1)?.type === "thinking";
			thoughts.push(row);
		}
		return onlyThoughts ? thoughts : undefined;
	}
	const color = !process.env.NO_COLOR;
	const motion = !process.env.REDUCE_MOTION && color;
	const shimmer = createShimmer(theme);
	let frame = 0;
	let animation: ReturnType<typeof setInterval> | undefined;
	let pressed: Component | undefined;
	let settle: ReturnType<typeof setTimeout> | undefined;
	const editCounts = new WeakMap<object, ReturnType<typeof countDiff>>();
	const calls = new WeakMap<
		Component,
		{
			label: Text;
			row: MouseRegion;
			details?: ReturnType<typeof indentedDetails>;
			labelKey?: string;
		}
	>();
	function historyControl(first: ToolRow, title: Text) {
		return new MouseRegion(title, (event) => {
			if (event.type !== "click" || event.button !== "left") return;
			if (showAll.has(first)) showAll.delete(first);
			else {
				showAll.add(first);
				holdScroll?.();
			}
			if (motion) {
				clearTimeout(settle);
				pressed = first;
				settle = setTimeout(() => {
					pressed = undefined;
					tui.requestRender();
				}, 150);
			}
			tui.requestRender();
			return { handled: true };
		});
	}

	function createCall(tool: ToolRow) {
		const label = new Text("", 0, 0);
		const row = new MouseRegion(label, (event) => {
			if (event.type !== "click" || event.button !== "left") return;
			if (tool.toolName === "read") {
				if (tool.expanded) previews.delete(tool);
				else previews.add(tool);
				tool.setExpanded(!tool.expanded);
			} else if (tool.toolName !== "codemode") tool.setExpanded(!tool.expanded);
			else if (tool.expanded || previews.has(tool)) {
				previews.delete(tool);
				if (tool.expanded) tool.setExpanded(false);
			} else previews.add(tool);
			tui.requestRender();
			return { handled: true };
		});
		return { label, row };
	}

	const view = new Container();
	const render = view.render.bind(view);
	let revision = 0;
	view.invalidate = () => {
		revision++;
		chat.invalidate();
	};
	view.render = (width) => {
		let animating = false;
		const rows: Component[] = [];
		let run: ToolRow[] = [];
		let name = "";
		const before = new Map<ToolRow, Thought[]>();
		let pending: { message: AssistantMessageComponent; regions: Thought[] }[] = [];
		const flush = () => {
			const first = run[0];
			if (!first) return;
			const grouped = run.length > 1;
			let failed = 0;
			let interrupted = 0;
			for (const tool of run) {
				if (!tool.result?.isError) continue;
				if (cancelled?.has(tool.toolCallId)) interrupted++;
				else failed++;
			}
			const heading = () => {
				const [verb] = describe(first);
				const settled = interrupted ? "muted" : "success";
				const role = failed ? "error" : run.some((tool) => tool.isPartial) ? "warning" : settled;
				const dot = theme.fg(role, "•");
				const action = theme.bold(theme.fg("customMessageLabel", verb || (name === "edit" ? "Edit" : "Write")));
				return ` ${dot} ${action}${verb && name !== "ask_user_question" ? ` ${theme.fg("toolTitle", summary(name))}` : ""}`;
			};
			rows.push(blockGap);
			if (grouped) {
				let title = titles.get(first);
				if (!title) {
					title = new Text("", 0, 0);
					titles.set(first, title);
				}
				const status = failed ? theme.fg("error", ` · ${failed} failed`) : "";
				const caption = `${heading()} ×${run.length}${status}`;
				if (run.length <= 10) {
					title.setText(truncateToWidth(caption, width));
					rows.push(title);
				} else {
					let control = controls.get(first);
					if (!control) {
						control = historyControl(first, title);
						controls.set(first, control);
					}
					const action = theme.fg(
						pressed === first ? "toolTitle" : "muted",
						showAll.has(first) ? "Show less" : "Show all",
					);
					const titleLine = truncateToWidth(caption, width);
					title.setText(
						visibleWidth(titleLine) + 3 + visibleWidth(action) <= width
							? `${titleLine} · ${action}`
							: `${titleLine}\n${truncateToWidth(action, width)}`,
					);
					rows.push(control);
				}
			}

			for (let i = showAll.has(first) ? 0 : Math.max(0, run.length - 10); i < run.length; i++) {
				const tool = run[i]!;
				let call = calls.get(tool);
				if (!call) {
					call = createCall(tool);
					calls.set(tool, call);
				}
				if (tool.toolName === "read" ? !tool.expanded : tool.expanded) previews.delete(tool);
				const open = tool.expanded || previews.has(tool);
				const last = i === run.length - 1;
				const [, subject, hasTitle] = describe(tool);
				const start = tool.isPartial ? starts?.get(tool.toolCallId) : undefined;
				const error = tool.result?.isError && (cancelled?.has(tool.toolCallId) ? "cancelled" : "failed");
				const running = start !== undefined || tool.executionStarted;
				const state = error || (!tool.isPartial ? "" : running ? "running" : "preparing…");
				const duration =
					state === "cancelled" ? (tool.result?.durationMs ?? cancelled?.get(tool.toolCallId)) : undefined;
				const elapsed = start === undefined ? "" : formatDuration(performance.now() - start);
				const regions = before.get(tool);
				const rowWidth = hasTitle ? width : Math.max(1, Math.floor(width * 0.6));
				const branch = grouped && rowWidth >= 9 ? (last ? "   └─ " : "   ├─ ") : "";
				const guide = width < 8 ? "" : !grouped ? "   " : last ? "      " : "   │  ";
				if (regions) {
					for (const row of regions) {
						row.live = false;
						row.guide = width >= 8 ? theme.fg("dim", "   │  ") : "";
						rows.push(row);
					}
				}
				const active = motion && tool.isPartial && !error && width > 1;
				animating ||= active || !!elapsed;
				const result = !tool.isPartial && !error ? tool.result : undefined;
				let counts = name === "write" ? result?.details?.senjaCounts : undefined;
				if (name === "edit" && result && typeof result.details?.diff === "string") {
					counts = editCounts.get(result) ?? countDiff(result.details.diff);
					editCounts.set(result, counts);
				}
				const labelKey = `${counts?.added}:${counts?.removed}:${revision}:${rowWidth}:${grouped}:${last}:${open}:${state}:${elapsed}:${duration ?? ""}:${active ? frame : 0}:${subject}`;
				if (labelKey !== call.labelKey) {
					call.labelKey = labelKey;
					const available = rowWidth - branch.length - 2;
					let suffix = state && !(state === "failed" && color) ? ` · ${state}` : "";
					if (duration !== undefined) {
						const timed = `${suffix} · ${formatDuration(duration)}`;
						if (timed.length < available) suffix = timed;
					} else if (elapsed) {
						const full = `${suffix} ${elapsed}`;
						suffix = full.length < available ? full : ` · ${elapsed}`;
					}
					const icon = theme.fg("muted", open ? "▾" : "▸");
					const status = suffix.length < available ? theme.fg(state === "failed" ? "error" : "muted", suffix) : "";
					const label = theme.fg("dim", subject || summary(name));
					const title = () =>
						state === "preparing…" ? ` ${theme.fg("warning", "•")} ${theme.fg("toolTitle", summary(name))}` : heading();
					const caption = grouped ? label : !name ? " •" : subject ? `${title()} ${label}` : title();
					const stats =
						counts &&
						Number.isSafeInteger(counts.added) &&
						counts.added >= 0 &&
						Number.isSafeInteger(counts.removed) &&
						counts.removed >= 0
							? ` ${theme.fg("toolDiffAdded", `+${counts.added}`)} ${theme.fg("toolDiffRemoved", `-${counts.removed}`)}`
							: "";
					const tail = stats && visibleWidth(stats) + (grouped ? 1 : 9) <= available ? stats : status;
					const script = truncateToWidth(caption, Math.max(0, available - visibleWidth(tail)), "…");
					const line = `${script}${tail} ${icon}`;
					const row = rowWidth <= 1 ? icon : theme.fg("dim", branch) + (active ? shimmer(line, frame) : line);
					call.label.setText(
						state === "failed" && !open && color
							? theme.style(stripTerminalSequences(row), {
									fg: mixColors(theme.colors.error, theme.colors.toolSuccessBg, 0.15, "srgb"),
								})
							: row,
					);
				}
				rows.push(call.row);
				if (open) {
					call.details ??=
						name === "ask_user_question" ? answeredDetails(tool, theme) : indentedDetails(tool, theme, previews, tui);
					const details = call.details;
					details.revision = revision;
					details.guide = guide.includes("│") ? theme.fg("dim", guide) : guide;
					rows.push(details);
					if (!last) rows.push(branchGap);
				} else call.details = undefined;
			}
			run = [];
			for (const { message } of pending) rows.push(message);
			pending = [];
		};

		for (const child of chat.children) {
			if (isToolRow(child)) {
				if (child.toolName !== name) flush();
				else if (pending.length) {
					before.set(
						child,
						pending.flatMap(({ regions }) => regions),
					);
					pending = [];
				}
				name = child.toolName;
				run.push(child);
			} else {
				if (child instanceof AssistantMessageComponent) {
					const regions = styleThoughts(child);
					if (run.length && regions) {
						if (regions.length) pending.push({ message: child, regions });
						continue;
					}
				}
				flush();
				const notice = child instanceof CustomMessageComponent && goalRow(child);
				if (notice) {
					rows.push(blockGap, notice);
					if (Reflect.get(child, "_expanded")) rows.push(child);
				} else rows.push(child);
			}
		}
		flush();
		if (animating && !animation) {
			animation = setInterval(
				() => {
					frame++;
					tui.requestRender();
				},
				motion ? 25 : 1000,
			);
			animation.unref();
		} else if (!animating && animation) {
			clearInterval(animation);
			animation = undefined;
			frame = 0;
		}
		view.children = rows;
		return render(width);
	};
	return {
		root: view,
		dispose() {
			clearInterval(animation);
			clearTimeout(settle);
			for (const message of chat.children) {
				if (!(message instanceof AssistantMessageComponent)) continue;
				const [content] = message.children;
				if (content instanceof Container) {
					for (const [i, part] of content.children.entries()) {
						if (part instanceof Markdown && styledMarkdown.has(part)) {
							Reflect.deleteProperty(part, "renderToken");
							part.invalidate();
						}
						const original = originals.get(part);
						if (original) content.children[i] = original;
					}
				}
			}
		},
	};
}
