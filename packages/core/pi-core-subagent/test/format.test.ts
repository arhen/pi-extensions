import { describe, expect, test } from "bun:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { compactLines, interruptNotice, makeSummary, SubagentsWidget, taskLine } from "../src/format.ts";
import type { RunSnapshot, TaskSnapshot, UsageStats } from "../src/types.ts";

const plain = { fg: (_c: string, s: string) => s } as unknown as Theme;

const usage: UsageStats = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 };

function task(over: Partial<TaskSnapshot>): TaskSnapshot {
	return {
		id: "task_1",
		runId: "run_x",
		agent: "a",
		task: "do it",
		cwd: "/tmp",
		status: "completed",
		toolCalls: 0,
		finalText: "done",
		usage,
		...over,
	};
}

function run(tasks: TaskSnapshot[]): RunSnapshot {
	return {
		id: "run_x",
		mode: "parallel",
		status: "completed",
		notifyPerTask: true,
		createdAt: Date.now(),
		concurrency: 3,
		tasks,
		aggregateUsage: usage,
	};
}

describe("interruptNotice (issue #12)", () => {
	test("a still-live run is named, with both levers", () => {
		const out = interruptNotice(run([task({ id: "task_1", status: "running" }), task({ id: "task_2" })]));
		expect(out).toContain("WAIT INTERRUPTED");
		expect(out).toContain("run_x did NOT stop");
		expect(out).toContain("1 task(s) still running");
		expect(out).toContain('subagent_cancel({ runId: "run_x" })');
		expect(out).toContain("/subagents peek");
	});

	test("a run that really stopped gets no warning", () => {
		expect(interruptNotice(run([task({ id: "task_1" })]))).toBe("");
	});
});

describe("makeSummary merge safety", () => {
	test("sibling branches touching the same file raise a conflict warning", () => {
		const out = makeSummary(
			run([
				task({ id: "task_1", branch: "subagents/run_x/task_1", changedFiles: ["src/auth.ts", "src/a.ts"] }),
				task({ id: "task_2", branch: "subagents/run_x/task_2", changedFiles: ["src/auth.ts"] }),
			]),
		);
		expect(out).toContain("CONFLICT RISK");
		expect(out).toContain("src/auth.ts");

		expect(out).not.toContain("task_2:src/a.ts");
	});

	test("siblings touching different files raise nothing", () => {
		const out = makeSummary(
			run([
				task({ id: "task_1", branch: "subagents/run_x/task_1", changedFiles: ["src/a.ts"] }),
				task({ id: "task_2", branch: "subagents/run_x/task_2", changedFiles: ["src/b.ts"] }),
			]),
		);
		expect(out).not.toContain("CONFLICT RISK");
	});

	test("a stacked branch reports that it contains its upstream, and is not a conflict", () => {
		const out = makeSummary(
			run([
				task({ id: "task_a", branch: "subagents/run_x/task_a", changedFiles: ["src/auth.ts"] }),
				task({
					id: "task_b",
					branch: "subagents/run_x/task_b",
					stackedOn: "subagents/run_x/task_a",
					changedFiles: ["src/auth.ts"],
				}),
			]),
		);

		expect(out).toContain("Stacked on subagents/run_x/task_a");
		expect(out).toContain("merging this one brings both");

		expect(out).not.toContain("CONFLICT RISK");
	});

	test("in-place isolation is always surfaced with its reason", () => {
		const out = makeSummary(run([task({ isolation: "in-place", isolationReason: "not a git repository" })]));
		expect(out).toContain("Applied IN PLACE (no branch)");
		expect(out).toContain("not a git repository");
	});
});

describe("taskLine model tag", () => {
	test("provider/model/effort ride after the agent name", () => {
		expect(
			taskLine(
				task({ agent: "vendor-factchecker", provider: "openai-codex", model: "gpt-5.6-sol", thinking: "xhigh" }),
			),
		).toStartWith("✓ vendor-factchecker [openai-codex/gpt-5.6-sol/xhigh] ·");
		expect(taskLine(task({ agent: "bare" }))).toStartWith("✓ bare ·");
	});
});

describe("compactLines notes", () => {
	test("a model swap stays visible in subagent_status", () => {
		const out = compactLines(
			run([
				task({
					id: "task_1",
					model: "cc/claude-opus-5-5",
					modelNote:
						"9router/cc/claude-sonnet-5-5 failed preflight (400); using session model 9router/cc/claude-opus-5-5",
				}),
			]),
		).join("\n");
		expect(out).toContain("↳ Model: 9router/cc/claude-sonnet-5-5 failed preflight");
	});

	test("no note line is added when nothing was swapped", () => {
		expect(compactLines(run([task({ id: "task_1" })]))).toHaveLength(1);
	});
});

describe("SubagentsWidget", () => {
	test("live tasks survive the 4-row budget, finished ones go behind +n more", () => {
		const finished = Array.from({ length: 12 }, (_, i) =>
			task({ id: `done_${i}`, agent: `done-${i}`, status: "completed" }),
		);
		const live = [
			task({ id: "live_1", agent: "running-1", status: "running" }),
			task({ id: "live_2", agent: "running-2", status: "running" }),
		];

		const out = new SubagentsWidget(() => [run([...finished, ...live])], plain).render(200).join("\n");

		expect(out).toContain("Subagents (12/14)");
		expect(out).toContain("running-1");
		expect(out).toContain("running-2");
		expect(out).toContain("+10 more");
		expect(out).not.toContain("done-2");
		// header + 4 rows + the "+n more" footer
		expect(out.split("\n")).toHaveLength(6);
	});

	test("collapsed renders one line; click toggles only when clickable", () => {
		let collapsed = true;
		const runs = () => [
			run([
				task({
					id: "a",
					agent: "done-a",
					status: "completed",
					usage: { ...usage, input: 6000, output: 200, cost: 0.002 },
				}),
				task({
					id: "b",
					agent: "worker",
					status: "running",
					usage: { ...usage, input: 6600, output: 61, cost: 0.001 },
				}),
				task({ id: "c", agent: "w2", status: "starting" }),
				task({ id: "d", agent: "q", status: "queued" }),
				task({ id: "e", agent: "ask", status: "awaiting_parent" }),
				task({ id: "f", agent: "x", status: "aborted" }),
			]),
		];
		const click = { type: "click", button: "left", y: 0 } as Parameters<SubagentsWidget["handleMouse"]>[0];

		const regular = new SubagentsWidget(runs, plain, { collapsed: () => collapsed });
		const line = regular.render(200);
		expect(line).toHaveLength(1);
		expect(line[0]).toContain("▸");
		expect(line[0]).toContain(
			"Subagents (2/6) · 2 working · 1 waiting · 1 idle · 1 done · 1 cancelled · in ↑12.6k | out ↓261 | cost $0.003",
		);
		expect(line[0]).not.toContain("failed");
		expect(line[0]).toContain("alt+s");
		expect(line[0]).not.toContain("click");
		expect(regular.handleMouse(click)).toBeUndefined();
		for (const w of [1, 5, 20]) expect(visibleWidth(regular.render(w)[0] ?? "")).toBeLessThanOrEqual(w);

		const full = new SubagentsWidget(runs, plain, {
			collapsed: () => collapsed,
			toggle: () => (collapsed = !collapsed),
		});
		expect(full.render(200)[0]).toContain("click or alt+s");
		expect(full.handleMouse({ ...click, button: "right" })).toBeUndefined();
		expect(full.handleMouse(click)).toEqual({ handled: true });
		expect(full.render(200).length).toBeGreaterThan(1);
		expect(full.render(200)[0]).toContain("▾");
	});
});
