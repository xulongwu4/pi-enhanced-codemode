import type { ExtensionAPI, ExtensionToolContext, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { registerRouting } from "./routing.ts";
import { registerCatalog } from "./catalog.ts";
import registerCompact from "./compact.ts";

const MAX_BYTES = 1024 * 1024;
const MAX_PAGES = 128;
const OVER_BUDGET = "Complete read exceeds 1 MiB or 128 pages. Use read_page instead.";
const LINE_TOO_LONG = "[READ_LINE_TOO_LONG] A line exceeds the read limit, even for read_page. Narrowing the range helps only if it excludes that line. To process the line, use a shell command.";

function textOf(content: ToolResultEvent["content"]): string {
	return content.map((block) => block.type === "text" ? block.text : "").join("\n");
}

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** A rejected Hashline page can tell us how many complete rows fit, not a reusable page size. */
function anchoredRetry(data: Record<string, unknown>, cut: Record<string, unknown>) {
	const { startLine, nextOffset, totalLines, lines, text } = data;
	if (data.kind !== "read" || data.ok !== true || data.truncated !== true) return;
	if (data.blockedByLongLine !== false || data.hadUtf8DecodeErrors !== false || cut.lastLinePartial) return;
	if (typeof text !== "string" || !Array.isArray(lines) || !lines.length) return;
	if (typeof startLine !== "number" || !Number.isSafeInteger(startLine) || startLine < 1) return;
	if (nextOffset !== startLine + lines.length || !Number.isSafeInteger(nextOffset)) return;
	if (totalLines !== undefined && (typeof totalLines !== "number" || !Number.isSafeInteger(totalLines) || nextOffset > totalLines)) return;
	if (cut.outputLines !== undefined && cut.outputLines !== lines.length) return;

	const rows = text.split("\n");
	if (rows.length !== lines.length) return;
	for (let i = 0; i < rows.length; i++) {
		const row = record(lines[i]);
		if (row.line !== startLine + i || row.text !== rows[i] || typeof row.anchor !== "string" || !row.anchor) return;
	}

	const total = totalLines === undefined ? "" : " of " + totalLines;
	return `Only lines ${startLine}-${nextOffset - 1}${total} fit. If unchanged, retry with anchors: true, the original offset (keep any anchor) and limit: ${lines.length}. ` +
		"Follow each successful read's nextOffset for the remaining range. Later pages may fit fewer rows.";
}

/** Only the immediate caller sees a nested result. Never mistake a bash display cut for a cut in the script's data. */
function checkNestedResult(event: ToolResultEvent, warnings: Set<string>) {
	// Pi resolves structured command and MCP results even when the tool reported an error.
	if (event.isError && (event.toolName === "read" || event.structuredContent === undefined)) return;
	const data = record(event.structuredContent);
	const details = record(event.details);
	const cut = record(details.truncation);
	const truncated = data.truncated === true || cut.truncated === true;
	if (event.toolName === "read") {
		// Hashline's plain-text notice can refer to a line beyond the truncated page.
		const skipped = data.blockedByLongLine || cut.firstLineExceedsLimit ||
			(!cut.truncated && details.metrics && typeof event.structuredContent === "string" &&
				/\n\n\[Lines? [^\n]+; content not shown\. Inspect with bash:/.test(textOf(event.content)));
		if (!truncated && !skipped && !cut.lastLinePartial) return;
		let message = LINE_TOO_LONG;
		if (!skipped) {
			let hint = anchoredRetry(data, cut);
			if (!hint && (details.metrics || data.nextOffset !== undefined)) {
				hint = "For editable anchors, retry read with anchors: true, the same offset and a smaller limit. Use grep if it returns editable anchors.";
			}
			message = "[READ_INCOMPLETE] read would be incomplete; no text returned. " +
				(hint ? hint + " " : "") + "Use read_text for the whole file or read_page for exact pages.";
		}
		// Replacing content without structuredContent makes pi reject the script's await instead of resolving to a prefix.
		return { isError: true, content: [{ type: "text" as const, text: message }] };
	}

	// Bash and PowerShell can return a complete script value alongside a shortened display.
	// Pi wraps MCP servers' structured payloads inside the CallToolResult.
	const payload = event.toolName.startsWith("mcp__") ? record(data.structuredContent) : data;
	const shortened = typeof payload.truncated === "boolean" ? payload.truncated : truncated;
	if (shortened || details.matchLimitReached || details.linesTruncated || details.entryLimitReached || details.resultLimitReached) {
		warnings.add(event.toolName);
	}
}

type Page = { text: string; nextOffset: number | null };

/** Ask the active tool through Pi. Only Hashline accepts a limit without appending a notice to the returned string. */
async function readPage(
	ctx: ExtensionToolContext, path: string, offset: number, signal: AbortSignal | undefined,
	{ limit, complete }: { limit?: number; complete?: boolean },
): Promise<Page> {
	const read = ctx.tools.find((t) => t.name === "read");
	const anchors = record(record(read?.parameters).properties).anchors !== undefined;
	const args = anchors ? { path, offset, anchors: true, limit } : { path, offset };
	const { result, isError } = await ctx.executeTool("read", args, { signal });
	if (isError) throw new Error(textOf(result.content) || "read failed");
	const value = result.structuredContent;
	const cut = record(result.details?.truncation);
	const data = record(value);
	if (cut.firstLineExceedsLimit || cut.lastLinePartial || data.blockedByLongLine) throw new Error(LINE_TOO_LONG);
	if (data.hadUtf8DecodeErrors) throw new Error("read reported invalid UTF-8.");

	if (complete && offset === 1 && cut.truncated) {
		// Pi counts the requested text. Hashline counts its rendered anchors too, so only trust its line count.
		const lines = anchors ? data.totalLines : cut.totalLines;
		const tooManyPages = typeof lines === "number" && typeof cut.maxLines === "number" && cut.maxLines > 0 && lines > MAX_PAGES * cut.maxLines;
		const tooManyBytes = !anchors && typeof value === "string" && typeof cut.totalBytes === "number" && cut.totalBytes > MAX_BYTES;
		if (tooManyPages || tooManyBytes) throw new Error(OVER_BUDGET);
	}

	let text: string;
	let nextOffset: number | null = null;
	if (data.kind === "read" && data.ok === true && typeof data.text === "string") {
		text = data.text;
		// Hashline serves one editable row for an empty file but reports zero source lines.
		if (offset === 1 && data.startLine === 1 && data.totalLines === 0 && !text && data.nextOffset === null && !data.truncated) {
			return { text, nextOffset: null };
		}
		const end = offset + text.split("\n").length;
		if (data.startLine !== offset || typeof data.totalLines !== "number" || offset > data.totalLines || end > data.totalLines + 1) {
			throw new Error("Inconsistent read range.");
		}
		nextOffset = end <= data.totalLines ? end : null;
		if (data.nextOffset !== nextOffset || (data.truncated && nextOffset === null)) throw new Error("Incomplete read page.");
	} else if (!anchors && typeof value === "string") {
		text = value;
		if (cut.truncated) {
			// Only accept the prefix if it still matches the post-hook result. Never recover text a hook removed.
			if (typeof cut.content !== "string" || !text.startsWith(cut.content + "\n\n[Showing lines ") ||
				cut.outputLines !== cut.content.split("\n").length) throw new Error("Missing read continuation.");
			text = cut.content;
			nextOffset = offset + cut.outputLines;
		}
	} else {
		throw new Error("Expected text from Pi or Hashline read.");
	}
	const lines = text.split("\n");
	if (limit !== undefined && lines.length > limit) {
		text = lines.slice(0, limit).join("\n");
		nextOffset = offset + limit;
	}
	// Keep the separator on the preceding page so concatenation also works for blank lines and CRLF.
	return { text: nextOffset === null ? text : text + "\n", nextOffset };
}

function registerReads(pi: ExtensionAPI) {
	const path = Type.String();
	const line = Type.Integer({ minimum: 1 });
	pi.registerTool({
		name: "read_page",
		label: "Read text page",
		exposure: "codemode",
		annotations: { readOnlyHint: true },
		reachesTools: () => ["read"],
		description: "Read up to one text page from a 1-based line offset. Concatenate text without separators; pass nextOffset as offset until null.",
		parameters: Type.Object({ path, offset: Type.Optional(line), limit: Type.Optional(line) }),
		outputSchema: Type.Object({ text: Type.String(), nextOffset: Type.Union([line, Type.Null()]) }),
		async execute(_id, { path, offset = 1, limit }, signal, _update, ctx) {
			const page = await readPage(ctx, path, offset, signal, { limit });
			return { content: [{ type: "text", text: "Read one page of " + path }], structuredContent: page, details: {} };
		},
	});
	pi.registerTool({
		name: "read_text",
		label: "Read complete text",
		exposure: "codemode",
		annotations: { readOnlyHint: true },
		reachesTools: () => ["read"],
		description: "Return the active read tool's complete text or throw (1 MiB, 128 pages). Use read_page for larger files.",
		parameters: Type.Object({ path }),
		outputSchema: Type.String(),
		async execute(_id, { path }, signal, _update, ctx) {
			const parts: string[] = [];
			let bytes = 0;
			let offset = 1;
			while (parts.length < MAX_PAGES) {
				signal?.throwIfAborted();
				const page = await readPage(ctx, path, offset, signal, { complete: true });
				bytes += Buffer.byteLength(page.text);
				if (bytes > MAX_BYTES) break;
				parts.push(page.text);
				if (page.nextOffset === null) {
					return { content: [{ type: "text", text: "Read " + bytes + " bytes from " + path }], structuredContent: parts.join(""), details: {} };
				}
				offset = page.nextOffset;
			}
			throw new Error(OVER_BUDGET);
		},
	});
}

export default function (pi: ExtensionAPI) {
	registerRouting(pi);
	registerCatalog(pi);
	registerCompact(pi);
	registerReads(pi);
	const scripts = new Map<string, Set<string>>();
	pi.on("turn_start", () => scripts.clear());
	pi.on("session_shutdown", () => scripts.clear());
	pi.on("tool_call", (event) => {
		if (event.toolName === "codemode") scripts.set(event.toolCallId, new Set());
	});
	pi.on("tool_result", (event) => {
		// A helper's internal reads belong to the helper, not its enclosing script.
		if (event.parentToolCallId) {
			const parent = scripts.get(event.parentToolCallId);
			return parent && checkNestedResult(event, parent);
		}
		const warnings = scripts.get(event.toolCallId);
		if (!warnings) return;
		scripts.delete(event.toolCallId);
		if (!warnings.size) return;

		// Keep any other extension's trailing metadata last, and preserve the script value.
		const text = "[pi-enhanced-codemode: " + [...warnings].join(", ") + " returned truncated input to this script. Check completeness before relying on its result.]";
		return { content: [{ type: "text" as const, text }, ...event.content], structuredContent: event.structuredContent };
	});
}
