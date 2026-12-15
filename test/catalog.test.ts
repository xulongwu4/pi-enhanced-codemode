import { describe, expect, spyOn, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension from "../src/extension.ts";

const sample = {
	name: "sample", exposure: "direct", description: "Do something. Then stop.", promptGuidelines: ["Always check."],
	parameters: { type: "object", required: ["arg"], properties: { arg: { type: "string", description: "Input" } } },
	outputSchema: { type: "object", required: ["ok"], properties: { ok: { const: true }, value: { type: "string" } } },
};
const native = [
	"", "### `sample`", "Do something. Then stop.", "", "- Always check.", "", "codemode tool declaration:",
	"```ts", "declare const tools: { sample(args: {", "  // Input", "  arg: string;", "}): Promise<{ ok: true; value?: string; }>; };", "```", "",
].join("\n");
const section = (body: string) => "<codemode>\n" + body + "\n</codemode>";
const snippet = "\n- `sample`: Short.\n  - Always check.\n";

function harness(hasUI = true) {
	const handlers: Record<string, ((event: any, ctx: any) => any)[]> = {};
	const tools = [{ ...sample }, { ...sample, name: "second" }];
	let catalog: unknown;
	const notices: string[] = [];
	extension({
		on: (name: string, handler: any) => (handlers[name] ??= []).push(handler),
		getAllTools: () => tools, getSettings: () => ({ enhancedCodemode: { catalog } }),
		registerTool() {}, registerToolRenderer() {},
	} as unknown as ExtensionAPI);
	const ctx = { hasUI, ui: { notify: (message: string) => notices.push(message) } };
	function start(config: unknown) {
		catalog = config;
		const systemPromptOptions = { toolSnippets: { sample: "Short." }, sections: {}, forceSystemPrompt: undefined as string | undefined };
		for (const handle of handlers.before_agent_start) handle({ systemPromptOptions }, ctx);
		return systemPromptOptions;
	}
	function render(...sections: string[]) {
		const original = sections.map(codemode => ({ role: "system", sections: { codemode, keep: "untouched" }, toolsAdded: [sample] }));
		let messages = original;
		for (const handle of handlers.context_with_system ?? []) messages = handle({ messages }, ctx)?.messages ?? messages;
		expect(original.map(m => m.sections.codemode)).toEqual(sections);
		for (const m of messages) {
			expect(m.toolsAdded).toEqual([sample]);
			expect(m.sections.keep).toBe("untouched");
		}
		return messages.map(m => m.sections.codemode);
	}
	return { tools, start, render, notices };
}

describe("selective direct-tool catalog", () => {
	for (const [label, config, expected] of [
		["off", undefined, native],
		["native", { mode: "native", includeGuidelines: false }, native],
		["snippet with guidelines", {}, snippet],
		["description", { mode: "description", includeGuidelines: false }, "\n- `sample`: Do something. Then stop.\n"],
		["cap and override", { includeGuidelines: false, tools: { sample: { maxChars: 4, includeGuidelines: true } } }, snippet.replace("Short.", "Sho…")],
		["deferred", { tools: { sample: { mode: "deferred" } } }, ""],
		["arguments only", { includeGuidelines: false, includeSchema: "args" }, "\n- `sample`: Short.\n  args: { arg: string }\n"],
		["compact", { includeSchema: true, argDescriptions: true }, "\nreturns: field names (? optional, literals identify variants). Use api(name) for full types.\n\n- `sample`: Short.\n  args: {\n    arg: string; // Input\n  }\n  returns: { ok: true, value? }\n  - Always check.\n"],
		["native signature", { includeSchema: "full" }, "\n- `sample`: Short.\n  sample(args: {\n    // Input\n    arg: string;\n  }): Promise<{ ok: true; value?: string; }>;\n  - Always check.\n"],
	] as const) {
		test(label, () => {
			const h = harness();
			h.start(config);
			expect(h.render(section(native))[0]).toBe(section(expected));
		});
	}

	test("keeps the callable identifier and selects options by registered name", () => {
		const h = harness();
		h.tools[0].name = "my-tool";
		h.start({ mode: "native", tools: { "my-tool": { mode: "snippet" } } });
		const block = native.replace("`sample`", "`my_tool` (`my-tool`)").replace("sample(args:", "my_tool(args:");
		expect(h.render(section(block))).toEqual([section("\n- `my_tool` (`my-tool`): Do something.\n  - Always check.\n")]);
	});

	test("invalid overrides leave only that declaration native and warn once", () => {
		const other = native.replaceAll("sample", "second");
		for (const invalid of [null, [], { mode: "full" }, { includeSchema: "compact" }, { includeGuidelines: 0 },
			{ argDescriptions: 1 }, { maxChars: -1 }, { maxChars: 1.5 }, { includeShema: true }]) {
			const h = harness();
			h.start({ tools: { second: invalid } });
			expect(h.render(section(native + other), section(other))).toEqual([section(snippet + other), section(other)]);
			expect(h.notices).toHaveLength(1);
			expect(h.notices[0]).toContain("second");
		}
	});

	test("invalid defaults leave the catalog native", () => {
		for (const invalid of [true, [], { tools: [] }, { mode: "natve" }, { maxChars: "0" }]) {
			const h = harness();
			h.start(invalid);
			expect(h.render(section(native))).toEqual([section(native)]);
			expect(h.notices).toHaveLength(1);
		}
	});

	test("reports forced prompts once on stderr without a UI", () => {
		const h = harness(false);
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			h.start({}).forceSystemPrompt = "custom";
			h.render(section(native));
			h.render(section(native));
			expect(warn).toHaveBeenCalledTimes(1);
			expect(warn.mock.calls[0][0]).toContain("forced system prompt");
			expect(h.notices).toEqual([]);
		} finally {
			warn.mockRestore();
		}
	});

	test("a mismatch or duplicate leaves that declaration alone, not the entire catalog", () => {
		const h = harness();
		h.start({});
		const other = native.replaceAll("sample", "second");
		const tail = "\nTools scripts can call: read_page\nNamespaces of tools scripts can call: mcp__test (connecting)";
		for (const leftover of [other.replace("Then stop.", "Changed."), other + "\n" + other]) {
			expect(h.render(section(native + "\n" + leftover + tail))[0]).toBe(section(snippet + "\n" + leftover + tail));
		}
		expect(h.notices).toHaveLength(1);
	});

	test("configuration changes invalidate cached history, tool changes do not", () => {
		const h = harness();
		h.start({});
		const history = section(native);
		expect(h.render(history)).toEqual([section(snippet)]);
		h.tools[0].description = "Changed.";
		h.start({});
		const next = section(native.replace(sample.description, "Changed."));
		expect(h.render(history, next)).toEqual([section(snippet), section(snippet)]);
		h.start({ mode: "native" });
		expect(h.render(history, next)).toEqual([history, next]);
	});

	test("leaves non-direct tools and unrelated sections alone", () => {
		const h = harness();
		h.tools[0].exposure = "codemode";
		h.start({});
		expect(h.render(section(native), native)).toEqual([section(native), native]);
	});

	test("formats the other tool independently and leaves namespaced entries native", () => {
		const h = harness();
		Object.assign(h.tools[0], { namespace: { name: "mcp__local" } });
		h.start({ tools: { second: { includeGuidelines: false } } });
		const other = native.replaceAll("sample", "second");
		const suffix = "\nNamespaces of tools scripts can call:\nmcp__local: Local\n" + native;
		expect(h.render(section(other + suffix))).toEqual([section("\n- `second`: Do something.\n" + suffix)]);
	});
	test("a later forced prompt stays authoritative and warns once", () => {
		const h = harness();
		const options = h.start({});
		options.forceSystemPrompt = "forced " + section(native);
		for (let i = 0; i < 2; i++) expect(h.render(section(native))).toEqual([section(native)]);
		expect(options.forceSystemPrompt).toBe("forced " + section(native));
		expect(h.notices).toHaveLength(1);
	});
});
