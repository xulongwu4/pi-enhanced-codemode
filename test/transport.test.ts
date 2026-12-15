import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, type ExtensionAPI, isBashToolResult, ModelRuntime, SessionManager, SettingsManager, VERSION } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import extension from "../src/extension.ts";

const textOf = (message: any): string => (typeof message.content === "string" ? message.content : message.content.map((b: any) => b.text ?? "").join("\n"));
const results = (messages: any[]) => messages.filter((m) => m.role === "toolResult").map(textOf);
const rows = (lines: number) => Array.from({ length: lines }, (_, i) => "big line " + i + " " + "x".repeat(60)).join("\n");

type Options = { block?: boolean; compact?: boolean; mode?: "on" | "only"; sdkMode?: "on" | "only"; forced?: boolean; guardFirst?: boolean; catalog?: object };

async function start(options: Options = {}) {
	const prompts: string[] = [];
	let api: ExtensionAPI;
	const codemode = createCodemodeExtension({ mode: options.sdkMode });
	const dir = mkdtempSync(join(tmpdir(), "codemode-guard-test-"));
	const bashFiles: string[] = [];
	const faux = fauxProvider();
	const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json"), refreshOnCreate: false });
	modelRuntime.registerNativeProvider(faux.provider);
	const resourceLoader = new DefaultResourceLoader({
		cwd: dir,
		agentDir: dir,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: [
			(pi) => {
				if (options.forced) pi.on("before_agent_start", ({ systemPromptOptions }) => {
					systemPromptOptions.forceSystemPrompt = "Custom prompt";
				});
			},
			...(options.guardFirst ? [extension, codemode] : [codemode, extension]),
			(pi) => {
				api = pi;
				pi.registerTool({
					name: "model_tool", label: "Model", description: "Model only", exposure: "model-only",
					parameters: Type.Object({}),
					async execute() { return { content: [{ type: "text", text: "model succeeded" }], details: {} }; },
				});
				pi.on("before_agent_start", (event) => { prompts.push(event.systemPrompt); });
				pi.on("tool_result", (event) => {
					if (isBashToolResult(event) && event.details?.fullOutputPath) bashFiles.push(event.details.fullOutputPath);
				});
			},
		],
	});
	await resourceLoader.reload();
	const sm = SessionManager.inMemory(dir);
	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		model: faux.getModel(),
		thinkingLevel: "off",
		modelRuntime,
		resourceLoader,
		tools: ["read", "bash", "codemode", "read_text", "read_page", "model_tool", "example_status"],
		sessionManager: sm,
		settingsManager: SettingsManager.inMemory({
			compaction: { enabled: false }, retry: { enabled: false }, codemode: { mode: options.mode ?? "only" },
			...(options.block === undefined && options.compact === undefined && options.catalog === undefined ? {} : {
				enhancedCodemode: { blockHiddenDirectCalls: options.block, compactRendering: options.compact, catalog: options.catalog },
			}),
		}),
	});
	/** Tool results of each request after the first, as the provider received them. */
	const seen: string[][] = [];
	const after = (answer: () => any) => (context: any) => {
		seen.push(results(context.messages));
		return answer();
	};
	const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
	return { dir, bashFiles, faux, session, seen, after, call, prompts, api: api! };
}

