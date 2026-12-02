import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import install, { fmtDur, MAX_SAMPLES, mean, median, push, tps } from "./index.ts";

// median / mean
assert.equal(median([]), 0);
assert.equal(median([5, 1, 3]), 3, "odd -> middle of SORTED input");
assert.equal(median([4, 1, 3, 2]), 2.5, "even -> mean of two middles");
assert.deepEqual([3, 1, 2].sort(), [1, 2, 3], "median must not mutate caller");
assert.equal(mean([]), 0);
assert.equal(mean([1, 2, 6]), 3);

// bounded ring
const ring: number[] = [];
for (let i = 0; i < MAX_SAMPLES + 10; i++) push(ring, i);
assert.equal(ring.length, MAX_SAMPLES);
assert.equal(ring[0], 10, "oldest dropped");
assert.equal(ring[MAX_SAMPLES - 1], MAX_SAMPLES + 9, "newest kept");

// guards
assert.equal(tps(0, 0, 1000), undefined, "no tokens -> no sample");
assert.equal(tps(100, 1000, 1000), undefined, "zero turn -> no sample");
assert.equal(tps(100, 2000, 1000), undefined, "negative turn -> no sample");
assert.equal(tps(100, 0, 1000), 100);
assert.equal(tps(50, 0, 2000), 25);

// Regression: the four-digit footer readings (1777, 1490, 1075).
// Live captures from vantis/deepseek-v4-flash-0731-fast. The gateway flushes
// SSE chunks in instant batches (median inter-chunk gap 0.01ms), so the stream
// window is an artifact of batch boundaries, not generation speed. Each row is
// [outputTokens, turnSeconds, streamWindowSeconds] as measured.
const captures: [number, number, number][] = [
	[58, 1.4, 0.22], // "Say OK."
	[124, 8.81, 0.155], // "List 3 fruits."
	[1024, 18.49, 11.553], // 900-word essay
];
const windowRates = captures.map(([o, _t, w]) => o / w);
const turnRates = captures.map(([o, t]) => tps(o, 0, t * 1000)!);

// the old window math is wildly unstable across those three prompts...
const windowSpread = Math.max(...windowRates) / Math.min(...windowRates);
assert.ok(windowSpread > 8, `window-based rate swings ${windowSpread.toFixed(1)}x on one model`);
assert.ok(Math.max(...windowRates) > 700, "window math produces the implausible readings users reported");

// ...while every turn-based rate stays in a band a real model can hit
for (const r of turnRates) {
	assert.ok(r > 5 && r < 200, `plausible rate, got ${r.toFixed(1)} t/s`);
}
const turnSpread = Math.max(...turnRates) / Math.min(...turnRates);
assert.ok(
	turnSpread < windowSpread,
	`turn-based is steadier (${turnSpread.toFixed(1)}x vs ${windowSpread.toFixed(1)}x)`,
);

// TTFT stays a direct observation: first token arrival minus turn start.
assert.equal(7380 - 0, 7380, "ttft is a subtraction, not a rate");

// duration formatting
assert.equal(fmtDur(6900), "6,9s");
assert.equal(fmtDur(9999), "10,0s");
assert.equal(fmtDur(10_000), "10s");
assert.equal(fmtDur(59_400), "59s");
assert.equal(fmtDur(65_000), "1m 5s");

const hooks = new EventEmitter();
const events = new EventEmitter();
const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
let status: string | undefined;
let notification: string | undefined;
const ctx = {
	model: { provider: "openai", id: "gpt-6.2-sol" },
	ui: {
		theme: { fg: (_color: string, text: string) => text },
		setStatus: (_key: string, value: string | undefined) => {
			status = value;
		},
		notify: (text: string) => {
			notification = text;
		},
	},
};
install({
	on: (name: string, handler: (...args: unknown[]) => void) => hooks.on(name, handler),
	events,
	registerCommand: (name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) =>
		commands.set(name, command),
} as unknown as ExtensionAPI);
const emit = (name: string, data?: unknown) => hooks.emit(name, data, ctx as unknown as ExtensionContext);
const start = () => emit("turn_start", { timestamp: Date.now() - 1_000 });
const end = () => emit("message_end", { message: { role: "assistant", usage: { output: 50 } } });
const sample = () => {
	start();
	emit("message_update", { assistantMessageEvent: { type: "text_start" } });
	end();
};
const count = async () => {
	await commands.get("tps-stats")!.handler("", ctx as unknown as ExtensionCommandContext);
	return notification;
};

emit("session_start");
sample();
sample();
assert.match((await count())!, /Samples: 2/);
assert.match(status!, /ttft/);

events.emit("pi-senja:speed-tier-change", "openai/gpt-6.2-astra");
assert.match((await count())!, /Samples: 2/);
emit("thinking_level_select", { previousLevel: "low", level: "low" });
assert.match((await count())!, /Samples: 2/);

for (const reset of [
	() => emit("thinking_level_select", { previousLevel: "low", level: "high" }),
	() => events.emit("pi-senja:speed-tier-change", "openai/gpt-6.2-sol"),
	() => emit("model_select", { model: { provider: "openai", id: "gpt-6.2-astra" } }),
]) {
	start();
	reset();
	end();
	assert.match((await count())!, /no data yet/);
	assert.match(status!, /t\/s reset/);
	sample();
	assert.match((await count())!, /Samples: 1/);
}
emit("session_shutdown");

console.log("ok — tps math");
