import {
	clampThinkingLevel,
	getSupportedThinkingLevels,
	type Model,
	type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import {
	BUILD_TOOLS,
	DEFAULT_MODE_NAME,
	MANAGED_TOOLS,
	type Mode,
	type ModeFileEntry,
	type ModeThinking,
	type ModeTools,
	READ_ONLY_TOOLS,
	THINKING_LEVELS,
	TOOL_PRESETS,
	type ToolPreset,
	WRITE_TOOLS,
} from "./types.ts";

export function isToolPreset(value: unknown): value is ToolPreset {
	return typeof value === "string" && (TOOL_PRESETS as readonly string[]).includes(value);
}

export function isDefaultModeName(name: string): boolean {
	return name.trim() === DEFAULT_MODE_NAME;
}

export function normalizeString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed ? trimmed : undefined;
}

export function normalizeTools(value: unknown): ModeTools {
	if (isToolPreset(value)) return value;
	if (Array.isArray(value)) {
		const names = value.filter((item): item is string => typeof item === "string");
		const unique = [...new Set(names.map((name) => name.trim()).filter(Boolean))];
		return unique.length > 0 ? unique : "default";
	}
	return "default";
}

export function normalizeThinking(value: unknown): ModeThinking | undefined {
	return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value)
		? (value as ModeThinking)
		: undefined;
}

/** Thinking levels a model accepts, per pi-ai: null map entries drop, xhigh/max only when mapped. */
export function thinkingLevelsFor(
	model: { reasoning: boolean; thinkingLevelMap?: Record<string, string | null> } | undefined,
): ModeThinking[] {
	if (!model) return [...THINKING_LEVELS];
	return getSupportedThinkingLevels(model as Model<any>) as ModeThinking[];
}

export function normalizeModeEntry(rawName: string, raw: unknown): Mode | undefined {
	const name = rawName.trim();
	if (!name || isDefaultModeName(name)) return undefined;
	const entry = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as ModeFileEntry) : {};
	return {
		name,
		enabled: entry.enabled !== false,
		color: normalizeString(entry.color),
		description: normalizeString(entry.description),
		instructions: typeof entry.instructions === "string" && entry.instructions.trim() ? entry.instructions : undefined,
		tools: normalizeTools(entry.tools),
		model: normalizeString(entry.model),
		thinking: normalizeThinking(entry.thinking),
		subagentModel: normalizeString(entry.subagentModel),
		subagentThinking: normalizeThinking(entry.subagentThinking),
		advisorModel: normalizeString(entry.advisorModel),
		advisorThinking: normalizeThinking(entry.advisorThinking),
		leaderOverride: entry.leaderOverride === true,
	};
}

/** Tool names a mode applies, intersected with the tools registered right now. */
export function resolveToolNames(tools: ModeTools, baseTools: string[], knownTools: readonly string[]): string[] {
	const known = new Set(knownTools);
	const unique = (names: readonly string[]) => [...new Set(names)].filter((name) => known.has(name));

	if (isToolPreset(tools)) {
		if (tools === "plan") {
			return unique([...baseTools.filter((name) => !WRITE_TOOLS.has(name)), ...READ_ONLY_TOOLS]);
		}
		if (tools === "build") {
			return unique([...BUILD_TOOLS, ...baseTools.filter((name) => !MANAGED_TOOLS.includes(name))]);
		}
		return unique(baseTools);
	}

	const explicit = unique(tools);
	return explicit.length > 0 ? explicit : unique(BUILD_TOOLS);
}

/** Cycle order: the built-in default first, then every enabled mode. */
export function cycleList(modes: readonly Mode[]): string[] {
	return [DEFAULT_MODE_NAME, ...modes.filter((mode) => mode.enabled).map((mode) => mode.name)];
}

export function nextInCycle(list: readonly string[], current: string | undefined, step: 1 | -1): string {
	if (list.length === 0) return DEFAULT_MODE_NAME;
	const index = list.indexOf(current ?? DEFAULT_MODE_NAME);
	if (index === -1) return (step === 1 ? list[0] : list.at(-1)) ?? DEFAULT_MODE_NAME;
	return list[(index + step + list.length) % list.length] ?? DEFAULT_MODE_NAME;
}

