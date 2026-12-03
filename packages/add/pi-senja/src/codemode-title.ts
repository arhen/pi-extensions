import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const titleHeader = /^(?:[ \t]*\/\/ @options:[^\r\n]*\r?\n)?\/\/ @title:[ \t]*([^\s][^\r\n]*)/;
const scriptPattern = new RegExp(titleHeader.source + String.raw`\r?\n[\s\S]+`);

const grammar = String.raw`start: (OPTIONS_LINE NEWLINE)? TITLE_LINE NEWLINE SOURCE
OPTIONS_LINE: /[ \t]*\/\/ @options:[^\r\n]*/
TITLE_LINE: /\/\/ @title:[ \t]*[^\s][^\r\n]*/
NEWLINE: /\r?\n/
SOURCE: /[\s\S]+/`;

export function requireCodemodeTitles(pi: ExtensionAPI, enabled: () => boolean) {
	pi.on("context_with_system", ({ messages }) => {
		if (!enabled()) return;
		let changed = false;
		const next = messages.map((message) => {
			if (message.role !== "system" || !message.toolsAdded?.some((tool) => tool.name === "codemode")) return message;
			changed = true;
			return {
				...message,
				toolsAdded: message.toolsAdded.map((tool) => {
					if (tool.name !== "codemode") return tool;
					const { parameters } = tool;
					const properties = Reflect.get(parameters, "properties");
					if (properties?.code?.type !== "string") return tool;
					return {
						...tool,
						parameters: {
							...parameters,
							properties: {
								...properties,
								code: { ...properties.code, pattern: scriptPattern.source },
							},
						},
						constrainedSampling: { type: "grammar" as const, variants: { openai_lark: grammar } },
					};
				}),
			};
		});
		if (changed) return { messages: next };
	});
	pi.on("tool_call", (event) => {
		if (!enabled() || event.toolName !== "codemode") return;
		if (typeof event.input.code !== "string" || !scriptPattern.test(event.input.code)) {
			return { block: true, reason: "Put // @title: <short plan> before the script, after any // @options: line." };
		}
	});
}
