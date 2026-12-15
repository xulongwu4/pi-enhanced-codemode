import type { BeforeAgentStartEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { renderToolSignature } from "@earendil-works/pi-codemode/declarations";
import { codemodeSection, type DiscoveryTool } from "@earendil-works/pi-codemode/discovery";
import { renderFields, renderType } from "./schema.ts";

type Options = {
	mode?: "native" | "snippet" | "description" | "deferred";
	includeSchema?: boolean | "args" | "full";
	includeGuidelines?: boolean;
	argDescriptions?: boolean;
	maxChars?: number | null;
};
type Catalog = Options & { tools?: Record<string, Options> };
type Tool = ReturnType<ExtensionAPI["getAllTools"]>[number] & { outputSchema?: unknown };
const sentences = new Intl.Segmenter("en", { granularity: "sentence" });

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function validOptions(value: unknown, global = false): value is Options {
	return isRecord(value) && Object.entries(value).every(([key, option]) => {
		switch (key) {
			case "mode": return option === "native" || option === "snippet" || option === "description" || option === "deferred";
			case "includeSchema": return typeof option === "boolean" || option === "args" || option === "full";
			case "includeGuidelines":
			case "argDescriptions": return typeof option === "boolean";
			case "maxChars": return option === null || (typeof option === "number" && Number.isSafeInteger(option) && option >= 0);
			case "tools": return global && isRecord(option);
			default: return false;
		}
	});
}

function entry(tool: Tool, snippet: string | undefined, options: Options) {
	const { name, parameters, outputSchema } = tool;
	const description = tool.description.trim();
	const rules = (tool.promptGuidelines ?? []).map(rule => rule.trim()).filter(Boolean).map(rule => "- " + rule);
	// Mirror Pi's toCodemodeDeclaration, including the implicit text result.
	const decl = {
		name, inputSchema: parameters, outputSchema: outputSchema ?? { type: "string" },
		description: rules.length ? description + "\n\n" + rules.join("\n") : description,
	} as DiscoveryTool;
	const native = codemodeSection({ tools: [decl], namespaces: [] }, 0, new Set([name]));
	if (!native) return;
	const heading = native.split("\n", 2)[1];
	if (!heading?.startsWith("### ")) return;
	if (options.mode === "deferred") return { native, heading, value: "", fields: false };

	let text = description;
	if (options.mode !== "description") {
		const paragraph = description.split(/\n\s*\n/, 1)[0].replace(/\s+/g, " ");
		text = snippet?.trim().replace(/\s+/g, " ") || sentences.segment(paragraph).containing(0)?.segment.trim() || "";
	}
	const cap = options.maxChars;
	if (typeof cap === "number" && text.length > cap) {
		const chars = [...text];
		if (chars.length > cap) text = cap ? chars.slice(0, cap - 1).join("").trimEnd() + "…" : "";
	}
	// Pi's heading includes both the callable identifier and the registered name when they differ.
	const lines = ["- " + heading.slice(4) + (text ? ": " + text : "")];
	const fields = options.includeSchema === true && !!outputSchema;
	if (options.includeSchema === "full") {
		lines.push(renderToolSignature(decl));
	} else if (options.includeSchema === true || options.includeSchema === "args") {
		lines.push("args: " + renderType(parameters, options.argDescriptions === true));
		if (fields) lines.push("returns: " + renderFields(outputSchema));
	}
	if (options.includeGuidelines !== false) lines.push(...new Set(rules));
	return { native, heading, fields, value: "\n" + lines.join("\n").replace(/\n(?=.)/g, "\n  ") + "\n" };
}

function project(raw: string, tools: Tool[], snippets: Record<string, string>, catalog: Catalog, warn: (message?: string) => void) {
	if (!raw.startsWith("<codemode>\n") || !raw.endsWith("\n</codemode>")) return raw;
	const edits: { start: number; end: number; value: string }[] = [];
	let hasFields = false;
	for (const tool of tools) {
		if (tool.exposure !== "direct" || tool.namespace) continue;
		const override = catalog.tools && Object.hasOwn(catalog.tools, tool.name) ? catalog.tools[tool.name] : undefined;
		if (override !== undefined && !validOptions(override)) {
			warn("Invalid enhancedCodemode.catalog.tools." + tool.name + "; keeping the native declaration.");
			continue;
		}
		const options = { ...catalog, ...override };
		if (options.mode === "native") continue;
		try {
			const block = entry(tool, snippets[tool.name], options);
			if (!block) continue;
			const { heading } = block;
			const start = raw.indexOf("\n" + heading + "\n");
			if (start < 0) continue; // Registered but not listed in this snapshot.
			if (!raw.startsWith(block.native, start) || raw.lastIndexOf("\n" + heading + "\n") !== start) {
				warn();
				continue;
			}
			edits.push({ start, end: start + block.native.length, value: block.value });
			hasFields ||= block.fields;
		} catch {
			// Bad metadata on one tool must not prevent other tools from rendering.
			warn();
		}
	}
	edits.sort((a, b) => a.start - b.start);
	if (hasFields) {
		edits[0].value = "\nreturns: field names (? optional, literals identify variants). Use api(name) for full types.\n" + edits[0].value;
	}
	let result = "", offset = 0;
	for (const edit of edits) {
		if (edit.start < offset) {
			warn();
			return raw;
		}
		result += raw.slice(offset, edit.start) + edit.value;
		offset = edit.end;
	}
	return result + raw.slice(offset);
}

export function registerCatalog(pi: ExtensionAPI) {
	let prompt: BeforeAgentStartEvent["systemPromptOptions"] | undefined;
	let catalog: Catalog | undefined;
	let key: string | undefined;
	const cache = new Map<string, string>();
	const warnings = new Set<string>();

	pi.on("before_agent_start", ({ systemPromptOptions }) => {
		const settings = pi.getSettings() as { enhancedCodemode?: { catalog?: Catalog } };
		catalog = settings.enhancedCodemode?.catalog;
		prompt = systemPromptOptions;
		const next = JSON.stringify(catalog);
		if (key !== next) {
			cache.clear();
			key = next;
		}
	});

	pi.on("context_with_system", ({ messages }, ctx) => {
		if (catalog === undefined || !prompt || !messages.some(m => m.role === "system" && m.sections?.codemode)) return;
		const warn = (message = "Unrecognized tool declarations were left unchanged.") => {
			if (warnings.has(message)) return;
			warnings.add(message);
			const text = "pi-enhanced-codemode: " + message;
			if (ctx.hasUI) ctx.ui.notify(text, "warning");
			else console.warn(text);
		};
		if (!validOptions(catalog, true)) {
			warn("Invalid enhancedCodemode.catalog settings; keeping the native catalog.");
			return;
		}
		// A later before_agent_start handler can force a flat prompt. Pi applies it after this hook.
		if (prompt.forceSystemPrompt !== undefined) {
			warn("A forced system prompt bypasses catalog formatting.");
			return;
		}
		const config = catalog;
		const snippets = prompt.toolSnippets;
		let tools: Tool[] | undefined;
		return { messages: messages.map(message => {
			if (message.role !== "system" || !message.sections?.codemode) return message;
			const raw = message.sections.codemode;
			// Historical sections must not change when a tool is removed or redefined.
			let value = cache.get(raw);
			if (value === undefined) {
				tools ??= pi.getAllTools();
				value = project(raw, tools, snippets, config, warn);
				cache.set(raw, value);
			}
			return value === raw ? message : { ...message, sections: { ...message.sections, codemode: value } };
		}) };
	});

	pi.on("session_shutdown", () => {
		cache.clear();
		warnings.clear();
	});
}
