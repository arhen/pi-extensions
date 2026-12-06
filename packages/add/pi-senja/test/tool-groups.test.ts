import { expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	AssistantMessageComponent,
	CustomMessageComponent,
	createCodemodeExtension,
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	initTheme,
	type Theme,
	ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { Container, getCapabilities, setCapabilities, Text, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { countDiff } from "../src/diff-counts.ts";
import { installToolGroups } from "../src/tool-groups.ts";
import { createHarness, plain } from "./harness.ts";

function clickLine(doc: Container, match: string) {
	const screen = doc.render(72).map(plain);
	const y = screen.findIndex((line) => line.includes(match));
	expect(y).toBeGreaterThanOrEqual(0);
	doc.handleMouse({
		type: "click",
		button: "left",
		x: screen[y]!.indexOf(match),
		y,
		screenX: screen[y]!.indexOf(match),
		screenY: y,
		width: 72,
		height: screen.length,
		shift: false,
		alt: false,
		ctrl: false,
	});
}

test("keep headings fixed; open and close each native tool row independently", () => {
	initTheme("dark", false);
	const doc = new Container();
	const chat = new Container();
	doc.children = [new Container(), new Container(), chat];
	const tui = { children: [doc], requestRender() {} } as unknown as TUI;
	const groups = installToolGroups(tui, createHarness().ctx.ui.theme)!;
	const lines = () => doc.render(72).map(plain);
	const output = () => lines().join("\n");
	const click = (match: string) => clickLine(doc, match);
	const tool = (name: string, id: string) =>
		new ToolExecutionComponent(name, id, { code: id, command: id, path: id }, {}, undefined, tui, "/");
	const first = tool("codemode", "one()");
	const second = tool("codemode", "two()");
	chat.addChild(first);
	expect(output()).toContain("• codemode one() · preparing… ▸");
	chat.addChild(new AssistantMessageComponent());
	chat.addChild(second);
	expect(output()).toContain("├─ one() · preparing… ▸");
	for (const [row, result] of [
		[first, "FIRST"],
		[second, "SECOND"],
	] as const) {
		row.updateResult({ content: [{ type: "text", text: result }], isError: false });
	}
	const bash = tool("bash", "echo demo");
	chat.addChild(bash);
	expect(output()).toContain("• bash echo demo · preparing… ▸");
	bash.updateResult({ content: [{ type: "text", text: "line1\nline2\nline3\nline4" }], isError: true });
	const third = tool("codemode", "three()");
	third.updateResult({ content: [], isError: false });
	chat.addChild(third);
	chat.addChild(new Text("visible message", 0, 0));
	const fourth = tool("codemode", "four()");
	fourth.updateResult({ content: [], isError: false });
	chat.addChild(fourth);
	const collapsed = output();
	expect(collapsed).toContain("• Ran codemode ×2");
	expect(lines().filter((line) => line.includes("▸"))).toHaveLength(5);
	expect(collapsed).toContain("• Ran bash echo demo ▸");
	expect(collapsed).toContain("• Ran codemode three() ▸");
	expect(collapsed).toContain("• Ran codemode four() ▸");
	expect(collapsed).not.toContain("line1");
	expect(collapsed).not.toContain("Show details");
	expect(collapsed).not.toContain("line4");
	expect(collapsed).toMatch(/three\(\)[\s\S]*visible message[\s\S]*four\(\)/);
	click("• Ran codemode ×2");
	expect(output()).toBe(collapsed);
	click("two() ▸");
	expect(lines().find((line) => line.includes("SECOND"))).toStartWith("    ");
	expect(output()).toContain("└─ two() ▾");
	const openLines = lines();
	const start = openLines.findIndex((line) => line.includes("two() ▾"));
	const end = openLines.findIndex((line) => line.includes("SECOND"));
	expect(openLines[start + 1]?.trim()).toBe("");
	expect(openLines[start + 2]?.trim()).not.toBe("");
	expect(openLines[end + 1]?.trim()).toBe("");
	expect(output()).toContain("SECOND");
	expect(output()).not.toContain("FIRST");
	click("one() ▸");
	const bothOpen = lines();
	const firstResult = bothOpen.findIndex((line) => line.includes("FIRST"));
	expect(bothOpen[firstResult]).toStartWith("   │  ");
	expect(bothOpen[firstResult + 1]?.trimEnd()).toBe("   │");
	expect(bothOpen[firstResult + 2]?.trimEnd()).toBe("   │");
	expect(bothOpen[firstResult + 3]).toContain("└─ two() ▾");
	expect(output()).toContain("SECOND");
	click("one() ▾");
	expect(output()).not.toContain("FIRST");
	expect(output()).toContain("SECOND");
	click("two() ▾");
	expect(output()).toBe(collapsed);
	const long = tool("codemode", `const data = await tools.read({ path: '例.ts' });\n${"text(data); ".repeat(100)}`);
	long.updateResult({ content: [], isError: false });
	chat.addChild(long);
	for (const width of [12, 24, 71, 72, 160]) {
		const narrow = doc.render(width).map(plain);
		expect(narrow.filter((line) => line.includes("▸"))).toHaveLength(6);
		expect(narrow.every((line) => visibleWidth(line) <= width)).toBe(true);
		const summaries = narrow.filter((line) => line.trimEnd().endsWith("▸"));
		expect(summaries.every((line) => visibleWidth(line.trimEnd()) <= Math.floor(width * 0.6))).toBe(true);
		expect(narrow.at(-1)?.trimEnd()).toMatch(/…(?: · running)? ▸$/);
	}
	groups.dispose();
	expect(doc.children[2]).toBe(chat);
	expect(output()).toContain("FIRST");
});

test("codemode rows use the declared plan, not title-like text inside a script", () => {
	initTheme("dark", false);
	const doc = new Container();
	const chat = new Container();
	doc.children = [new Container(), new Container(), chat];
	const tui = { children: [doc], requestRender() {} } as unknown as TUI;
	installToolGroups(tui, createHarness().ctx.ui.theme);
	const add = (code: string) => {
		const renderer = { renderCall: () => new Text(`codemode\n${code}`, 0, 0) };
		const tool = new ToolExecutionComponent("codemode", code, { code }, {}, renderer, tui, "/");
		tool.updateResult({ content: [], isError: false });
		chat.addChild(tool);
	};
	const out = () => doc.render(72).map(plain).join("\n");
	add("// @title: Check the release baseline and current changes\ntext(0);");
	expect(out()).toContain("Ran codemode Check the release baseline and current changes ▸");
	chat.clear();
	add("// @title: Inspect checks\ntext(1);");
	expect(out()).toContain("Ran codemode Inspect checks ▸");
	expect(out()).not.toContain("text(1)");
	add('// @options: {"timeout_ms":2000}\r\n// @title: Run tests\r\ntext(2);');
	add("text(3);\n// @title: Not a header");
	expect(out()).toContain("├─ Run tests ▸");
	expect(out()).toContain("└─ text(3);");
	clickLine(doc, "Inspect checks ▸");
	expect(out()).toContain("text(1);");
	expect(out()).not.toContain("text(2);");
});

test("streaming codemode titles can change the cap without clipping expanded code", () => {
	initTheme("dark", false);
	const doc = new Container();
	const chat = new Container();
	doc.children = [new Container(), new Container(), chat];
	const tui = { children: [doc], requestRender() {} } as unknown as TUI;
	const groups = installToolGroups(tui, createHarness().ctx.ui.theme)!;
	let code = "inspect(" + "界".repeat(32) + ");";
	const renderer = { renderCall: () => new Text(`codemode\n${code}`, 0, 0) };
	const call = new ToolExecutionComponent("codemode", "id", { code }, {}, renderer, tui, "/");
	chat.addChild(call);
	const screen = (w: number) => doc.render(w).map(plain);
	const row = (w: number) =>
		screen(w)
			.find((s) => /[▸▾]\s*$/.test(s))!
			.trimEnd();
	try {
		for (const w of [1, 2, 3, 7, 13, 47, 79, 100]) {
			expect(visibleWidth(row(w))).toBeLessThanOrEqual(Math.max(1, Math.floor(w * 0.6)));
		}
		call.setExpanded(true);
		expect(screen(100).some((s) => s.includes(code))).toBe(true);
		const plan = "Inspect the saved transcript and compare the complete rendered rows";
		code = `// @options: {}\n// @title: ${plan}\ntext(1)`;
		call.updateArgs({ code });
		expect(row(100)).toContain(plan);
		expect(row(100)).toEndWith("▾");
		code = "// @title:  \n" + "界".repeat(80);
		call.updateArgs({ code });
		expect(visibleWidth(row(100))).toBeLessThanOrEqual(60);
	} finally {
		groups.dispose();
	}
});

test("unchanged labels skip formatting; argument edits and theme invalidation refresh them", () => {
	initTheme("dark", false);
	const harness = createHarness();
	const doc = new Container();
	const chat = new Container();
	doc.children = [new Container(), new Container(), chat];
	const tui = { children: [doc], requestRender() {} } as unknown as TUI;
	installToolGroups(tui, harness.ctx.ui.theme);
	const args = { code: "first()" };
	const call = new ToolExecutionComponent("codemode", "id", args, {}, undefined, tui, "/");
	call.updateResult({ content: [], isError: false });
	chat.addChild(call);
	const out = () => doc.render(72).map(plain).join("\n");
	expect(out()).toContain("first()");
	expect(harness.roles).toContainEqual(["customMessageLabel", "Ran"]);
	const n = harness.roles.length;
	expect(out()).toContain("first()");
	expect(harness.roles.length).toBe(n);
	args.code = "second()";
	call.updateArgs(args);
	expect(out()).toContain("second()");
	const refreshed = harness.roles.length;
	doc.invalidate();
	expect(out()).toContain("second()");
	expect(harness.roles.length).toBeGreaterThan(refreshed);
});

test("parallel calls preserve manual disclosure across partial and final results; wrapped source has logical line numbers", () => {
	initTheme("dark", false);
	const doc = new Container();
	const chat = new Container();
	doc.children = [new Container(), new Container(), chat];
	const tui = { children: [doc], requestRender() {} } as unknown as TUI;
	const harness = createHarness();
	installToolGroups(tui, harness.ctx.ui.theme);
	const out = () => doc.render(72).map(plain).join("\n");
	const make = (id: string, code: string) => {
		const renderer = { renderCall: () => new Text(`codemode\n${code}`, 0, 0) };
		const tool = new ToolExecutionComponent("codemode", id, { code }, {}, renderer, tui, "/");
		tool.markExecutionStarted();
		return tool;
	};
	const first = make("A", `let n = 1;\n${"n++; ".repeat(22)}\ntext(n);`);
	const second = make("B", "text(2);");
	chat.addChild(second);
	expect(out()).toContain("text(2); · running ▸");
	clickLine(doc, "text(2); · running ▸");
	const single = doc.render(72).map((line) => plain(line).trimEnd());
	expect(single.slice(-4)).toEqual([" • Ran codemode text(2); · running ▾", "", "   1  text(2);", ""]);
	chat.removeChild(second);
	chat.addChild(first);
	clickLine(doc, "· running ▸");
	expect(out()).toContain("3  text(n);");
	chat.addChild(second);
	const running = out();
	expect(running.match(/running ▾/g)).toHaveLength(2);
	expect(running).not.toMatch(/^\s*(?:│\s*)?codemode\s*$/m);
	expect(running).toContain("  1  let n = 1;");
	expect(running).toContain("  3  text(n);");
	expect(running.match(/ {2}2 {2}n\+\+;/g)).toHaveLength(1);
	expect(harness.roles.filter(([role]) => role === "toolSuccessBg").map(([, cell]) => plain(cell).trim())).toContain(
		"1  let n = 1;",
	);
	second.updateResult({ content: [{ type: "text", text: "partial" }], isError: false }, true);
	expect(out()).toContain("text(2); · running ▾");
	second.updateResult({ content: [{ type: "text", text: "failure B" }], isError: true });
	expect(out()).toContain("text(2); ▾");
	expect(out()).toContain("  3  text(n);");
	expect(out()).toContain("failure B");
	first.updateResult({ content: [{ type: "text", text: "success A" }], isError: false });
	expect(out()).toContain("  3  text(n);");
	expect(out()).toContain("success A");
	clickLine(doc, "text(2); ▾");
	const rawRow = () => doc.render(72).find((s) => plain(s).includes("└─ text(2);"))!;
	expect(rawRow()).toContain("\x1b[38;2;206;96;90m   └─ text(2); ▸\x1b[39m");
	clickLine(doc, "text(2); ▸");
	expect(rawRow()).toContain(harness.ctx.ui.theme.fg("dim", "text(2);"));
	expect(rawRow()).not.toContain("\x1b[1m");
	expect(out()).toContain("text(2); ▾");
	expect(out()).toContain("failure B");
});

test("goal-ui notices fold independently without swallowing other custom messages", () => {
	initTheme("dark", false);
	const doc = new Container();
	const chat = new Container();
	doc.children = [new Container(), new Container(), chat];
	const tui = { children: [doc], requestRender() {} } as unknown as TUI;
	const card = (customType: string, content: string) =>
		new CustomMessageComponent({ role: "custom", customType, content, display: true, timestamp: 0 });
	chat.addChild(card("goal-ui", "Goal active\n\nObjective: test the preview"));
	chat.addChild(card("goal-ui", "Goal paused\n\nTokens used: 12"));
	chat.addChild(card("other-extension", "Unrelated notice"));
	const groups = installToolGroups(tui, createHarness().ctx.ui.theme)!;
	const out = () => doc.render(72).map(plain).join("\n");
	expect(out()).toContain("• Goal active ▸");
	expect(out()).not.toContain("Objective:");
	expect(out()).toContain("Unrelated notice");
	clickLine(doc, "Goal active ▸");
	expect(out()).toContain("Objective: test the preview");
	expect(out()).not.toContain("Tokens used:");
	clickLine(doc, "Goal active ▾");
	expect(out()).not.toContain("[goal-ui]");
	groups.dispose();
	expect(out()).toContain("Tokens used: 12");
});

test("elapsed tracks per-call starts independently without motion", () => {
	initTheme("dark", false);
	const saved = process.env.REDUCE_MOTION;
	process.env.REDUCE_MOTION = "1";
	const now = spyOn(performance, "now").mockReturnValue(123_000);
	const timer = spyOn(globalThis, "setInterval");
	const clear = spyOn(globalThis, "clearInterval");
	const doc = new Container();
	const chat = new Container();
	doc.children = [new Container(), new Container(), chat];
	const tui = { children: [doc], requestRender() {} } as unknown as TUI;
	const starts = new Map<string, number>();
	const groups = installToolGroups(tui, createHarness().ctx.ui.theme, starts)!;
	try {
		const a = new ToolExecutionComponent("bash", "a", {}, {}, undefined, tui, "/");
		const b = new ToolExecutionComponent("bash", "b", { command: "pwd" }, {}, undefined, tui, "/");
		chat.addChild(a);
		const out = (width = 120) => doc.render(width).map(plain).join("\n");
		expect(out()).toContain("bash · preparing… ▸");
		expect(timer).not.toHaveBeenCalled();
		a.updateArgs({ command: "sleep 90" });
		starts.set("a", 123_000);
		a.markExecutionStarted();
		expect(out()).toContain("sleep 90 · running 0s ▸");
		now.mockReturnValue(213_000);
		chat.addChild(b);
		expect(out()).toContain("sleep 90 · running 1m 30s ▸");
		expect(out()).toContain("pwd · preparing… ▸");
		starts.set("b", 212_000);
		expect(out()).toContain("pwd · running 1s ▸");
		expect(timer).toHaveBeenCalledTimes(1);
		expect(timer.mock.calls[0]?.[1]).toBe(1000);
		for (const width of [18, 50, 71, 120]) {
			const rows = out(width)
				.split("\n")
				.filter((line) => line.includes("▸"));
			expect(rows).toHaveLength(2);
			expect(rows.every((line) => visibleWidth(line.trimEnd()) <= Math.floor(width * 0.6))).toBe(true);
		}
		a.updateResult({ content: [], isError: false });
		expect(out()).not.toContain("1m 30s");
		expect(clear).not.toHaveBeenCalled();
		b.updateResult({ content: [], isError: true });
		expect(out()).not.toContain("running");
		expect(clear).toHaveBeenCalledTimes(1);
	} finally {
		groups.dispose();
		now.mockRestore();
		timer.mockRestore();
		clear.mockRestore();
		if (saved === undefined) delete process.env.REDUCE_MOTION;
		else process.env.REDUCE_MOTION = saved;
	}
});

test("writing arguments does not start the clock; cancellation keeps disclosure and uses Pi’s duration", async () => {
	initTheme("dark", false);
	const h = createHarness();
	await h.emit("session_start", { reason: "resume" });
	const doc = new Container();
	const chat = new Container();
	doc.children = [new Container(), new Container(), chat];
	const tui = { children: [doc], requestRender() {} } as unknown as TUI;
	const header = h.ui.setHeader.mock.calls.at(-1)?.[0]?.(tui, h.ctx.ui.theme);
	const out = () => doc.render(72).map(plain).join("\n");
	const add = (name: string, id: string) => {
		const tool = new ToolExecutionComponent(name, id, { code: id }, {}, undefined, tui, "/");
		chat.addChild(tool);
		return tool;
	};
	const failure = { isError: true, content: [{ type: "text" as const, text: "Operation aborted" }] };
	const now = spyOn(performance, "now").mockReturnValue(1000);
	const writeArgs = (id: string) =>
		h.emit("message_update", {
			assistantMessageEvent: {
				type: "toolcall_delta",
				contentIndex: 0,
				partial: { content: [{ type: "toolCall", id, name: "codemode" }] },
			},
		});
	try {
		const unknown = add("", "?");
		expect(out()).toContain("preparing…");
		chat.removeChild(unknown);
		const a = add("codemode", "a");
		await writeArgs("a");
		expect(out()).toContain("a · preparing… ▸");
		clickLine(doc, "a · preparing… ▸");
		now.mockReturnValue(5000);
		a.updateArgs({ code: "a()" });
		await writeArgs("a");
		expect(out()).toContain("a() · preparing… ▾");
		await h.emit("tool_execution_start", { toolCallId: "a" });
		expect(out()).toContain("a() · running 0s ▾");
		const b = add("codemode", "b");
		await writeArgs("b");
		now.mockReturnValue(8000);
		expect(out()).toContain("a() · running 3s ▾");
		await h.emit("message_end", {
			message: { role: "assistant", stopReason: "aborted", content: [{ type: "toolCall", id: "b" }] },
		});
		b.updateResult(failure);
		const c = add("codemode", "c");
		await h.emit("tool_execution_start", { toolCallId: "c" });
		await h.emit("tool_execution_end", { toolCallId: "c", isError: true });
		c.updateResult(failure);
		const controller = new AbortController();
		now.mockReturnValue(9456);
		controller.abort();
		Object.assign(h.ctx, { signal: controller.signal });
		await h.emit("tool_execution_end", { toolCallId: "a", isError: true });
		const timed = { ...failure, durationMs: 3_750 };
		a.updateResult(timed);
		expect(out()).toContain("a() · cancelled · 3s ▾");
		now.mockReturnValue(30_000);
		expect(out()).toContain("a() · cancelled · 3s ▾");
		expect(out()).toContain("b · cancelled ▸");
		expect(out()).toContain("c ▸");
		expect(out()).toContain("×3 · 1 failed");
		expect(out()).not.toContain("running");
	} finally {
		now.mockRestore();
		if (header && "dispose" in header && typeof header.dispose === "function") header.dispose();
		await h.emit("session_shutdown");
	}
});

test("running shimmer shares one clock, never reflows the row, and stops when idle", () => {
	initTheme("dark", false);
	const saved = [process.env.REDUCE_MOTION, process.env.NO_COLOR];
	const start = spyOn(globalThis, "setInterval");
	const stop = spyOn(globalThis, "clearInterval");
	let tick = () => {};
	const timer = { unref() {} } as ReturnType<typeof setInterval>;
	start.mockImplementation(((fn: () => void) => {
		tick = fn;
		return timer;
	}) as typeof setInterval);
	try {
		delete process.env.NO_COLOR;
		for (const reduced of [false, true]) {
			if (reduced) process.env.REDUCE_MOTION = "1";
			else delete process.env.REDUCE_MOTION;
			const doc = new Container();
			const chat = new Container();
			doc.children = [new Container(), new Container(), chat];
			const requestRender = mock(() => {});
			const tui = { children: [doc], requestRender } as unknown as TUI;
			const groups = installToolGroups(tui, createHarness().ctx.ui.theme)!;
			const add = (code: string) => {
				const tool = new ToolExecutionComponent("codemode", code, { code }, {}, undefined, tui, "/");
				tool.markExecutionStarted();
				chat.addChild(tool);
				return tool;
			};
			start.mockClear();
			stop.mockClear();
			const a = add("🧑🏽‍💻 界 e\u0301");
			const b = add("b()");
			requestRender.mockClear();
			const initial = doc.render(72);
			expect(start).toHaveBeenCalledTimes(reduced ? 0 : 1);
			if (!reduced) {
				let changed = false;
				const row = initial.map(plain).findIndex((line) => line.includes("b()"));
				const width = visibleWidth(plain(initial[row]!).trimEnd()) - "   └─ ".length;
				for (let i = 1; i <= width; i++) {
					tick();
					const next = doc.render(72);
					expect(next.map(plain)).toEqual(initial.map(plain));
					changed ||= next[row] !== initial[row];
					if (i === width) expect(next[row]).toBe(initial[row]);
				}
				expect(changed).toBe(true);
				expect(requestRender).toHaveBeenCalledTimes(width);
			}
			a.updateResult({ content: [], isError: false });
			doc.render(72);
			expect(stop).not.toHaveBeenCalled();
			b.updateResult({ content: [], isError: true });
			expect(doc.render(72).map(plain).join("\n")).toContain("b() ▸");
			expect(stop).toHaveBeenCalledTimes(reduced ? 0 : 1);
			groups.dispose();
		}
	} finally {
		start.mockRestore();
		stop.mockRestore();
		for (const [i, key] of ["REDUCE_MOTION", "NO_COLOR"].entries()) {
			if (saved[i] === undefined) delete process.env[key];
			else process.env[key] = saved[i];
		}
	}
});

test("codemode opens to Pi's five visual lines; clicking the hint reveals only this result", () => {
	initTheme("dark", false);
	const harness = createHarness();
	const doc = new Container();
	const chat = new Container();
	doc.children = [new Container(), new Container(), chat];
	const tui = { children: [doc], requestRender() {} } as unknown as TUI;
	installToolGroups(tui, harness.ctx.ui.theme);
	createCodemodeExtension()({
		...harness.api,
		registerTool: (definition) => {
			for (const code of ["text(a);", "text(b);"]) {
				const tool = new ToolExecutionComponent("codemode", code, { code }, {}, definition, tui, "/");
				const text = `${"x".repeat(1000)}END-${code}`;
				tool.updateResult({
					content: [{ type: "text", text }],
					details: { calls: [{ name: "lookup", args: "{}", status: "ok" }] },
					isError: false,
				});
				chat.addChild(tool);
			}
		},
	});
	const screen = () => doc.render(72).map(plain).join("\n");
	clickLine(doc, "text(a); ▸");
	clickLine(doc, "text(b); ▸");
	expect(screen().match(/more lines,/g)).toHaveLength(2);
	expect(screen().match(/x{8,}/g)).toHaveLength(10);
	const lines = screen().split("\n");
	const nested = lines.findIndex((line) => line.includes("✓ lookup"));
	const last = lines.findIndex((line) => line.includes("more lines,"));
	expect(nested).toBeGreaterThan(0);
	expect(last).toBeGreaterThan(nested);
	expect(lines.slice(nested - 1, last + 1).every((line) => /^ {3}│[^│└]*$/.test(line))).toBe(true);
	const raw = doc.render(72);
	const sourceRow = lines.findIndex((line) => line.includes("1  text(a);"));
	for (const i of [sourceRow - 1, sourceRow + 1]) {
		expect(raw[i]).toContain(harness.ctx.ui.theme.bg("toolSuccessBg", " ".repeat(72 - 6)));
	}
	const script = lines.find((line) => line.includes("1  text(a);"))!;
	expect(lines[nested]!.indexOf("✓")).toBe(script.indexOf("text(a);"));
	expect(screen()).not.toContain("END-");
	clickLine(doc, "more lines,");
	expect(screen()).toContain("END-text(a);");
	expect(screen()).not.toContain("END-text(b);");
	clickLine(doc, "END-text(a);");
	expect(screen().match(/more lines,/g)).toHaveLength(2);
	clickLine(doc, "text(a); ▾");
	clickLine(doc, "text(a); ▸");
	expect(screen()).not.toContain("END-");
});

test("thinking travels with the following call, not the history count or its disclosure", () => {
	initTheme("dark", false);
	const doc = new Container();
	const chat = new Container();
	doc.children = [new Container(), new Container(), chat];
	const tui = { children: [doc], requestRender() {} } as unknown as TUI;
	installToolGroups(tui, createHarness().ctx.ui.theme);
	const out = () => doc.render(72).map(plain).join("\n");
	const addCall = (id: number, name = "codemode") => {
		const args = { code: `step-${id}`, path: "file" };
		const tool = new ToolExecutionComponent(name, String(id), args, {}, undefined, tui, "/");
		tool.updateResult({ content: [{ type: "text", text: `result-${id}` }], isError: false });
		chat.addChild(tool);
	};
	const addNote = (id: number, prose = "") => {
		const content: AssistantMessage["content"] = [{ type: "thinking", thinking: `Note for step ${id}.` }];
		if (prose) content.push({ type: "text", text: prose });
		const msg = new AssistantMessageComponent({ role: "assistant", content } as AssistantMessage, true);
		if (id === 2) msg.setOutputPad(2);
		chat.addChild(msg);
		return msg;
	};
	addCall(1);
	for (let i = 2; i <= 11; i++) {
		if (i !== 4) addNote(i);
		addCall(i);
	}
	expect(out()).toContain("codemode ×11 · Show all");
	expect(out()).not.toContain("step-1 ▸");
	expect(out().match(/│ {2} Thought *$/gm)).toHaveLength(9);
	expect(out().match(/[├└]─ step-\d+ ▸/g)).toHaveLength(10);
	expect(out()).toMatch(/│ {2} Thought *\n *└─ step-11 ▸/);
	clickLine(doc, "Thought");
	expect(out().match(/│ {2} Thought *$/gm)).toHaveLength(8);
	const expanded = out()
		.split("\n")
		.map((line) => line.trimEnd());
	const note = expanded.findIndex((line) => line.includes("Note for step 2."));
	expect(expanded.slice(note - 1, note + 3)).toEqual(["   │", "   │    Note for step 2.", "   │", "   ├─ step-2 ▸"]);
	clickLine(doc, "step-2 ▸");
	expect(out()).toContain("result-2");
	clickLine(doc, "Note for step 2.");
	expect(out().match(/│ {2} Thought *$/gm)).toHaveLength(9);
	expect(out()).not.toContain("Note for step 2.");
	expect(out()).toContain("result-2");
	clickLine(doc, "Show all");
	expect(out()).toContain("├─ step-1 ▸");
	addNote(12);
	addCall(12);
	clickLine(doc, "Show less");
	expect(out()).not.toContain("step-2");
	expect(out().match(/│ {2} Thought *$/gm)).toHaveLength(9);
	clickLine(doc, "Thought");
	expect(out()).toContain("Note for step 3.");
	expect(out()).not.toContain("Note for step 2.");
	const mixed = addNote(13, "Different plan.");
	addCall(13);
	expect(out()).not.toContain("codemode ×13");
	expect(out()).toContain("Different plan.");
	const trailing = addNote(14);
	expect(out()).toContain(" Thought");
	addCall(14, "read");
	trailing.setHideThinkingBlock(false);
	mixed.setHideThinkingBlock(false);
	expect(out()).toMatch(/step-13 ▸[\s\S]*Note for step 14\.[\s\S]*Explored read file/);
	expect(out()).toContain("Note for step 13.");
	chat.addChild(new Text("Provider warning: prefix_mismatch", 1, 0));
	addCall(15, "read");
	expect(out()).not.toContain("read ×2");
	expect(out()).toMatch(/read file ▸[\s\S]*Provider warning: prefix_mismatch[\s\S]*read file ▸/);
});

test("fenced replies show a compact unshaded gutter without changing inline code or the stored message", () => {
	initTheme("dark", false);
	const h = createHarness();
	const doc = new Container();
	const chat = new Container();
	doc.children = [new Container(), new Container(), chat];
	const tui = { children: [doc], requestRender() {} } as unknown as TUI;
	const text = [
		"Before `inline`",
		"",
		"```sh",
		"cd /demo &&",
		"  npm run check",
		"",
		"echo " + "界".repeat(24),
		"```",
		"",
		"After",
	].join("\n");
	const message = { role: "assistant", content: [{ type: "text", text }] } as AssistantMessage;
	chat.addChild(new AssistantMessageComponent(message));
	const native = doc.render(34).map(plain);
	const view = installToolGroups(tui, h.ctx.ui.theme)!;
	const rows = doc.render(34);
	const lines = rows.map(plain);
	expect(lines.join("\n")).not.toContain("```");
	expect(lines.find((line) => line.includes("Before"))).toBe(native.find((line) => line.includes("Before")));
	expect(lines.join("\n")).not.toContain("●");
	expect(
		lines.find((line) => line.includes("npm"))!.indexOf("npm") -
			lines.find((line) => line.includes("/demo"))!.indexOf("cd"),
	).toBe(2);
	expect(lines.join("")).toContain("cd /demo &&");
	expect(lines.every((line) => visibleWidth(line) <= 34)).toBe(true);
	const start = lines.findIndex((line) => line.trim() === "sh");
	expect(start).toBeGreaterThan(0);
	expect(lines[start + 1]!.trim()).toBe("▏ cd /demo &&");
	expect(lines[start + 2]!.trim()).toBe("▏   npm run check");
	expect(lines[start + 3]!.trim()).toBe("▏");
	expect(rows.every((line) => !line.includes("\x1b[48;"))).toBe(true);
	const wide = doc.render(130).map(plain);
	expect(wide.filter((line) => line.includes("▏"))).toHaveLength(4);
	expect(lines.filter((line) => line.includes("▏")).length).toBeGreaterThan(4);
	expect(message.content).toEqual([{ type: "text", text }]);
	view.dispose();
	expect(doc.render(34).map(plain)).toEqual(native);
});

test("standalone thinking shows a bulb while live, becomes Thought, and leaves reply text unmarked", () => {
	initTheme("dark", false);
	const doc = new Container();
	const chat = new Container();
	doc.children = [new Container(), new Container(), chat];
	const tui = { children: [doc], requestRender() {} } as unknown as TUI;
	const theme = createHarness().ctx.ui.theme;
	const groups = installToolGroups(tui, theme)!;
	const message = new AssistantMessageComponent(undefined, true);
	const note = { role: "assistant", content: [{ type: "thinking", thinking: "Sample note." }] } as AssistantMessage;
	chat.addChild(message);
	message.updateContent(note, true);
	const out = () => doc.render(72).map(plain).join("\n");
	expect(out()).toContain(" Thinking…");
	expect(doc.render(72).join("\n")).toContain(theme.fg("warning", " "));
	clickLine(doc, "Thinking…");
	expect(out()).toMatch(/^ {3}Sample note\./m);
	expect(out()).not.toContain(" Sample note.");
	clickLine(doc, "Sample note.");
	message.updateContent({ ...note, content: [...note.content, { type: "text", text: "Final reply." }] }, false);
	expect(out()).not.toContain("Thinking…");
	expect(doc.render(72).join("\n")).toContain(theme.fg("dim", " "));
	expect(out()).toContain(" Thought");
	expect(out()).toContain("Final reply.");
	expect(out()).not.toContain("• Final reply.");
	clickLine(doc, "Thought");
	expect(out()).toMatch(/^ {3}Sample note\./m);
	expect(out()).not.toContain(" Sample note.");
	expect(out()).not.toContain(" Thought");
	groups.dispose();
	expect(out()).not.toContain(" Sample note.");
});

test("a read previews five wrapped lines; full contents, offsets and disclosure stay local to the file", () => {
	initTheme("dark", false);
	const doc = new Container();
	const chat = new Container();
	doc.children = [new Container(), new Container(), chat];
	const tui = { children: [doc], requestRender() {} } as unknown as TUI;
	installToolGroups(tui, createHarness().ctx.ui.theme);
	const add = (path: string, text: string) => {
		const args = { path, offset: 41 };
		const tool = new ToolExecutionComponent("read", path, args, {}, createReadToolDefinition("/"), tui, "/");
		tool.updateResult({ content: [{ type: "text", text }], isError: false });
		chat.addChild(tool);
	};
	add("long.txt", `${"abcdef".repeat(100)}\nLAST`);
	add("short.txt", "short");
	const out = () => doc.render(72).map(plain).join("\n");
	clickLine(doc, "short.txt:41 ▸");
	clickLine(doc, "long.txt:41 ▸");
	expect(out().match(/abcdef/g)!.length).toBeLessThan(100);
	expect(doc.render(72).filter((line) => line.includes("abcdef"))).toHaveLength(5);
	expect(out()).toContain("41  abcdef");
	expect(out()).not.toContain("LAST");
	clickLine(doc, "more lines");
	expect(out()).toContain("42  LAST");
	expect(out()).toContain("short.txt:41 ▾");
	clickLine(doc, "LAST");
	expect(out()).not.toContain("LAST");
	clickLine(doc, "long.txt:41 ▾");
	clickLine(doc, "long.txt:41 ▸");
	expect(out()).toContain("more lines");
	expect(out()).not.toContain("LAST");
});

test("100 calls: reveal older calls above the latest ten without changing individual disclosure", () => {
	initTheme("dark", false);
	const doc = new Container();
	const chat = new Container();
	doc.children = [new Container(), new Container(), chat];
	const tui = { children: [doc], requestRender() {} } as unknown as TUI;
	const groups = installToolGroups(tui, createHarness().ctx.ui.theme)!;
	const out = () => doc.render(72).map(plain).join("\n");
	const visible = () => Array.from(out().matchAll(/[├└]─ step-(\d+)/g), (m) => Number(m[1]));
	const append = (i: number) => {
		const call = new ToolExecutionComponent("read", String(i), { path: `step-${i}` }, {}, undefined, tui, "/");
		call.updateResult({ content: [{ type: "text", text: `result-${i}` }], isError: i === 1 });
		chat.addChild(call);
	};
	for (let i = 1; i <= 10; i++) append(i);
	expect(out()).not.toContain("Show all");
	append(11);
	expect(visible()).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
	for (let i = 12; i <= 100; i++) append(i);
	expect(out()).toContain("×100 · 1 failed · Show all");
	const latest = visible();
	expect(latest).toEqual([91, 92, 93, 94, 95, 96, 97, 98, 99, 100]);
	clickLine(doc, "step-95 ▸");
	clickLine(doc, "Show all");
	expect(visible()).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
	expect(out()).toContain("result-95");
	clickLine(doc, "Show less");
	expect(visible()).toEqual(latest);
	expect(out()).toContain("step-95 ▾");
	append(101);
	expect(visible()).toEqual([...latest.slice(1), 101]);
	expect(doc.render(18).map(plain).join("\n")).toContain("Show all");
	groups.dispose();
});

test("answered questions collapse to their chosen answers instead of the raw JSON", () => {
	initTheme("dark", false);
	const h = createHarness();
	const doc = new Container();
	const chat = new Container();
	doc.children = [new Container(), new Container(), chat];
	const tui = { children: [doc], requestRender() {} } as unknown as TUI;
	const groups = installToolGroups(tui, h.ctx.ui.theme)!;
	const questions = [
		{
			question: "Which auth?",
			header: "Auth",
			options: [
				{ label: "JWT", description: "" },
				{ label: "Session", description: "" },
			],
		},
		{
			question: "Which DB?",
			header: "Storage",
			options: [
				{ label: "Postgres", description: "" },
				{ label: "SQLite", description: "" },
			],
		},
	];
	const add = (id: string, details: Record<string, unknown>, asked = questions) => {
		const tool = new ToolExecutionComponent("ask_user_question", id, { questions: asked }, {}, undefined, tui, "/");
		tool.updateResult({
			content: [{ type: "text", text: "User has answered your questions: ..." }],
			details,
			isError: false,
		});
		chat.addChild(tool);
	};
	const out = () => doc.render(120).map(plain).join("\n");
	try {
		add("u", {
			answers: [
				{ questionIndex: 0, question: questions[0]!.question, kind: "option", answer: "JWT" },
				{
					questionIndex: 1,
					question: questions[1]!.question,
					kind: "multi",
					answer: null,
					selected: ["Postgres", "SQLite"],
				},
			],
			cancelled: false,
		});
		add(
			"m",
			{
				answers: [{ questionIndex: 0, question: questions[0]!.question, kind: "option", answer: "JWT" }],
				cancelled: false,
			},
			[questions[0]!],
		);
		add("c", { answers: [], cancelled: true });
		const rows = out();
		expect(rows).toContain("• Asked ×3");
		expect(rows).toContain("├─ 2 questions ▸");
		expect(rows).toContain("├─ Auth: JWT ▸");
		expect(rows).toContain("└─ Auth · declined ▸");
		expect(rows).not.toContain('"question"');
		clickLine(doc, "2 questions ▸");
		const expanded = out();
		expect(expanded).toContain(questions[0]!.question);
		expect(expanded).toMatch(/→ JWT/);
		expect(expanded).toMatch(/→ Postgres, SQLite/);
		expect(expanded).toContain("Storage");
		expect(expanded).not.toContain('"options"');
	} finally {
		groups.dispose();
	}
});

test("native tool fills disappear from results and image captions, not source and diffs", () => {
	initTheme("dark", false);
	const doc = new Container();
	const chat = new Container();
	doc.children = [new Container(), new Container(), chat];
	const tui = { children: [doc], requestRender() {} } as unknown as TUI;
	let theme!: Theme;
	const add = (name: string, text: string, error = false) => {
		const renderer = {
			renderCall: (_args: unknown, native: Theme) => {
				theme = native;
				return new Text(name, 0, 0);
			},
			renderResult: () => new Text(text, 0, 0),
		};
		const tool = new ToolExecutionComponent(name, name, { path: "demo", code: "let n = 1;" }, {}, renderer, tui, "/");
		tool.updateResult({ content: [{ type: "text", text }], isError: error });
		chat.addChild(tool);
		return tool;
	};
	const tools = [
		add("read", "Read image file [image/png]"),
		add("bash", "command failed", true),
		add("codemode", "let n = 1;\n\nnested output"),
	];
	const diff = ["    ...", " 81 ", "+82 " + "wrapped ".repeat(20), "+83 ", " 84 context", "    ..."].join("\n");
	const result = { isError: false, content: [], details: { diff } };
	const edit = new ToolExecutionComponent(
		"edit",
		"native",
		{ path: "demo" },
		{},
		createEditToolDefinition("/"),
		tui,
		"/",
	);
	edit.updateResult(result);
	const write = new ToolExecutionComponent(
		"write",
		"write",
		{ path: "demo.ts", content: "const first = 1;\n\n// " + "wrap ".repeat(30) + "tail" },
		{},
		createWriteToolDefinition("/"),
		tui,
		"/",
	);
	write.updateResult({ content: [], isError: false });
	for (const tool of [edit, write]) {
		chat.addChild(tool);
		tools.push(tool);
	}
	tools[0]!.updateResult({ content: [{ type: "image", mimeType: "image/png" }], isError: false });
	installToolGroups(tui, theme);
	doc.render(72);
	const headings = doc.render(72).map(plain).join("\n");
	expect(headings).toContain("• Edit demo +2 -0 ▸");
	expect(headings).toContain("• Write demo.ts ▸");
	for (const tool of tools) tool.setExpanded(true);
	const lines = doc.render(72);
	const row = (needle: string) => lines.find((line) => plain(line).includes(needle))!;
	for (const needle of ["Read image file", "command failed", "nested output"]) {
		expect(row(needle)).toBeDefined();
		for (const role of ["toolPendingBg", "toolSuccessBg", "toolErrorBg"] as const) {
			expect(row(needle)).not.toContain(theme.getBgAnsi(role));
		}
	}
	const start = lines.findIndex((line) => plain(line).trim() === "...");
	const last = lines.map((line) => plain(line).trim()).lastIndexOf("...");
	expect(start).toBeGreaterThan(0);
	expect(last - start).toBeGreaterThan(6);
	for (const line of lines.slice(start - 1, last + 2)) expect(line).toContain(theme.getBgAnsi("toolSuccessBg"));
	expect(row("1  let n")).toContain(theme.getBgAnsi("toolSuccessBg"));
	const writeStart = lines.indexOf(row("const first"));
	const writeEnd = lines.indexOf(row("tail"));
	expect(writeEnd - writeStart).toBeGreaterThan(2);
	for (const line of lines.slice(writeStart - 1, writeEnd + 2)) {
		expect(line).toContain(theme.getBgAnsi("toolSuccessBg"));
	}
});

test("diff counts only signs at the start of LF-delimited diff records", () => {
	expect(countDiff("-1 before\r-literal\n+1 after\u2028+literal\u2029-literal")).toEqual({ added: 1, removed: 1 });
});

test("write counts compare against the prior file and stay after each grouped path", async () => {
	initTheme("dark", false);
	const h = createHarness();
	spyOn(h.api, "getAllTools").mockReturnValue([{ name: "write", sourceInfo: { path: "builtin:write" } }] as any);
	const dir = mkdtempSync(join(tmpdir(), "senja-counts-"));
	const path = join(dir, "notes.md");
	const doc = new Container();
	const chat = new Container();
	doc.children = [new Container(), new Container(), chat];
	const tui = { children: [doc], requestRender() {} } as unknown as TUI;
	const groups = installToolGroups(tui, h.ctx.ui.theme)!;
	const run = async (id: string, content: string, isError = false) => {
		const input = { path, content };
		const event = { toolCallId: id, toolName: "write", input };
		await h.emit("tool_call", event);
		if (!isError) writeFileSync(path, content);
		const result = await h.emit("tool_result", { ...event, isError });
		const tool = new ToolExecutionComponent("write", id, { ...input, path: "docs/notes.md" }, {}, undefined, tui, dir);
		tool.updateResult({ content: [], isError, ...JSON.parse(JSON.stringify(result ?? {})) });
		chat.addChild(tool);
	};
	try {
		await run("new", "old\nkeep\n");
		expect(doc.render(72).map(plain).join("\n")).toContain("Write docs/notes.md +2 -0 ▸");
		await run("replace", "new\n\nkeep\n");
		await run("same", "new\n\nkeep\n");
		await run("failed", "", true);
		const rows = doc.render(72).map(plain).join("\n");
		expect(rows).toContain("├─ docs/notes.md +2 -1 ▸");
		expect(rows).toContain("├─ docs/notes.md +0 -0 ▸");
		expect(rows).toContain("└─ docs/notes.md ▸");
		expect(h.roles).toContainEqual(["toolDiffAdded", "+2"]);
		expect(h.roles).toContainEqual(["toolDiffRemoved", "-1"]);
		expect(doc.render(42).map(plain).join("\n")).toContain("… +2 -1 ▸");
	} finally {
		groups.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("image reads keep native graphics rows or the text fallback, independent of line numbering", () => {
	initTheme("dark", false);
	const saved = getCapabilities();
	const data =
		"iVBORw0KGgoAAAANSUhEUgAAACAAAABgBAAAAACcucJFAAAAKklEQVQ4y2OYCQHT0iBgJsPIEoAyMqESaSNMYLBEw2jsj8b+aOwPw9gHAMPx/j9e1Op+AAAAAElFTkSuQmCC";
	try {
		for (const images of [null, "kitty", "iterm2"] as const) {
			setCapabilities({ ...saved, images });
			const doc = new Container();
			const chat = new Container();
			doc.children = [new Container(), new Container(), chat];
			const tui = { children: [doc], requestRender() {} } as unknown as TUI;
			installToolGroups(tui, createHarness().ctx.ui.theme);
			const renderer = { renderCall: () => new Text("read checker.png", 0, 0) };
			const tool = new ToolExecutionComponent("read", "image", { path: "checker.png" }, {}, renderer, tui, "/");
			chat.addChild(tool);
			tool.updateResult({ content: [{ type: "image", mimeType: "image/png", data }], isError: false });
			expect(doc.render(72).map(plain).join("\n")).toContain("checker.png ▸");
			clickLine(doc, "checker.png ▸");
			const projected = doc.render(72);
			expect(projected.map(plain).join("\n")).not.toMatch(/\d +\[Image/);
			if (images) {
				const native = tool.render(67);
				const protocol = images === "kitty" ? "\x1b_G" : "\x1b]1337;File=";
				const at = native.findIndex((line) => line.includes(protocol));
				expect(at).toBeGreaterThan(-1);
				const drawn = projected.findIndex((line) => line.includes(protocol));
				expect(drawn).toBeGreaterThan(-1);
				expect(projected[drawn]).toContain(native[at]!);
				if (images === "kitty") expect(projected.length - drawn).toBe(native.length - at);
				else expect(drawn).toBeGreaterThan(3);
			} else {
				expect(projected.map(plain).join("\n")).toContain("image/png");
			}
			clickLine(doc, "checker.png ▾");
			expect(doc.render(72).filter((line) => /checker\.png|image\/png/.test(plain(line)))).toHaveLength(1);
		}
	} finally {
		setCapabilities(saved);
	}
});
