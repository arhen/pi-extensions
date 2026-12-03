import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type ExtensionAPI, generateDiffString } from "@earendil-works/pi-coding-agent";

export function countDiff(diff: string) {
	return { added: diff.match(/(?:^|\n)\+/g)?.length ?? 0, removed: diff.match(/(?:^|\n)-/g)?.length ?? 0 };
}

const lines = (s: string) => (s.match(/\n/g)?.length ?? 0) + Number(!!s && !s.endsWith("\n"));

export function trackWrites(pi: ExtensionAPI, enabled = () => true) {
	type Entry = { path: string; overlap?: boolean; counts?: ReturnType<typeof countDiff> };
	const pending = new Map<string, Entry>();
	pi.on("tool_call", async (event, ctx) => {
		if (!enabled() || event.toolName !== "write" || event.parentToolCallId) return;
		const { path, content } = event.input;
		if (typeof path !== "string" || typeof content !== "string" || content.includes("\0")) return;
		if (!pi.getAllTools().some((tool) => tool.name === "write" && tool.sourceInfo?.path === "builtin:write")) return;
		try {
			const raw = path.replace(/^@/, "").replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ");
			const target = resolve(
				ctx.cwd,
				raw.startsWith("file://") ? fileURLToPath(raw) : raw.replace(/^~(?=\/|$)/, homedir()),
			);
			const entry: Entry = { path: target };
			for (const other of pending.values()) {
				if (other.path === target) other.overlap = entry.overlap = true;
			}
			pending.set(event.toolCallId, entry);
			if (entry.overlap) return;
			let before = "";
			try {
				const file = await open(target, constants.O_RDONLY | constants.O_NONBLOCK);
				try {
					const stat = await file.stat();
					if (!stat.isFile() || stat.size > 512 * 1024) return;
					const bytes = Buffer.alloc(stat.size + 1);
					const { bytesRead } = await file.read(bytes);
					if (bytesRead !== stat.size) return;
					before = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, bytesRead));
				} finally {
					await file.close();
				}
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "ENOENT") return;
			}
			if (before.includes("\0")) return;
			if (before === content) entry.counts = { added: 0, removed: 0 };
			else if (!before || !content) entry.counts = { added: lines(content), removed: lines(before) };
			else {
				// ponytail: skip expensive whole-file rewrites; move larger diffs to a worker if needed.
				if (content.length > 512 * 1024 || (before + content).split("\n", 2049).length > 2048) return;
				entry.counts = countDiff(generateDiffString(before, content).diff);
			}
		} catch {
			// Optional display metadata must never block the write.
		}
	});
	pi.on("tool_result", (event) => {
		const entry = pending.get(event.toolCallId);
		pending.delete(event.toolCallId);
		if (event.toolName === "write" && !event.isError && entry?.counts && !entry.overlap && event.details == null)
			return { details: { senjaCounts: entry.counts } };
	});
	pi.on("agent_end", () => pending.clear());
}
