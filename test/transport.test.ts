import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, isBashToolResult, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import extension from "../src/extension.ts";

const textOf = (message: any): string => (typeof message.content === "string" ? message.content : message.content.map((b: any) => b.text ?? "").join("\n"));
const results = (messages: any[]) => messages.filter((m) => m.role === "toolResult").map(textOf);
const rows = (lines: number) => Array.from({ length: lines }, (_, i) => "big line " + i + " " + "x".repeat(60)).join("\n");

async function start() {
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
			createCodemodeExtension(),
			extension,
			(pi) => {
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
		tools: ["read", "bash", "codemode", "read_text", "read_page"],
		sessionManager: sm,
		settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, codemode: { mode: "only" } }),
	});
	/** Tool results of each request after the first, as the provider received them. */
	const seen: string[][] = [];
	const after = (answer: () => any) => (context: any) => {
		seen.push(results(context.messages));
		return answer();
	};
	const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
	return { dir, bashFiles, faux, session, seen, after, call };
}

describe("in a pi agent session", () => {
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
			expect(seen[0][0]).toContain("bash returned truncated input");
			expect(seen[1][1]).toContain("[3,false]");
			expect(seen[1][1]).not.toContain("returned truncated input");
		} finally {
			session.dispose();
			for (const path of bashFiles) rmSync(path, { force: true });
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