export function formatWorkingMessage(name: string): string {
	return `${name} is working...`;
}

export function formatStandby(name: string): string {
	return `${name} standby`;
}

export function describeTools(tools: ModeTools): string {
	return Array.isArray(tools) ? tools.join(", ") : tools;
}

export function parseToolList(text: string): string[] {
	return [
		...new Set(
			text
				.split(/[\s,]+/)
				.map((name) => name.trim())
				.filter(Boolean),
		),
	];
}

/**
 * Put the mode's model on every subagent task. `force: false` only fills tasks that name none, so a
 * model the leader passed on purpose wins; `force: true` replaces it. Returns true when patched.
 */
export function applySubagentModel(input: Record<string, unknown>, model: string, force = false): boolean {
	return patchSubagentTasks(input, (task) => setField(task, "model", model, force));
}

/** Read by pi-core-subagent, which gives a task that an agent file takes over the leader's level, not the mode's. */
const LEADER_THINKING = Symbol.for("@arhen/pi-add-mode.leaderThinking");

function markLeaderThinking(task: Record<string | symbol, unknown>): boolean {
	task[LEADER_THINKING] = typeof task.thinking === "string" ? task.thinking.trim() : undefined;
	return false;
}

/** Leaves the leader's own thinking level on every task before the mode's replaces it. */
export function keepLeaderThinking(input: Record<string, unknown>): void {
	patchSubagentTasks(input, markLeaderThinking);
}

/** Same as {@link applySubagentModel}, for the thinking level. */
export function applySubagentThinking(input: Record<string, unknown>, thinking: ModeThinking, force = false): boolean {
	return patchSubagentTasks(input, (task) => setField(task, "thinking", thinking, force));
}

/**
 * Clamp every subagent task's thinking level to what its named model supports. Unclamped forced pairs
 * (a mode pinning a model plus a level the model rejects) otherwise die at spawn with no fallback.
 */
export function clampSubagentThinking(
	input: Record<string, unknown>,
	resolve: (ref: string) => Model<any> | undefined,
): boolean {
	return patchSubagentTasks(input, (task) => {
		const ref = typeof task.model === "string" ? task.model : undefined;
		const level = typeof task.thinking === "string" ? (task.thinking as ModelThinkingLevel) : undefined;
		if (!ref || !level) return false;
		const model = resolve(ref);
		if (!model) return false;
		const clamped = clampThinkingLevel(model, level);
		if (clamped === level) return false;
		task.thinking = clamped;
		return true;
	});
}

/**
 * `resume_subagent` may swap a task's model or thinking. A mode that fixes both replaces them, so a
 * resumed task stays on the mode's model too. Returns true when patched.
 */
export function applyResumeOverrides(
	input: Record<string, unknown>,
	model: string | undefined,
	thinking: ModeThinking | undefined,
): boolean {
	let changed = false;
	markLeaderThinking(input);
	if (model && setField(input, "model", model, true)) changed = true;
	if (thinking && setField(input, "thinking", thinking, true)) changed = true;
	return changed;
}

function setField(target: Record<string, unknown>, key: string, value: string, force: boolean): boolean {
	const current = target[key];
	const pinned = typeof current === "string" && current.trim() !== "";
	if (pinned && (!force || current === value)) return false;
	target[key] = value;
	return true;
}

function patchSubagentTasks(
	input: Record<string, unknown>,
	patch: (task: Record<string, unknown>) => boolean,
): boolean {
	let changed = false;

	for (const key of ["tasks", "chain"]) {
		const list = input[key];
		if (!Array.isArray(list)) continue;
		for (const item of list) {
			if (!item || typeof item !== "object" || Array.isArray(item)) continue;
			if (patch(item as Record<string, unknown>)) changed = true;
		}
	}

	if (typeof input.task === "string" && input.task.trim() && patch(input)) changed = true;

	return changed;
}
