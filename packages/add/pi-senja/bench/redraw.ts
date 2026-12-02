import { initTheme, type Theme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { Container, Text, type TUI } from "@earendil-works/pi-tui";
import { installToolGroups } from "../src/tool-groups.ts";

initTheme("dark", false);
for (const [count, mixed, open] of [
	[100, false, false],
	[1000, true, false],
	[1000, true, true],
] as const) {
	const doc = new Container();
	const chat = new Container();
	doc.children = [new Container(), new Container(), chat];
	const tui = { children: [doc], requestRender() {} } as unknown as TUI;
	let theme!: Theme;
	let last!: ToolExecutionComponent;
	for (let i = 0; i < count; i++) {
		const name = mixed && i % 2 === 0 ? "write" : "codemode";
		const code = `text("call ${i}");`;
		last = new ToolExecutionComponent(
			name,
			String(i),
			{ path: "file.ts", content: code, code },
			{},
			{
				renderCall: (_, native) => {
					theme = native;
					return new Text(`${name}\n${code}`, 0, 0);
				},
			},
			tui,
			"/",
		);
		last.updateResult({ content: [{ type: "text", text: "output\n".repeat(100) }], isError: false });
		chat.addChild(last);
	}
	installToolGroups(tui, theme);
	doc.render(100);
	if (open) last.setExpanded(true);
	for (let i = 0; i < 20; i++) doc.render(100);
	const times = Array.from({ length: 100 }, () => {
		const start = performance.now();
		doc.render(100);
		return performance.now() - start;
	}).sort((a, b) => a - b);
	console.log(
		`${count} ${mixed ? "mixed" : "grouped"}, ${open ? "one open" : "folded"}: median ${times[50]!.toFixed(3)} ms, p95 ${times[95]!.toFixed(3)} ms`,
	);
}
