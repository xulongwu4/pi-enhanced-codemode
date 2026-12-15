import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const rule = "Call catalog tools inside codemode scripts, not directly. Call model-only tools directly.";

type RoutingSettings = { blockHiddenDirectCalls?: boolean };
type Settings = { "pi-enhanced-codemode"?: RoutingSettings; "pi-codemode-guard"?: RoutingSettings };

export function registerRouting(pi: ExtensionAPI) {
	let snapshot: { hidden: Set<string>; active: Set<string> } | undefined;

	pi.on("before_agent_start", ({ systemPromptOptions }) => {
		snapshot = undefined;
		const settings = pi.getSettings() as Settings;
		const block = settings["pi-enhanced-codemode"]?.blockHiddenDirectCalls ?? settings["pi-codemode-guard"]?.blockHiddenDirectCalls;
		if (block !== true) return;

		// SDK overrides can make the effective declarations differ from codemode.mode.
		const hidden = new Set(systemPromptOptions.hiddenTools);
		const active = new Set(systemPromptOptions.selectedTools);
		if (!hidden.size || !active.has("codemode")) return;
		snapshot = { hidden, active };

		if (systemPromptOptions.forceSystemPrompt !== undefined) {
			systemPromptOptions.forceSystemPrompt += "\n\n" + rule;
		} else {
			systemPromptOptions.sections.codemode_routing = rule;
		}
	});

	pi.on("tool_call", ({ toolName, parentToolCallId }) => {
		if (parentToolCallId !== undefined || toolName === "codemode" || !snapshot?.hidden.has(toolName)) return;
		// A changed tool selection invalidates the routing decision until the next run.
		const { active } = snapshot;
		const current = pi.getActiveTools();
		if (current.length !== active.size || current.some(name => !active.has(name))) {
			snapshot = undefined;
			return;
		}
		return { block: true, reason: `Call tools[${JSON.stringify(toolName)}](args) inside codemode instead.` };
	});
}