describe("in a pi agent session", () => {
	test.skipIf(VERSION.startsWith("1.8."))("selective catalog follows the SDK loadout without changing discovery or history", async () => {
		const { dir, session, faux, call } = await start({ guardFirst: true, catalog: { tools: { bash: { mode: "native" } } } });
		try {
			const sections: string[][] = [];
			const capture = (ctx: any) => {
				sections.push(ctx.messages.flatMap((m: any) => m.role === "system" && m.sections?.codemode ? [m.sections.codemode] : []));
				return fauxAssistantMessage("done");
			};
			faux.setResponses([capture, capture, capture, call("codemode", { code: 'return (await api("read")).includes("path")' }), capture]);
			await session.bindExtensions({});
			await session.prompt("initial");
			const names = session.getActiveToolNames();
			session.setActiveToolsByName(names.filter(name => name !== "read"));
			await session.prompt("removed");
			session.setActiveToolsByName(names);
			await session.prompt("restored");
			await session.prompt("discover");
			expect(sections).toHaveLength(4);
			const [first] = sections[0];
			const stored = session.messages.flatMap(m => m.role === "system" && m.sections?.codemode ? [m.sections.codemode] : []);
			expect(stored[0]).toContain("declare const tools: { read(");
			expect(first).toContain("\n### `read`\n");
			expect(first).not.toContain("declare const tools: { read(");
			expect(first).toContain("declare const tools: { bash(");
			expect(first).toContain("read_page");
			expect(sections[1][0]).toBe(first);
			expect(sections[1].at(-1)).not.toContain("### `read`");
			expect(sections[2].at(-1)).toBe(first);
			expect(sections[3]).toEqual(sections[2]);
			expect(results(session.messages)).toContainEqual(expect.stringContaining("true"));
		} finally {
			session.dispose();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test.skipIf(VERSION.startsWith("1.8."))("a new namespace is discoverable without repeating direct declarations", async () => {
		const { dir, session, faux, api, call } = await start({ guardFirst: true, catalog: { splitNamespaces: true } });
		try {
			const snapshots: any[][] = [];
			const capture = (ctx: any) => {
				snapshots.push(ctx.messages.filter((m: any) => m.role === "system").map((m: any) => m.sections));
				return fauxAssistantMessage("done");
			};
			faux.setResponses([capture, call("codemode", { code: 'return [await api("example"), await tools.example_status({})]' }), capture]);
			await session.bindExtensions({});
			await session.prompt("initial");
			api.registerTool({
				name: "example_status", label: "Status", description: "Check status.", exposure: "codemode",
				namespace: { name: "example", description: "Example tools." }, parameters: Type.Object({}),
				async execute() { return { content: [{ type: "text", text: "status ok" }], details: {} }; },
			});
			await session.prompt("discover");
			expect(snapshots[1][0]).toEqual(snapshots[0][0]);
			expect(snapshots[1][0].codemode).toContain("### `read`");
			expect(snapshots[1].at(-1).codemode).toBeUndefined();
			expect(snapshots[1].at(-1).enhanced_codemode_namespaces).toContain("- example: Example tools.");
			expect(results(session.messages).join(" ")).toContain("example_status");
			expect(results(session.messages).join(" ")).toContain("status ok");
			expect(session.messages.some(m => m.role === "system" && m.sections?.codemode?.includes("- example: Example tools."))).toBe(true);
		} finally {
			session.dispose();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a forced system prompt stays intact with catalog formatting enabled", async () => {
		const { dir, session, faux } = await start({ forced: true, catalog: {} });
		try {
			let head: any;
			faux.setResponses([(ctx: any) => {
				head = ctx.messages[0];
				return fauxAssistantMessage("done");
			}]);
			await session.bindExtensions({});
			await session.prompt("forced");
			expect(head.content).toBe("Custom prompt");
			expect(head.sections?.codemode).toBeUndefined();
		} finally {
			session.dispose();
			rmSync(dir, { recursive: true, force: true });
		}
	});
	for (const [name, options, blocked] of [
		["default leaves hidden calls alone", {}, false],
		["opt-in blocks hidden calls", { block: true }, true],
		["compact rendering alone does not block calls", { compact: true }, false],
		["both enhancements work together", { block: true, compact: true }, true],
		["opt-in works before the codemode extension", { block: true, guardFirst: true }, true],
		["SDK can expose a tool hidden by settings", { block: true, sdkMode: "on" }, false],
		["SDK can hide a tool despite settings", { block: true, mode: "on", sdkMode: "only", forced: true }, true],
	] as const) {
		test(name, async () => {
			const { dir, faux, session, seen, after, call, prompts } = await start(options);
			try {
				const base = { renderCall: () => { throw Error("not rendered"); }, renderResult: () => { throw Error("not rendered"); } };
				const renderer = session.extensionRunner.resolveToolRenderers("codemode", () => base);
				expect(renderer?.renderCall !== base.renderCall).toBe("compact" in options && options.compact);
				writeFileSync(join(dir, "note"), "read succeeded");
				faux.setResponses([
					call("read", { path: "note" }),
					call("codemode", { code: 'return await tools.read({ path: "note" })' }),
					call("model_tool", {}),
					after(() => fauxAssistantMessage("done")),
				]);
				await session.prompt("go");
				expect(seen[0][0]).toContain(blocked ? 'tools["read"]' : "read succeeded");
				expect(seen[0][1]).toContain("read succeeded");
				expect(seen[0][2]).toContain("model succeeded");
				expect(prompts[0].includes("Call catalog tools inside codemode")).toBe(blocked);
				if ("forced" in options) expect(prompts[0]).toStartWith("Custom prompt");
			} finally {
				session.dispose();
				rmSync(dir, { recursive: true, force: true });
			}
		});
	}

	for (const removed of ["codemode", "bash"]) {
		test(`allows direct calls after ${removed} is deactivated mid-run`, async () => {
			const { dir, faux, session, seen, after, call, prompts, api } = await start({ block: true });
			try {
				writeFileSync(join(dir, "note"), "read succeeded");
				faux.setResponses([
					call("read", { path: "note" }),
					after(() => {
						api.setActiveTools(api.getActiveTools().filter(name => name !== removed));
						return call("read", { path: "note" });
					}),
					after(() => fauxAssistantMessage("done")),
				]);
				await session.prompt("go");
				expect(seen[1][0]).toContain('tools["read"]');
				expect(seen[1][1]).toContain("read succeeded");

				faux.setResponses([call("read", { path: "note" }), after(() => fauxAssistantMessage("done"))]);
				await session.prompt("next run");
				expect(seen[2].at(-1)).toContain(removed === "codemode" ? "read succeeded" : 'tools["read"]');
				expect(prompts[1].includes("Call catalog tools inside codemode")).toBe(removed !== "codemode");
			} finally {
				session.dispose();
				rmSync(dir, { recursive: true, force: true });
			}
		});
	}

	test("codemode rejects a partial read but lets the helpers retrieve every page", async () => {
		const { dir, faux, session, seen, after, call } = await start();
		const source = rows(1500);
		try {
			writeFileSync(join(dir, "log.txt"), source);
			const code = `
				const args = { path: "log.txt" };
				try {
					await tools.read(args);
					return "continued after a partial read";
				} catch (error) {
					if (!String(error).includes("[READ_INCOMPLETE]")) throw error;
				}
				const full = await tools.read_text(args);
				let offset = 1, joined = "";
				do {
					const page = await tools.read_page({ ...args, offset });
					joined += page.text;
					offset = page.nextOffset;
				} while (offset !== null);
				return full === joined ? "complete: " + full.length : "pages differ";
			`;
			faux.setResponses([call("codemode", { code }), after(() => fauxAssistantMessage("done"))]);
			await session.prompt("go");
			expect(seen[0][0]).toContain("complete: " + source.length);
		} finally {
			session.dispose();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("codemode warns on a failed command's truncated input but not a display-only cut", async () => {
		const { dir, bashFiles, faux, session, seen, after, call } = await start();
		try {
			const command = (bytes: number) => call("codemode", {
				code: `const r = await tools.bash({ command: "printf '%0${bytes}d' 0; exit 3" }); return [r.exit_code, r.truncated];`,
			});
			faux.setResponses([command(1024 * 1024 + 1), after(() => command(60_000)), after(() => fauxAssistantMessage("done"))]);
			await session.prompt("go");
			expect(seen[0][0]).toContain("[3,true]");
			expect(seen[0][0]).toStartWith("[pi-enhanced-codemode: bash returned truncated input");
			expect(seen[1][1]).toContain("[3,false]");
			expect(seen[1][1]).not.toContain("returned truncated input");
		} finally {
			session.dispose();
			for (const path of bashFiles) rmSync(path, { force: true });
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
