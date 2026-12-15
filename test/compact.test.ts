import { expect, test } from "bun:test";
import type { ExtensionAPI, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import codemodeCompact, { titleHint } from "../src/compact.ts";

const theme = { fg: (_: string, s: string) => s, bold: (s: string) => s } as any;
const strip = (c: { render(w: number): readonly string[] }, w = 120) => c.render(w).map((l) => l.trimEnd());

function setup() {
	let resolver: any;
	codemodeCompact({ getSettings: () => ({ "pi-enhanced-codemode": { compactRendering: true } }), registerToolRenderer: (r: any) => (resolver = r) } as unknown as ExtensionAPI);
	const seen: unknown[] = [];
	const base: ToolRenderers = {
		renderCall: (_a, _t, c) => (seen.push(c.lastComponent), new Text("BASE CALL", 0, 0)),
		renderResult: (_r, _o, _t, c) => (seen.push(c.lastComponent), new Text("BASE RESULT", 0, 0)),
	};
	return { r: resolver("codemode", () => base) as ToolRenderers, other: resolver("bash", () => base), base, seen };
}
const ctx = (over: Record<string, unknown> = {}) =>
	({ state: {}, expanded: false, isPartial: false, isError: false, executionStarted: true, durationMs: 2300, cwd: "/w", invalidate() {}, keyText: () => "ctrl+o", lastComponent: undefined, ...over }) as any;
const call = (name: string, status = "ok", args = "{}", extra = {}) => ({ id: "x", name, args, status, ...extra });
const result = (text: string, calls: any[]) => ({ content: [{ type: "text", text: "Script completed\nWall time 2.3 seconds\nOutput:\n" }, { type: "text", text }], details: { calls } }) as any;
const done = { expanded: false, isPartial: false };

test("leaves other tools alone", () => {
	const { other, base } = setup();
	expect(other).toBe(base);
});

test("headline: leading comment as prose, else a title from the tool calls, else the first code line; @options skipped", () => {
	const { r } = setup();
	expect(strip(r.renderCall!({ code: "// @options: {}\n// find callers\nconst x = 1;\n" }, theme, ctx()))).toEqual(["codemode · 3 lines  find callers"]);
	expect(strip(r.renderCall!({ code: 'const result = await tools.bash({ command: "git status --short" });' }, theme, ctx()))).toEqual(["codemode · 1 line  Shell git status --short"]);
	expect(strip(r.renderCall!({ code: "// note\ntools.read({path:'a'})" }, theme, ctx()))).toEqual(["codemode · 2 lines  note"]);
	expect(strip(r.renderCall!({ code: "const x = 1;" }, theme, ctx()))).toEqual(["codemode · 1 line  const x = 1;"]);
	expect(strip(r.renderCall!({ code: "/** batch reads */\nx" }, theme, ctx()))).toEqual(["codemode · 2 lines  batch reads"]);
	expect(strip(r.renderCall!({ code: "/**\n * batch reads\n */\nx" }, theme, ctx()))).toEqual(["codemode · 4 lines  batch reads"]);
	expect(strip(r.renderCall!({ code: "/* desc */ const x = 1;" }, theme, ctx()))).toEqual(["codemode · 1 line  desc"]);
	expect(strip(r.renderCall!({}, theme, ctx()))).toEqual(["codemode"]);
});

test("titleHint: labels, targets, repeats, and the 80-column budget", () => {
	expect(titleHint("const x = 1;")).toBeUndefined();
	expect(titleHint('tools.read({path:"/w/src/a.ts"}); tools.read({ path: "/w/b.ts" }); tools.read({path:"c.ts"})')).toBe("Read a.ts +2");
	expect(titleHint('await tools.bash({command:"ls"}); await tools.bash({command:"ls"})')).toBe("Shell ls ×2");
	expect(titleHint('tools.grep({ pattern: "foo", path: "src" }); tools["mcp__semble__search"]({ query: `bar` })')).toBe('Search "foo" + mcp__semble__search "bar"');
	expect(titleHint("files.map((p) => tools.read({ path: p }))")).toBe("Read");
	expect(titleHint('tools.bash({ command: "cd x && bun test extensions/tests/codemode-compact.test.ts" })')).toBe("Shell cd x && bun test extensions/t…");
	expect(titleHint('tools.bash({ command: "git st' )).toBe("Shell");
	const many = ["read", "bash", "grep", "write", "fetch_content", "web_search", "mcp__github__get_file_contents", "advisor"].map((t) => `tools.${t}({ path: "/w/some-long-file-name.ts" })`).join(";");
	const hint = titleHint(many)!;
	expect(hint.length).toBeLessThanOrEqual(83);
	expect(hint.endsWith(" +…")).toBe(true);
});

test("call rows, status line, and one output line", () => {
	const { r } = setup();
	const calls = [
		call("read", "ok", '{"path":"/w/a.ts","offset":3}', { durationMs: 80 }),
		call("read", "ok", '{"path":"/w/a.ts","offset":9}', { durationMs: 40 }),
		call("bash", "error", '{"command":"ls\\nwc"}', { error: "/w/b.ts: no such file\nmore" }),
		call("mcp__semble__search", "ok", '{"opts":{"query":"foo"},"repo":"r"}'),
		call("web", "ok", '{"x":1'),
		call("models.classify", "ok", "{}", { cost: 0.002 }),
	];
	expect(strip(r.renderResult!(result("<console_output>\n1\n2\n3", calls), done, theme, ctx()))).toEqual([
		"  ✓ read a.ts ×2 120ms",
		"  ✗ bash ls b.ts: no such file",
		"  ✓ mcp__semble__search foo",
		'  ✓ web {"x":1',
		"  ✓ models.classify",
		"Done · 2.3s · 6 calls · 1 failed · $0.0020",
		"  1 (+2 lines, ctrl+o)",
	]);
});

test("errors show the last script error message", () => {
	const { r } = setup();
	const res = result("Script error:\nprinted by the script\nScript error:\nReferenceError: x is not defined\n    at main", []);
	expect(strip(r.renderResult!(res, done, theme, ctx({ isError: true })))).toEqual(["Failed · 2.3s", "  ReferenceError: x is not defined"]);
});

test("over 8 call rows: running and failed calls stay, one summary row for the rest", () => {
	const { r } = setup();
	const calls = Array.from({ length: 30 }, (_, i) => call(i % 3 ? "bash" : "read", i === 3 ? "error" : i === 29 ? "running" : "ok", `{"command":"c${i}"}`));
	const c = ctx({ durationMs: undefined });
	r.renderCall!({ code: "x" }, theme, c);
	const body = r.renderResult!(result("", calls), { expanded: false, isPartial: true }, theme, c);
	expect(strip(body).slice(0, 8)).toEqual([
		"  … 23 more calls: bash ×16, read ×7 (ctrl+o)",
		"  ✗ read c3",
		"  ✓ read c24",
		"  ✓ bash c25",
		"  ✓ bash c26",
		"  ✓ read c27",
		"  ✓ bash c28",
		"  … bash c29",
	]);
	expect(strip(body)[8]).toMatch(/^Running · \d+ms · 30 calls · 1 failed$/);
	expect(body.render(10).every((l) => visibleWidth(l) <= 10)).toBe(true);
	r.renderResult!(result("", calls), done, theme, { ...c, durationMs: 2300 });
	expect(c.state.interval).toBeUndefined();
});

test("expanded rows use the built-in renderer with their own component slots", () => {
	const { r, seen } = setup();
	const c = ctx();
	const header = r.renderCall!({ code: "x" }, theme, c);
	const body = r.renderResult!(result("ok", []), done, theme, c);
	const e1 = r.renderCall!({ code: "x" }, theme, ctx({ expanded: true, lastComponent: header, state: c.state }));
	const e2 = r.renderResult!(result("ok", []), { expanded: true, isPartial: false }, theme, ctx({ expanded: true, lastComponent: body, state: c.state }));
	expect([strip(e1), strip(e2)]).toEqual([["BASE CALL"], ["BASE RESULT"]]);
	r.renderCall!({ code: "x" }, theme, ctx({ expanded: true, lastComponent: header, state: c.state }));
	expect(seen).toEqual([undefined, undefined, e1]);
});

test("over 7 failed groups: the latest stay", () => {
	const { r } = setup();
	const calls = Array.from({ length: 12 }, (_, i) => call("bash", "error", `{"command":"c${i}"}`));
	expect(strip(r.renderResult!(result("", calls), done, theme, ctx())).slice(0, 8)).toEqual([
		"  … 5 more calls: bash ×5 (ctrl+o)",
		...[5, 6, 7, 8, 9, 10, 11].map((i) => `  ✗ bash c${i}`),
	]);
});

test("cwd is stripped only at the start of a path", () => {
	const { r } = setup();
	const calls = [call("read", "ok", '{"path":"/home/w/a.ts"}'), call("bash", "ok", '{"command":"cat /w/b.ts"}')];
	expect(strip(r.renderResult!(result("", calls), done, theme, ctx())).slice(0, 2)).toEqual(["  ✓ read /home/w/a.ts", "  ✓ bash cat b.ts"]);
});

test("escape sequences, control characters, and tabs are removed from shown text", () => {
	const { r } = setup();
	const calls = [call("bash", "error", '{"command":"\\u001b[31mls\\tx"}', { error: "\x1b]8;;http://x\x07bad\x1b[0m\r\nmore" })];
	expect(strip(r.renderResult!(result("\x1b[1mred\x1b[0m\tx\r\nmore\r\n", calls), done, theme, ctx()))).toEqual([
		"  ✗ bash ls  x bad",
		"Done · 2.3s · 1 call · 1 failed",
		"  red  x (+1 line, ctrl+o)",
	]);
	expect(strip(r.renderCall!({ code: "// \x1b[31mfix\x1b[0m\tit\r\nx" }, theme, ctx()))).toEqual(["codemode · 2 lines  fix  it"]);
});

test("a long first output line is shortened so the hint stays visible", () => {
	const { r } = setup();
	const line = r.renderResult!(result(`${"x".repeat(200)}\nmore`, []), done, theme, ctx()).render(40)[1]!;
	expect(visibleWidth(line)).toBeLessThanOrEqual(40);
	expect(line).toMatch(/\(\+1 line, ctrl\+o\)$/);
});

test("rows are built once and cached per width", () => {
	const { r } = setup();
	const body = r.renderResult!(result("a", [call("read")]), done, theme, ctx());
	expect(body.render(80)).toBe(body.render(80));
});

test("a truncation warning leaves the output preview visible", () => {
	const { r } = setup();
	const res = result("37\nmore", []);
	const warning = "[pi-enhanced-codemode: grep returned truncated input to this script. Check completeness before relying on its result.]";
	res.content.unshift({ type: "text", text: warning });
	expect(strip(r.renderResult!(res, done, theme, ctx()))).toEqual([
		"Done · 2.3s",
		"  " + warning,
		"  37 (+1 line, ctrl+o)",
	]);
});
