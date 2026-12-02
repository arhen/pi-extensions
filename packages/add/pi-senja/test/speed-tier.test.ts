import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { createHarness, plain } from "./harness.ts";

const agentDir = process.env.PI_CODING_AGENT_DIR;
let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "senja-speed-"));
	process.env.PI_CODING_AGENT_DIR = dir;
});

afterEach(() => {
	mock.restore();
	if (agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = agentDir;
	rmSync(dir, { recursive: true, force: true });
});

function openaiHarness() {
	const h = createHarness();
	h.ctx.model = {
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		id: "gpt-6.2-sol",
		reasoning: true,
		contextWindow: 272_000,
	} as unknown as typeof h.ctx.model;
	return h;
}

async function setTier(h: ReturnType<typeof createHarness>, command: string, arg: string) {
	await h.commands.get(command)!.handler(arg, h.ctx as ExtensionCommandContext);
}

function footerLine1(h: ReturnType<typeof createHarness>): string {
	return plain(h.footer!.render(400)[0]!);
}

describe("speed tier", () => {
	test("off by default: state file absent, payloads untouched, no footer chip", async () => {
		const h = openaiHarness();
		await h.emit("session_start", { reason: "startup" });
		const payload = { model: "gpt-6.2-sol", input: [] };
		const result = await h.emitProviderRequest(payload);
		expect(result).toBe(payload);
		expect(existsSync(join(dir, "fast-mode"))).toBe(false);
		expect(footerLine1(h)).not.toContain("fast");
	});

	test("/fast on injects service_tier priority, persists, and shows a footer chip", async () => {
		const h = openaiHarness();
		await h.emit("session_start", { reason: "startup" });
		await setTier(h, "fast", "on");
		const result = (await h.emitProviderRequest({ model: "gpt-6.2-sol", input: [] })) as Record<string, unknown>;
		expect(result.service_tier).toBe("priority");
		expect(footerLine1(h)).toEndWith("▪ fast");
	});

	test("/ultrafast on replaces fast; /fast off leaves ultrafast active", async () => {
		const h = openaiHarness();
		await h.emit("session_start", { reason: "startup" });
		await setTier(h, "fast", "on");
		await setTier(h, "ultrafast", "on");
		const result = (await h.emitProviderRequest({ model: "gpt-6.2-sol" })) as Record<string, unknown>;
		expect(result.service_tier).toBe("ultrafast");
		expect(footerLine1(h)).toEndWith("▪ ultrafast");
		await setTier(h, "fast", "off");
		expect(footerLine1(h)).toContain("▪ ultrafast");
	});

	test("/ultrafast off clears the tier and stops injecting", async () => {
		const h = openaiHarness();
		await h.emit("session_start", { reason: "startup" });
		await setTier(h, "ultrafast", "on");
		await setTier(h, "ultrafast", "off");
		const payload = { model: "gpt-6.2-sol" };
		expect(await h.emitProviderRequest(payload)).toBe(payload);
		expect(footerLine1(h)).not.toContain("fast");
	});

	test("only a change to the selected speed tier emits a reset event for the model", async () => {
		const h = openaiHarness();
		const events: unknown[] = [];
		h.events.on("pi-senja:speed-tier-change", (key) => events.push(key));
		await h.emit("session_start");
		await setTier(h, "fast", "on");
		await setTier(h, "fast", "on");
		await setTier(h, "ultrafast", "on");
		await setTier(h, "fast", "off");
		await setTier(h, "ultrafast", "off");
		await setTier(h, "ultrafast", "off");
		expect(events).toEqual(Array(3).fill("openai/gpt-6.2-sol"));
	});

	test("injection is gated: other providers, model mismatch, and explicit service_tier are untouched", async () => {
		const h = openaiHarness();
		await h.emit("session_start", { reason: "startup" });
		await setTier(h, "fast", "on");

		const otherProvider = createHarness();
		await otherProvider.emit("session_start", { reason: "startup" });
		await otherProvider.commands.get("fast")!.handler("on", otherProvider.ctx as ExtensionCommandContext);
		const anthropicPayload = { model: "claude-test" };
		expect(await otherProvider.emitProviderRequest(anthropicPayload)).toBe(anthropicPayload);

		const mismatch = { model: "gpt-5.6-luna", input: [] };
		expect(await h.emitProviderRequest(mismatch)).toBe(mismatch);

		const preset = { model: "gpt-6.2-sol", service_tier: "flex" };
		expect(await h.emitProviderRequest(preset)).toBe(preset);
	});

	test("switching models restores each badge and request tier without inheriting the old global setting", async () => {
		writeFileSync(join(dir, "fast-mode.json"), JSON.stringify({ tier: "fast" }));
		const h = openaiHarness();
		await h.emit("session_start", { reason: "startup" });
		async function select(provider: string, id: string, tier?: "fast" | "ultrafast") {
			h.ctx.model = { ...h.ctx.model!, provider, id };
			await h.emit("model_select", { model: h.ctx.model });
			expect(footerLine1(h)).toEndWith(`${provider} ▪ ${id} ▪ high${tier ? ` ▪ ${tier}` : ""}`);
			const payload = await h.emitProviderRequest({ model: id });
			expect(payload).toEqual(tier ? { model: id, service_tier: tier === "fast" ? "priority" : tier } : { model: id });
			await setTier(h, "fast", "");
			expect(h.ui.notify).toHaveBeenLastCalledWith(tier ?? "Fast and Ultrafast are off", "info");
		}
		await select("openai", "gpt-6.2-sol");
		await setTier(h, "fast", "on");
		await select("openai", "gpt-6.2-astra");
		await setTier(h, "ultrafast", "on");
		await select("openai-codex", "gpt-6.2-sol");
		await select("claude-code", "claude-opus-5");
		await select("openai", "gpt-6.2-sol", "fast");
		await setTier(h, "fast", "off");
		await select("openai", "gpt-6.2-astra", "ultrafast");
		await select("openai", "gpt-6.2-sol");
	});

	test("persisted tier loads into a fresh instance and injects without toggling", async () => {
		const first = openaiHarness();
		await first.emit("session_start", { reason: "startup" });
		await setTier(first, "ultrafast", "on");

		const second = openaiHarness();
		await second.emit("session_start", { reason: "startup" });
		const result = (await second.emitProviderRequest({ model: "gpt-6.2-sol" })) as Record<string, unknown>;
		expect(result.service_tier).toBe("ultrafast");
	});

	test("setting on a known model reports info; the tier is sent", async () => {
		const h = openaiHarness();
		await h.emit("session_start", { reason: "startup" });
		await setTier(h, "fast", "on");
		expect(h.ui.notify).toHaveBeenCalledWith("fast", "info");
		await setTier(h, "ultrafast", "on");
		expect(h.ui.notify).toHaveBeenCalledWith("ultrafast", "info");
	});

	test("setting on a non-OpenAI model warns that the tier only affects OpenAI requests", async () => {
		const h = createHarness();
		await h.emit("session_start", { reason: "startup" });
		await setTier(h, "fast", "on");
		expect(h.ui.notify).toHaveBeenCalledWith("Speed tiers require an OpenAI model", "warning");
		expect(footerLine1(h)).not.toContain("fast");
		expect(existsSync(join(dir, "fast-mode"))).toBe(false);
	});

	test("setting on an OpenAI model outside the known list warns", async () => {
		const h = openaiHarness();
		h.ctx.model = { ...h.ctx.model, id: "gpt-4o" } as typeof h.ctx.model;
		await h.emit("session_start", { reason: "startup" });
		await setTier(h, "fast", "on");
		expect(h.ui.notify).toHaveBeenCalledWith("fast: not supported for openai/gpt-4o", "warning");
		expect(existsSync(join(dir, "fast-mode"))).toBe(false);
		expect(await h.emitProviderRequest({ model: "gpt-4o" })).toEqual({ model: "gpt-4o" });
	});

	test("ultrafast on a fast-only model warns", async () => {
		const h = openaiHarness();
		h.ctx.model = { ...h.ctx.model, id: "gpt-5.6-sol" } as typeof h.ctx.model;
		await h.emit("session_start", { reason: "startup" });
		await setTier(h, "ultrafast", "on");
		expect(h.ui.notify).toHaveBeenCalledWith("ultrafast: not supported for openai/gpt-5.6-sol", "warning");
		expect(existsSync(join(dir, "fast-mode"))).toBe(false);
		expect(await h.emitProviderRequest({ model: "gpt-5.6-sol" })).toEqual({ model: "gpt-5.6-sol" });
	});

	test("public Responses with ChatGPT sign-in uses model support and skips the Codex account catalog", async () => {
		const h = openaiHarness();
		h.ctx.modelRegistry.isUsingOAuth = () => true;
		const lookup = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected catalog lookup"));
		const id = h.ctx.model!.id;
		await h.emit("session_start");
		for (const [tier, wire] of [
			["fast", "priority"],
			["ultrafast", "ultrafast"],
		] as const) {
			await setTier(h, tier, "on");
			expect(await h.emitProviderRequest({ model: id })).toEqual({ model: id, service_tier: wire });
		}
		expect(lookup).not.toHaveBeenCalled();
	});

	function codexHarness() {
		const h = openaiHarness();
		h.ctx.model = { ...h.ctx.model!, provider: "openai-codex", baseUrl: "https://chatgpt.com/backend-api" };
		h.ctx.modelRegistry.isUsingOAuth = () => true;
		h.ctx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: true, apiKey: "test-only" });
		return h;
	}

	test("account lists only Fast: reject Ultrafast without replacing Fast; fail closed on lookup errors", async () => {
		const h = codexHarness();
		const id = h.ctx.model!.id;
		const catalog = { models: [{ slug: id, service_tiers: [{ id: "priority" }] }] };
		const lookup = spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(Response.json(catalog))
			.mockResolvedValueOnce(Response.json(catalog));
		await h.emit("session_start");
		await setTier(h, "fast", "on");
		await setTier(h, "ultrafast", "on");
		expect(h.ui.notify).toHaveBeenLastCalledWith(`ultrafast: not supported for openai-codex/${id}`, "warning");
		expect(footerLine1(h)).toEndWith("▪ fast");
		expect(await h.emitProviderRequest({ model: id })).toEqual({ model: id, service_tier: "priority" });
		expect(lookup).toHaveBeenCalledTimes(2);

		lookup.mockRejectedValue(new Error("offline"));
		await setTier(h, "ultrafast", "on");
		expect(h.ui.notify).toHaveBeenLastCalledWith(
			`Cannot verify ultrafast for openai-codex/${id}; not enabled.`,
			"warning",
		);
		expect(footerLine1(h)).toEndWith("▪ fast");
		await h.emit("session_start");
		expect(footerLine1(h)).not.toContain("fast");
		expect(await h.emitProviderRequest({ model: id })).toEqual({ model: id });

		lookup.mockResolvedValueOnce(Response.json({ models: [{ slug: id, service_tiers: [] }] }));
		await h.emit("session_start");
		expect(h.ui.notify).toHaveBeenLastCalledWith(`fast: not supported for openai-codex/${id}`, "warning");
		expect(await h.emitProviderRequest({ model: id })).toEqual({ model: id });
	});

	test("a saved Codex tier retries after a temporary failure without retrying each provider call", async () => {
		const h = codexHarness();
		const id = h.ctx.model!.id;
		const catalog = () => Response.json({ models: [{ slug: id, service_tiers: [{ id: "ultrafast" }] }] });
		const lookup = spyOn(globalThis, "fetch").mockResolvedValueOnce(catalog());
		await setTier(h, "ultrafast", "on");
		expect(lookup).toHaveBeenLastCalledWith(
			expect.stringContaining("https://chatgpt.com/backend-api/codex/models?"),
			expect.anything(),
		);

		lookup.mockRejectedValue(new Error("offline"));
		await h.emit("session_start");
		await setTier(h, "fast", "off");
		await h.emit("agent_start");
		expect(await h.emitProviderRequest({ model: id })).toEqual({ model: id });
		expect(await h.emitProviderRequest({ model: id })).toEqual({ model: id });
		expect(lookup).toHaveBeenCalledTimes(3);
		await h.emit("agent_end");

		lookup.mockResolvedValueOnce(catalog());
		await h.emit("model_select");
		expect(footerLine1(h)).toEndWith("▪ ultrafast");
		expect(await h.emitProviderRequest({ model: id })).toEqual({ model: id, service_tier: "ultrafast" });

		await h.emit("session_start");
		lookup.mockResolvedValueOnce(catalog());
		await h.emit("agent_start");
		expect(await h.emitProviderRequest({ model: id })).toEqual({ model: id, service_tier: "ultrafast" });
		await h.emit("agent_end");

		await h.emit("session_start");
		await setTier(h, "ultrafast", "off");
		await h.emit("model_select");
		expect(await h.emitProviderRequest({ model: id })).toEqual({ model: id });
		expect(footerLine1(h)).not.toContain("ultrafast");
	});

	test.each([
		["fast", "priority"],
		["ultrafast", "ultrafast"],
	] as const)("%s stays selected without response-tier notifications", async (tier, wire) => {
		const h = openaiHarness();
		const id = h.ctx.model!.id;
		await h.emit("session_start");
		await setTier(h, tier, "on");
		h.ui.notify.mockClear();
		const payload = { model: id };
		const expected = { ...payload, service_tier: wire };
		for (const reported of [wire, "default", undefined]) {
			expect(await h.emitProviderRequest(payload)).toEqual(expected);
			await h.emit("provider_stream_event", {
				provider: "openai",
				model: id,
				data: { type: "response.completed", response: { service_tier: reported } },
			});
			await h.emit("message_end", {
				message: { role: "assistant", provider: "openai", model: id, stopReason: "stop" },
			});
			expect(footerLine1(h)).toEndWith(`▪ ${tier}`);
		}
		expect(h.ui.notify).not.toHaveBeenCalled();
	});

	test("bare /fast reports state without changing it", async () => {
		const h = openaiHarness();
		await h.emit("session_start", { reason: "startup" });
		await setTier(h, "fast", "");
		expect(existsSync(join(dir, "fast-mode"))).toBe(false);
		expect(h.ui.notify).toHaveBeenCalledWith("Fast and Ultrafast are off", "info");
		await setTier(h, "ultrafast", "on");
		await setTier(h, "fast", "");
		expect(h.ui.notify).toHaveBeenCalledWith("ultrafast", "info");
	});
});
