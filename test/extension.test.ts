import { describe, expect, test } from "bun:test";
import { createReadTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension from "../src/extension.ts";

const textOf = (message: any) => message.content.map((b: any) => b.text ?? "").join("\n");

function harness() {
	const handlers = new Map<string, (event: any) => any>();
	const tools = new Map<string, any>();
	extension({
		on: (name: string, handler: (event: any) => any) => handlers.set(name, handler),
		registerTool: (tool: any) => tools.set(tool.name, tool),
		registerToolRenderer() {},
	} as unknown as ExtensionAPI);
	return { tools, emit: (name: string, event: any) => handlers.get(name)?.(event) };
}

describe("codemode input", () => {
	function script(h: ReturnType<typeof harness>, id = "script") {
		h.emit("tool_call", { toolName: "codemode", toolCallId: id, input: { code: "" } });
		return {
			nested: (toolName: string, result: any) => h.emit("tool_result", { toolName, toolCallId: id + "/1", parentToolCallId: id, content: [], ...result }),
			finish: () => {
				const event = { toolName: "codemode", toolCallId: id, content: [{ type: "text", text: "37" }] };
				return textOf(h.emit("tool_result", event) ?? event);
			},
		};
	}

	test("cut reads reject without structured data, but only inside a script", () => {
		const h = harness();
		const run = script(h);
		const cut = { details: { truncation: { truncated: true } }, structuredContent: "prefix" };
		for (const result of [cut, { details: { truncation: { firstLineExceedsLimit: true } } }, { structuredContent: { truncated: true } }, { structuredContent: { blockedByLongLine: true } }]) {
			const patch = run.nested("read", result);
			expect(patch.isError).toBe(true);
			expect(patch.structuredContent).toBeUndefined();
			expect(textOf(patch)).toContain("read_page");
		}
		const plain = { details: { metrics: { truncated: false } }, structuredContent: "original" };
		const notice = "[Line 1 exceeds 50.0KB; content not shown. Inspect with bash: sed ...]";
		expect(run.nested("read", { ...plain, content: [{ type: "text", text: "abcde│row\n\n" + notice }] }).isError).toBe(true);
		expect(run.nested("read", { ...plain, content: [{ type: "text", text: "abcde│" + notice }] })).toBeUndefined();
		expect(run.nested("read", { ...cut, isError: true })).toBeUndefined();
		const anchored = { structuredContent: { truncated: true, nextOffset: 501 } };
		expect(textOf(run.nested("read", anchored))).toMatch(/anchors: true.*offset.*limit/);
		expect(run.nested("read", { ...anchored, isError: true })).toBeUndefined();
		expect(run.nested("read", { structuredContent: { truncated: false, nextOffset: 3 } })).toBeUndefined();
		expect(h.emit("tool_result", { ...cut, toolName: "read", toolCallId: "other", parentToolCallId: "other-tool" })).toBeUndefined();
		expect(h.emit("tool_result", { ...cut, toolName: "read", toolCallId: "direct", content: [] })).toBeUndefined();
		h.emit("turn_start", {});
		expect(run.nested("read", cut)).toBeUndefined();
	});

	test("a plain Hashline notice can describe a long line beyond the truncated page", () => {
		const run = script(harness());
		const notice = "[Line 2500 exceeds 50.0KB; content not shown. Inspect with bash: sed ...]";
		const plain = { structuredContent: "prefix", content: [{ type: "text", text: "abcde│row\n\n" + notice }] };
		const details = { metrics: { truncated: true }, truncation: { truncated: true, outputLines: 2000 } };
		const cut = run.nested("read", { ...plain, details });
		expect(cut.isError).toBe(true);
		expect(cut.structuredContent).toBeUndefined();
		expect(textOf(cut)).toContain("[READ_INCOMPLETE]");

		const uncut = run.nested("read", { ...plain, details: { metrics: { truncated: false } } });
		expect(textOf(uncut)).toContain("[READ_LINE_TOO_LONG]");
		expect(textOf(uncut)).toContain("excludes that line");
		const blocked = run.nested("read", { details, structuredContent: { truncated: true, blockedByLongLine: true } });
		expect(textOf(blocked)).toContain("[READ_LINE_TOO_LONG]");
	});

	test("a rejected anchored read reports a verified fit for this offset, not the partial rows", () => {
		const run = script(harness());
		const lines = [17, 18, 19].map((line) => ({ line, text: "private" + line, anchor: "abcde" }));
		const page = {
			ok: true, kind: "read", startLine: 17, totalLines: 50, nextOffset: 20, lines,
			text: lines.map((row) => row.text).join("\n"), truncated: true, blockedByLongLine: false, hadUtf8DecodeErrors: false,
		};
		const reject = (changes = {}, cut = {}) => {
			const patch = run.nested("read", {
				input: { anchors: true, offset: "abcde", limit: 10 },
				structuredContent: { ...page, ...changes }, details: { truncation: { truncated: true, ...cut } },
			});
			expect(patch.isError).toBe(true);
			expect(patch.structuredContent).toBeUndefined();
			const message = textOf(patch);
			expect(message).not.toMatch(/private|abcde/);
			return message;
		};
		const message = reject();
		expect(message).toContain("[READ_INCOMPLETE]");
		expect(message).toContain("lines 17-19 of 50");
		expect(message).toMatch(/original offset.*anchor.*limit: 3/);
		expect(message).toMatch(/nextOffset.*fewer/);
		expect(reject({ totalLines: undefined })).toContain("limit: 3");
		for (const invalid of [
			{ totalLines: 19 }, { startLine: 0 }, { nextOffset: null }, { nextOffset: 21 }, { lines: [] },
			{ lines: [lines[0], lines[0], lines[2]] }, { text: "partial" }, { hadUtf8DecodeErrors: true },
			{ blockedByLongLine: undefined }, { truncated: false }, { ok: false },
		]) {
			expect(reject(invalid)).not.toMatch(/\d/);
		}
		expect(reject({}, { lastLinePartial: true })).not.toMatch(/\d/);
		expect(reject({ blockedByLongLine: true })).toContain("[READ_LINE_TOO_LONG]");
		expect(reject({ blockedByLongLine: true })).not.toMatch(/\d|smaller limit/);
	});

	test("warn once per shortened tool on its own script, not for a bash display cut", () => {
		const h = harness();
		const a = script(h, "a");
		const b = script(h, "b");
		const preview = { details: { truncation: { truncated: true } }, structuredContent: { truncated: false } };
		expect(b.nested("bash", preview)).toBeUndefined();
		expect(a.nested("bash", { structuredContent: { truncated: true, full_output_path: "/tmp/log" } })).toBeUndefined();
		expect(a.nested("grep", { details: { matchLimitReached: 100 } })).toBeUndefined();
		a.nested("grep", { structuredContent: { truncated: true } });
		expect(b.finish()).toBe("37");
		const output = a.finish();
		expect(output).toEndWith("\n37");
		expect(output).toContain("bash");
		expect(output.match(/grep/g)).toHaveLength(1);
		expect(output).toContain("truncated");
		expect(script(h, "a").finish()).toBe("37");
	});

	test("warnings preserve other result blocks and structured output", () => {
		const h = harness();
		script(h).nested("grep", { details: { matchLimitReached: 1 } });
		const content = [{ type: "text", text: "output" }, { type: "text", text: "footer" }];
		const patch = h.emit("tool_result", { toolName: "codemode", toolCallId: "script", content, structuredContent: 42 });
		expect(patch.structuredContent).toBe(42);
		expect(patch.content.slice(1)).toEqual(content);
	});

	test("warn on Pi count, line and byte caps without changing the nested result", () => {
		const h = harness();
		for (const [name, details] of [
			["ls", { entryLimitReached: 1 }],
			["find", { resultLimitReached: 1 }],
			["grep", { linesTruncated: true }],
			["ls", { truncation: { truncated: true } }],
			["find", { truncation: { truncated: true } }],
			["powershell", { truncation: { truncated: true } }],
		] as const) {
			const run = script(h);
			expect(run.nested(name, { details })).toBeUndefined();
			expect(run.finish()).toContain(name + " returned truncated input");
		}
	});

	test("use the script's truncation flag for shells, extensions and MCP, not a display cut or cursor", () => {
		const h = harness();
		const run = script(h);
		const cut = { truncation: { truncated: true } };
		run.nested("powershell", { structuredContent: { truncated: true } });
		run.nested("custom", { structuredContent: { truncated: true } });
		run.nested("other", { details: cut });
		run.nested("mcp__docs__search", { structuredContent: { structuredContent: { truncated: true } } });
		expect(run.finish()).toContain("powershell, custom, other, mcp__docs__search returned truncated input");

		const clean = script(h);
		clean.nested("powershell", { details: cut, structuredContent: { truncated: false } });
		clean.nested("custom", { structuredContent: { truncated: "false", nextCursor: "abc" } });
		clean.nested("failed", { isError: true, details: cut });
		clean.nested("mcp__docs__search", { details: { fullOutputPath: "/tmp/saved" }, structuredContent: { content: [] } });
		expect(clean.finish()).not.toContain("truncated");
	});

	test("failed commands and MCP calls can still return truncated data to the script", () => {
		const run = script(harness());
		const failed = { isError: true, structuredContent: { exit_code: 1, truncated: true } };
		expect(run.nested("bash", failed)).toBeUndefined();
		run.nested("powershell", failed);
		run.nested("mcp__docs__search", { isError: true, structuredContent: { structuredContent: { truncated: true } } });
		expect(run.finish()).toContain("bash, powershell, mcp__docs__search returned truncated input");
	});

	test("search overrides need truncation metadata, not a particular name, text format or cursor", () => {
		const h = harness();
		const details = { totalMatched: 8, totalFiles: 8, hasMore: true };
		const run = script(h);
		run.nested("grep", { details, content: [{ type: "text", text: "file.ts\n 3: " + "a".repeat(500) + "..." }] });
		run.nested("find", { details, content: [{ type: "text", text: "a.ts\n\n[Output capped at 5/8.]" }] });
		expect(run.finish()).not.toContain("truncated");

		const cut = script(h);
		cut.nested("new_search", { details: { ...details, truncation: { truncated: true } } });
		expect(cut.finish()).toContain("new_search returned truncated input");
	});

	// Use the real built-in read over an in-memory filesystem, including its cap and continuation notices.
	function reader(source: string, onRead?: () => void) {
		const h = harness();
		const read = createReadTool("/tmp", { operations: { access: async () => {}, readFile: async () => Buffer.from(source) } });
		const ctx = {
			tools: [read],
			executeTool: async (name: string, args: any) => {
				expect(name).toBe("read");
				onRead?.();
				return { result: await read.execute("inner", args), isError: false };
			},
		};
		return (name: string, args = {}, context: object = ctx) => {
			const tool = h.tools.get(name);
			expect(tool.exposure).toBe("codemode");
			return tool.execute("reader", { path: "log", ...args }, undefined, undefined, context).then((r: any) => r.structuredContent);
		};
	}

	test("complete reads join exact pages past byte and line caps; explicit pages carry the next offset", async () => {
		const source = "α\r\n".repeat(2100) + "x".repeat(40_000) + "\n\n" + "y".repeat(40_000) + "\n";
		const call = reader(source);
		expect(await call("read_text")).toBe(source);
		const first = await call("read_page", { limit: 2 });
		expect(first).toEqual({ text: "α\r\nα\r\n", nextOffset: 3 });
		const last = await call("read_page", { offset: 2103 });
		expect(last).toEqual({ text: "y".repeat(40_000) + "\n", nextOffset: null });
		expect(await reader("")("read_text")).toBe("");
		expect(await reader("first\n\nlast")("read_page", { offset: 2, limit: 1 })).toEqual({ text: "\n", nextOffset: 3 });
	});

	test("read helpers expose the read-only hint to permission hooks", () => {
		const h = harness();
		for (const name of ["read_text", "read_page"]) expect(h.tools.get(name).annotations?.readOnlyHint).toBe(true);
	});

	test("the complete reader accepts the exact byte budget and rejects an impossible page count up front", async () => {
		const exact = ("x".repeat(1023) + "\n").repeat(1024);
		expect(await reader(exact)("read_text")).toBe(exact);
		let calls = 0;
		await expect(reader("x\n".repeat(256_001), () => calls++)("read_text")).rejects.toThrow(/read_page/);
		expect(calls).toBe(1);
	});

	test("fail closed on an oversized line, an over-budget file, or a blocked tool", async () => {
		await expect(reader("ok\n" + "x".repeat(60_000))("read_text")).rejects.toThrow(/\[READ_LINE_TOO_LONG\].*line exceeds the read limit.*shell command/);
		let calls = 0;
		const large = reader(("α".repeat(10_000) + "\n").repeat(53), () => calls++);
		await expect(large("read_text")).rejects.toThrow(/read_page/);
		expect(calls).toBe(1);
		expect((await large("read_page")).nextOffset).toBe(3);
		const denied = { tools: [], executeTool: async () => ({ isError: true, result: { content: [{ type: "text", text: "denied" }] } }) };
		await expect(reader("")("read_text", {}, denied)).rejects.toThrow("denied");
	});

	test("Hashline pages use structured text and must advance without skipping rows", async () => {
		const call = reader("");
		const ctx = {
			tools: [{ name: "read", parameters: { properties: { anchors: {} } } }],
			executeTool: async (_: string, args: any) => {
				expect(args.anchors).toBe(true);
				const offset = args.offset ?? 1;
				const structuredContent = { ok: true, kind: "read", startLine: offset, totalLines: 2, text: offset === 1 ? "one" : "two", truncated: offset === 1, nextOffset: offset === 1 ? 2 : null };
				return { isError: false, result: { structuredContent } };
			},
		};
		expect(await call("read_text", {}, ctx)).toBe("one\ntwo");
		// Hashline's totalBytes counts the anchors too. Only the line cap bounds the number of pages here.
		const details = { truncation: { truncated: true, totalBytes: 1_500_000, maxLines: 2000 } };
		const first = (await ctx.executeTool("read", { anchors: true })).result;
		const hash = { ...ctx, executeTool: async (name: string, args: any) => args.offset === 1
			? { result: { ...first, details }, isError: false }
			: ctx.executeTool(name, args) };
		expect(await call("read_text", {}, hash)).toBe("one\ntwo");
		first.structuredContent.totalLines = 256_001;
		await expect(call("read_text", {}, hash)).rejects.toThrow(/read_page/);
		expect((await call("read_page", {}, hash)).nextOffset).toBe(2);
		const empty = { ok: true, kind: "read", startLine: 1, totalLines: 0, text: "", nextOffset: null, truncated: false };
		const emptyCtx = { ...ctx, executeTool: async () => ({ result: { structuredContent: empty }, isError: false }) };
		expect(await call("read_text", {}, emptyCtx)).toBe("");
		for (const invalid of [{ nextOffset: 1 }, { nextOffset: 3 }, { nextOffset: null }, { blockedByLongLine: true }, { hadUtf8DecodeErrors: true }]) {
			const result = (await ctx.executeTool("read", { anchors: true })).result;
			Object.assign(result.structuredContent, invalid);
			await expect(call("read_text", {}, { ...ctx, executeTool: async () => ({ result, isError: false }) })).rejects.toThrow();
		}
	});
});
