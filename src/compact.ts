import type { CodemodeToolDetails, ExtensionAPI, Theme, ThemeColor, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

// Collapsed codemode rows: a headline (the leading comment, else a title from the tool calls, else the first line), up to 8 call rows
// (repeats merged, running/failed kept, one `… N more calls: bash ×4` row for the rest), a status line, and the
// first output line. Expanded rows (Ctrl+O) use the built-in renderer; its components live in their own state
// slots, and the timer shares its state keys, so a row toggled while running keeps one clock.
type Context = Parameters<NonNullable<ToolRenderers["renderResult"]>>[3];
type Call = CodemodeToolDetails["calls"][number];
type State = { startedAt?: number; endedAt?: number; interval?: ReturnType<typeof setInterval>; call?: Component; result?: Component };
type Row = string | ((width: number) => string);
type Group = { name: string; detail: string; status: Call["status"]; error?: string; n: number; ms?: number };

const MAX_ROWS = 8;
const ARG_KEYS = ["path", "file", "file_path", "command", "query", "pattern", "url"];
const SCRIPT_HEADER = /^Script (?:completed|failed)\r?\nWall time [\d.]+ seconds\r?\nOutput:\r?\n$/;
const MARKER = /^(?:==> text \d+\/\d+ <==|<\/?console_output>)$/;
const ICONS: Record<Call["status"], [ThemeColor, string]> = { running: ["warning", "…"], ok: ["success", "✓"], error: ["error", "✗"], cancelled: ["muted", "⊘"] };
const lines = (rows: Row[]): Component => {
	let width = -1, out: string[] = [];
	const render = (w: number) => (w === width ? out : ((width = w), (out = rows.map((l) => truncateToWidth(typeof l === "string" ? l : l(w), w, "…")))));
	return { render, invalidate: () => void (width = -1) };
};
// Script output, errors, and arguments reach the terminal: drop escape sequences and control characters, expand tabs.
const clean = (s: string) => s.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?)/g, "").replace(/\t/g, "  ").replace(/[\x00-\x1f\x7f]/g, "");
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const duration = (ms: number) => (ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`);
const first = (v: unknown) => (typeof v === "string" && v ? clean(v.split("\n")[0]!) : undefined);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const LABELS: Record<string, string> = { bash: "Shell", read: "Read", write: "Write", edit: "Edit", replace: "Edit", replace_match: "Edit", insert: "Edit",
	move: "Edit", copy: "Edit", grep: "Search", find: "Search", ffgrep: "Search", fffind: "Search", web_search: "Web", fetch_content: "Fetch" };
const TOOL_CALL = /\btools(?:\.(\w+)|\[\s*(["'`])(\w+)\2\s*\])\s*\(/g;
const ARG = new RegExp(`\\b(${ARG_KEYS.join("|")})\\s*:\\s*(["'\`])((?:\\\\.|(?!\\2)[^\\\\])*)\\2`);

/** The argument that best identifies a call: a path, command, or query up to 3 levels deep; else the raw JSON. */
export function callDetail(args: string): string {
	const find = (v: unknown, depth: number): string | undefined => {
		if (typeof v !== "object" || v === null) return undefined;
		const rec = v as Record<string, unknown>;
		return ARG_KEYS.map((k) => first(rec[k])).find(Boolean) ?? (depth > 1 ? Object.values(rec).map((x) => find(x, depth - 1)).find(Boolean) : undefined);
	};
	try {
		return find(JSON.parse(args), 3) ?? (args === "{}" ? "" : clean(args));
	} catch {
		return clean(args); // Pi truncates long argument JSON.
	}
}

/** A title from the script's tool calls, e.g. `Read a.ts +2 + Shell git status`; undefined without calls. */
export function titleHint(code: string): string | undefined {
	const byLabel = new Map<string, string[]>();
	const calls = [...code.matchAll(TOOL_CALL)];
	calls.forEach((m, i) => {
		const name = m[1] ?? m[3]!, label = LABELS[name] ?? name;
		const [, key, , value] = ARG.exec(code.slice(m.index! + m[0].length, calls[i + 1]?.index).slice(0, 400)) ?? [];
		const v = value === undefined ? "" : first(value) ?? "";
		const target = !v ? "" : /path|file/.test(key!) ? v.replace(/\/+$/, "").split("/").at(-1)! : key === "command" ? clip(v, 30) : `"${clip(v, 30)}"`;
		byLabel.set(label, [...(byLabel.get(label) ?? []), target]);
	});
	let out = "";
	for (const [label, targets] of byLabel) {
		const distinct = [...new Set(targets.filter(Boolean))];
		const seg = label + (distinct[0] ? ` ${distinct[0]}` : "") + (distinct.length > 1 ? ` +${distinct.length - 1}` : targets.length > 1 ? ` ×${targets.length}` : "");
		if (out && out.length + 3 + seg.length > 80) return `${out} +…`;
		out = out ? `${out} + ${seg}` : clip(seg, 80);
	}
	return out || undefined;
}

export function headline(code: string, theme: Theme): string {
	const title = theme.fg("toolTitle", theme.bold("codemode"));
	const all = code.replace(/\r/g, "").trimEnd().split("\n");
	const count = code.trim() ? theme.fg("dim", ` · ${plural(all.length, "line")}`) : "";
	// Skip blank lines, `// @options`, and bare comment delimiters (`/**`, `*`, `*/`, `//`).
	const line = all.map((l) => clean(l).trim()).find((l) => l && !l.startsWith("// @options") && !/^(?:\/\/+|\/\*+|\*+\/?)$/.test(l));
	const prose = (line && /^(?:\/\/+|\/\*+|\*+)\s*(.*?)\s*(?:\*+\/.*)?$/.exec(line)?.[1]) || titleHint(code);
	return prose ? `${title}${count}  ${theme.fg("text", prose)}` : line ? `${title}${count}  ${theme.fg("muted", line)}` : title + count;
}

function callRows(calls: readonly Call[], theme: Theme, cwd: string, key: string): string[] {
	const at = cwd && new RegExp(`(^|[^\\w./-])${cwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`, "g");
	const rel = (s: string) => (at ? s.replace(at, "$1") : s);
	const groups: Group[] = [];
	for (const c of calls) {
		const g = { name: c.name, detail: rel(callDetail(c.args)), status: c.status, error: c.status === "error" ? first(c.error) && rel(first(c.error)!) : undefined };
		const last = groups.at(-1);
		if (last && last.name === g.name && last.detail === g.detail && last.status === g.status && last.error === g.error) {
			last.n++;
			if (c.durationMs !== undefined) last.ms = (last.ms ?? 0) + c.durationMs;
		} else groups.push({ ...g, n: 1, ms: c.durationMs });
	}
	// Over budget: the latest running, then the latest failed/cancelled, then the latest ok groups; one row stands in for the rest.
	const all = groups.map((_, i) => i);
	const by = (f: (s: Call["status"]) => boolean) => all.filter((i) => f(groups[i]!.status));
	const running = by((s) => s === "running").slice(1 - MAX_ROWS), failed = by((s) => s === "error" || s === "cancelled");
	const notable = [...running, ...failed.slice(failed.length - (MAX_ROWS - 1 - running.length))];
	const ok = by((s) => s === "ok");
	const keep = new Set(groups.length <= MAX_ROWS ? all : [...notable, ...ok.slice(ok.length - (MAX_ROWS - 1 - notable.length))]);
	const perTool = new Map<string, number>();
	for (const [i, g] of groups.entries()) if (!keep.has(i)) perTool.set(g.name, (perTool.get(g.name) ?? 0) + g.n);
	const hidden = [...perTool.values()].reduce((a, b) => a + b, 0);
	const tools = [...perTool].sort((a, b) => b[1] - a[1]);
	const names = tools.slice(0, 3).map(([n, k]) => (k > 1 ? `${n} ×${k}` : n)).concat(tools.length > 3 ? ["…"] : []);
	const firstHidden = all.find((i) => !keep.has(i));
	return groups.flatMap((g, i) => {
		if (!keep.has(i)) return i === firstHidden ? [`  ${theme.fg("dim", `… ${hidden} more ${hidden === 1 ? "call" : "calls"}: ${names.join(", ")} (${key})`)}`] : [];
		const [color, icon] = ICONS[g.status];
		return [`  ${theme.fg(color, icon)} ${theme.fg("toolTitle", g.name)}${g.detail ? ` ${theme.fg("muted", g.detail)}` : ""}`
			+ (g.n > 1 ? theme.fg("dim", ` ×${g.n}`) : "") + (g.ms !== undefined && g.ms >= 100 ? theme.fg("dim", ` ${duration(g.ms)}`) : "")
			+ (g.error ? ` ${theme.fg("error", g.error)}` : "")];
	});
}

function statusLine(calls: readonly Call[], partial: boolean, isError: boolean, elapsed: string, theme: Theme): string {
	const failed = calls.filter((c) => c.status === "error").length, cancelled = calls.filter((c) => c.status === "cancelled").length;
	const usd = calls.reduce((sum, c) => sum + (c.cost ?? 0), 0);
	const [color, label]: [ThemeColor, string] = partial ? ["warning", "Running"] : isError ? ["error", "Failed"] : [failed || cancelled ? "warning" : "success", "Done"];
	const rest = [elapsed, calls.length && plural(calls.length, "call"), failed && `${failed} failed`, cancelled && `${cancelled} cancelled`,
		usd > 0 && `$${usd >= 0.01 ? usd.toFixed(2) : usd.toPrecision(2)}`].filter(Boolean).join(" · ");
	return theme.fg(color, label) + (rest ? theme.fg("dim", ` · ${rest}`) : "");
}

function outputLine(content: readonly { type: string; text?: string }[], context: Context, theme: Theme): Row[] {
	const [head, ...rest] = content;
	const out = (head?.type === "text" && SCRIPT_HEADER.test(head.text ?? "") ? rest : content)
		.flatMap((b) => (b.type === "text" ? (b.text ?? "").split("\n") : ["[image]"]))
		.map((l) => clean(l).trim()).filter((l) => l && !MARKER.test(l));
	if (context.isError) {
		const at = out.lastIndexOf("Script error:");
		return [`  ${theme.fg("error", (at >= 0 ? out[at + 1] : out[0]) ?? "Failed")}`];
	}
	if (!out.length) return [];
	const more = out.length > 1 ? theme.fg("dim", ` (+${plural(out.length - 1, "line")}, ${context.keyText("app.tools.expand")})`) : "";
	// Shorten the first line on its own so the hint stays visible.
	return [(w) => `  ${theme.fg("toolOutput", truncateToWidth(out[0]!, Math.max(1, w - 2 - visibleWidth(more)), "…"))}${more}`];
}

export function compactRenderers(base: ToolRenderers): ToolRenderers {
	return {
		...base,
		renderCall(args, theme, context) {
			const state = context.state as State;
			if (context.expanded) return (state.call = base.renderCall!(args, theme, { ...context, lastComponent: state.call }));
			if (context.executionStarted && state.startedAt === undefined) (state.startedAt = Date.now()), (state.endedAt = undefined);
			const code = (args as { code?: unknown } | undefined)?.code;
			return lines([headline(typeof code === "string" ? code : "", theme)]);
		},
		renderResult(result, options, theme, context) {
			const state = context.state as State;
			if (options.expanded) return (state.result = base.renderResult!(result, options, theme, { ...context, lastComponent: state.result }));
			const partial = options.isPartial && !context.isError;
			if (partial && state.startedAt !== undefined) state.interval ??= setInterval(() => context.invalidate(), 1000);
			else if (!partial) (state.endedAt ??= Date.now()), clearInterval(state.interval), (state.interval = undefined);
			const ms = !options.isPartial && context.durationMs !== undefined ? context.durationMs
				: state.startedAt !== undefined ? (state.endedAt ?? Date.now()) - state.startedAt : undefined;
			const calls = (result.details as CodemodeToolDetails | undefined)?.calls ?? [];
			const firstBlock = result.content[0];
			const warning = firstBlock?.type === "text" && firstBlock.text.startsWith("[pi-enhanced-codemode: ") ? firstBlock.text : undefined;
			return lines([
				...callRows(calls, theme, context.cwd, context.keyText("app.tools.expand")),
				statusLine(calls, partial, context.isError, ms === undefined ? "" : duration(ms), theme),
				...(warning ? ["  " + theme.fg("warning", clean(warning))] : []),
				...(partial ? [] : outputLine(warning ? result.content.slice(1) : result.content, context, theme)),
			]);
		},
	};
}

export default function registerCompact(pi: ExtensionAPI) {
	pi.registerToolRenderer((name, next) => {
		const base = next();
		if (name !== "codemode" || !base?.renderCall || !base.renderResult) return base;
		const settings = pi.getSettings() as { "pi-enhanced-codemode"?: { compactRendering?: boolean } };
		return settings["pi-enhanced-codemode"]?.compactRendering === true ? compactRenderers(base) : base;
	});
}
