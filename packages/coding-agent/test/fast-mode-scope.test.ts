import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Api, Model, ModelSpec, ProviderSessionState } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { BUILTIN_MODE_SLASH_COMMANDS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-modes";
import { BUILTIN_SLASH_COMMANDS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { parseSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/parse";
import type { SlashCommandRuntime, TuiSlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { withOfficialAnthropicEndpoint } from "./helpers/anthropic-endpoint";

withOfficialAnthropicEndpoint();

describe("/fast argument completion", () => {
	const fast = BUILTIN_SLASH_COMMANDS.find(command => command.name === "fast")!;
	const values = async (prefix: string) =>
		(await fast.getArgumentCompletions!(prefix))?.map(item => item.value) ?? null;

	it("completes the full argument string for providers and status", async () => {
		expect(await values("O")).toEqual(["on ", "off "]);
		expect(await values("subagent ")).toEqual([
			"subagent openai ",
			"subagent anthropic ",
			"subagent google ",
			"subagent status ",
		]);
		expect(await values("SuBaGeNt O")).toEqual(["SuBaGeNt openai "]);
		expect(await values("subagent  ")).toEqual(await values("subagent "));
	});

	it("offers Ultrafast only for OpenAI and stops after terminal arguments", async () => {
		expect(await values("subagent openai ")).toEqual([
			"subagent openai on ",
			"subagent openai ultra ",
			"subagent openai off ",
			"subagent openai reset ",
			"subagent openai status ",
		]);
		expect(await values("SUBAGENT  OPENAI\tU")).toEqual(["SUBAGENT OPENAI ultra "]);
		for (const family of ["anthropic", "google"]) {
			expect(await values(`subagent ${family} `)).toEqual(
				["on", "off", "reset", "status"].map(action => `subagent ${family} ${action} `),
			);
			expect(await values(`subagent ${family} u`)).toBeNull();
		}
		for (const prefix of ["subagent openai reset ", "subagent status ", "subagent devin ", "on "]) {
			expect(await values(prefix)).toBeNull();
		}
	});

	it("shows only the usage for the current stage, including with repeated whitespace", async () => {
		for (const [prefix, hint] of [
			["subagent ", "<openai|anthropic|google|status>"],
			["SUBAGENT  ", "<openai|anthropic|google|status>"],
			["subagent openai ", "<on|ultra|off|reset|status>"],
			["subagent anthropic ", "<on|off|reset|status>"],
			["subagent google ", "<on|off|reset|status>"],
			["subagent o", "penai"],
			["subagent openai u", "ltra"],
		] as const) {
			expect(fast.getInlineHint!(prefix)).toBe(hint);
			expect((await fast.getArgumentCompletions!(prefix))?.[0]?.hint).toBe(hint);
		}
		for (const prefix of [
			"subagent status",
			"subagent status ",
			"subagent openai reset",
			"subagent openai reset ",
			"subagent anthropic u",
			"subagent devin",
			"subagent devin ",
			"subagent openai missing",
		]) {
			expect(fast.getInlineHint!(prefix)).toBeNull();
			expect((await fast.getArgumentCompletions!(prefix))?.[0]?.hint).toBeUndefined();
		}
	});
});

describe("/fast targets the current model's service-tier family", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-fast-mode-scope-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	function bundled(provider: "anthropic" | "openai", modelId: string): Model<Api> {
		const model = getBundledModel(provider, modelId);
		if (!model) {
			throw new Error(`Expected bundled test model ${provider}/${modelId} to exist`);
		}
		return model;
	}

	function createSession(model: Model<Api>): AgentSession {
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		});
		authStorage.keys.setRuntime(model.provider, "token");
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry,
		});
		session.subscribe(() => {});
		return session;
	}

	const claude = bundled("anthropic", "claude-sonnet-4-5");
	const gpt = bundled("openai", "gpt-5.2");
	const free = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	function tierModel(
		spec: Pick<ModelSpec<Api>, "id" | "api" | "provider" | "baseUrl"> &
			Pick<ModelSpec<Api>, "requestModelId" | "priorityLane" | "serviceTiers">,
	) {
		return buildModel({
			name: spec.id,
			input: ["text"],
			cost: free,
			reasoning: true,
			contextWindow: 128_000,
			maxTokens: 64_000,
			...spec,
		});
	}
	const fireworks = tierModel({
		id: "gpt-oss-120b",
		api: "openai-completions",
		provider: "fireworks",
		baseUrl: "https://api.fireworks.ai/inference/v1",
	});
	const relay = tierModel({
		id: "o4-mini",
		api: "openai-responses",
		provider: "custom-relay",
		baseUrl: "https://relay.example/v1",
	});

	it("sets, reports, and resets subagent overrides without changing or persisting the main tiers", async () => {
		const session = createSession(claude);
		session.setFastMode(true);
		const entries = session.sessionManager.getEntries();
		const fast = async (args: string, failed = false) => {
			const output: string[] = [];
			const runtime = {
				session,
				settings: session.settings,
				output: (text: string) => {
					output.push(text);
				},
			} as unknown as SlashCommandRuntime;
			expect(await executeAcpBuiltinSlashCommand(`/fast ${args}`, runtime)).toEqual(
				failed ? { consumed: true, failed: true } : { consumed: true },
			);
			return output.join("\n");
		};

		expect(await fast("SuBaGeNt   OPENAI\t Ultra")).toContain("Applies only to newly spawned subagents.");
		expect(await fast("subagent anthropic on")).toContain("anthropic: on");
		const spawnSnapshot = session.subagentServiceTierOverride;
		expect(await fast("subagent anthropic ultra")).toContain("only available for OpenAI");
		expect(session.subagentServiceTierOverride).toBe(spawnSnapshot);
		expect(await fast("subagent anthropic off")).toContain("anthropic: off");
		expect(spawnSnapshot).toEqual({ openai: "ultrafast", anthropic: "priority" });
		expect(session.subagentServiceTierOverride).toEqual({ openai: "ultrafast", anthropic: "none" });

		const summary = await fast("subagent status");
		expect(summary).toContain("openai: override: ultra");
		expect(summary).toContain("anthropic: override: off");
		expect(summary).toContain("google: default (inherit)");
		expect(summary).toContain(". Ultrafast is sent only for supported models.");
		expect(await fast("status")).toBe(`Fast mode is on. ${summary}`);
		expect(await fast("subagent openai status")).not.toContain("anthropic");

		const beforeTransition = session.subagentServiceTierOverride;
		Object.defineProperty(session, "isSessionTransitioning", { configurable: true, value: true });
		try {
			for (const action of ["on", "ultra", "off", "reset"]) {
				expect(await fast(`subagent openai ${action}`)).toBe(
					"Session switch in progress; run /fast subagent again after it finishes.",
				);
				expect(session.subagentServiceTierOverride).toBe(beforeTransition);
			}
			expect(await fast("subagent status")).toBe(summary);
			expect(await fast("subagent openai status")).toContain("openai: override: ultra");
		} finally {
			Reflect.deleteProperty(session, "isSessionTransitioning");
		}

		expect(await fast("subagent anthropic reset extra", true)).toContain("Usage:");
		expect(session.subagentServiceTierOverride?.anthropic).toBe("none");
		await fast("subagent anthropic reset");
		expect(await fast("subagent anthropic status")).toContain("anthropic: default (inherit)");
		await fast("subagent openai reset");
		expect(session.subagentServiceTierOverride).toBeUndefined();
		expect(await fast("status")).toBe("Fast mode is on.");
		expect(session.serviceTierByFamily).toEqual({ anthropic: "priority" });
		expect(session.sessionManager.getEntries()).toEqual(entries);
	});

	it("labels subagent overrides in descending order: ultra, on, off", async () => {
		const session = createSession(claude);
		expect(session.getSubagentFastLabel()).toBeUndefined();
		session.setSubagentServiceTierFamily("openai", "flex");
		expect(session.getSubagentFastLabel()).toBeUndefined();
		session.setSubagentServiceTierFamily("anthropic", "none");
		expect(session.getSubagentFastLabel()).toBeUndefined();
		session.setSubagentServiceTierFamily("openai", undefined);
		expect(session.getSubagentFastLabel()).toBe("off");
		session.setSubagentServiceTierFamily("google", "priority");
		expect(session.getSubagentFastLabel()).toBe("on");
		session.setSubagentServiceTierFamily("openai", "ultrafast");
		expect(session.getSubagentFastLabel()).toBe("ultra");
		session.setSubagentServiceTierFamily("openai", undefined);
		expect(session.getSubagentFastLabel()).toBe("on");
	});

	it("sets a subagent override through the TUI handler", async () => {
		const session = createSession(claude);
		const command = BUILTIN_MODE_SLASH_COMMANDS.find(spec => spec.name === "fast");
		const invocation = parseSlashCommand("/fast subagent   google  on");
		if (!command?.handleTui || !invocation) throw new Error("Expected the /fast TUI handler");
		const replies: string[] = [];
		const invalidated: Array<string | undefined> = [];
		const runtime = {
			draftDetached: true,
			ctx: {
				session,
				settings: session.settings,
				statusLine: { refresh: () => invalidated.push(session.getSubagentFastLabel()) },
				showStatus: (message: string) => replies.push(message),
			},
		} as unknown as TuiSlashCommandRuntime;
		await command.handleTui(invocation, runtime);
		expect(replies[0]).toContain("google: on");
		expect(invalidated).toEqual(["on"]);
		expect(session.subagentServiceTierOverride).toEqual({ google: "priority" });
		expect(session.serviceTierByFamily).toEqual({});
	});

	it.each([
		{ model: claude, family: "anthropic" },
		{ model: gpt, family: "openai" },
		{ model: relay, family: "openai" },
	])("toggles priority for $model.provider in the $family family", ({ model, family }) => {
		const live = createSession(model);
		expect(live.toggleFastMode()).toBe(true);
		expect(live.serviceTierByFamily).toEqual({ [family]: "priority" });
		expect(live.isFastModeEnabled()).toBe(true);
		expect(live.isFastModeActive()).toBe(true);
		expect(live.toggleFastMode()).toBe(false);
		expect(live.serviceTierByFamily).toEqual({});
	});

	it("keeps Anthropic priority enabled while an exact-model provider fallback makes it inactive", () => {
		const model = claude;
		const session = createSession(model);
		session.setFastMode(true);
		const state = {
			strictToolsDisabled: false,
			fastModeDisabled: true,
			replayUnsignedThinkingDisabled: false,
			close: () => {},
		} as ProviderSessionState & { fastModeDisabled: boolean };
		session.providerSessionState.set(`anthropic-messages:${model.baseUrl}\u0000${model.id}`, state);

		expect(session.isFastModeEnabled()).toBe(true);
		expect(session.isFastModeActive()).toBe(false);

		session.setFastMode(true);
		expect(session.isFastModeEnabled()).toBe(true);
		expect(session.isFastModeActive()).toBe(true);
		expect(state.fastModeDisabled).toBe(false);
	});

	it("leaves Fireworks models on the dedicated Fireworks tier control", async () => {
		const session = createSession(fireworks);
		expect(session.setFastMode(true)).toBe(false);
		expect(session.serviceTierByFamily).toEqual({});
		expect(session.isFastModeEnabled()).toBe(false);
		expect(session.isFastModeActive()).toBe(false);
	});

	const devinModel = (priorityLane?: { id: string; routes: Record<string, string> }) =>
		tierModel({
			id: "claude-opus-5",
			api: "devin-agent",
			provider: "devin",
			baseUrl: "https://server.codeium.com",
			requestModelId: "claude-opus-5-medium",
			priorityLane: priorityLane && { ...priorityLane, cost: free },
		});

	it("enables Devin's fast lanes on a Devin model that has one, and refuses without one", async () => {
		const laned = createSession(
			devinModel({ id: "claude-opus-5-fast", routes: { "claude-opus-5-medium": "claude-opus-5-medium-fast" } }),
		);
		expect(laned.setFastMode(true)).toBe(true);
		expect(laned.serviceTierByFamily).toEqual({ devin: "priority" });
		expect(laned.isFastModeActive()).toBe(true);
		await laned.dispose();

		const plain = createSession(devinModel());
		expect(plain.setFastMode(true)).toBe(false);
		expect(plain.serviceTierByFamily).toEqual({});
		expect(plain.isFastModeActive()).toBe(false);
	});

	const codexModel = (serviceTiers: string[]) =>
		tierModel({
			id: "gpt-6.1-sol",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			serviceTiers,
		});

	it("refuses Ultrafast on a Codex model that does not advertise it", async () => {
		const session = createSession(codexModel(["priority"]));
		expect(session.setUltrafastMode(true)).toBe(false);
		expect(session.serviceTierByFamily).toEqual({});
		expect(session.isUltrafastModeEnabled()).toBe(false);
	});

	it("refuses /fast on a Codex model whose discovered tiers omit priority", async () => {
		const session = createSession(codexModel(["ultrafast"]));
		expect(session.setFastMode(true)).toBe(false);
		expect(session.serviceTierByFamily).toEqual({});
		expect(session.isFastModeActive()).toBe(false);
	});

	it("keeps /fast on a Codex model whose discovered tier list is empty", async () => {
		const session = createSession(codexModel([]));
		expect(session.setFastMode(true)).toBe(true);
		expect(session.serviceTierByFamily).toEqual({ openai: "priority" });
		expect(session.isFastModeActive()).toBe(true);
		expect(session.setUltrafastMode(true)).toBe(false);
	});

	it("clears Ultrafast when the session API disables fast service", async () => {
		const session = createSession(codexModel(["priority", "ultrafast"]));
		expect(session.setUltrafastMode(true)).toBe(true);
		expect(session.serviceTierByFamily).toEqual({ openai: "ultrafast" });
		expect(session.isUltrafastModeEnabled()).toBe(true);
		expect(session.isFastModeEnabled()).toBe(true);
		expect(session.isFastModeActive()).toBe(true);
		session.setFastMode(false);
		expect(session.serviceTierByFamily).toEqual({});
		expect(session.isFastModeActive()).toBe(false);
	});
	async function runCommand(session: AgentSession, text: string) {
		const outputs: string[] = [];
		await executeAcpBuiltinSlashCommand(text, {
			session,
			sessionManager: session.sessionManager,
			settings: session.settings,
			cwd: session.sessionManager.getCwd(),
			output: message => {
				outputs.push(message);
			},
			refreshCommands: () => {},
			reloadPlugins: async () => {},
		});
		return outputs;
	}

	it("reports /fast as unavailable for a model with no service-tier control", async () => {
		const session = createSession(fireworks);
		const outputs = await runCommand(session, "/fast");
		expect(outputs[0]).toContain("unavailable");
		expect(session.serviceTierByFamily).toEqual({});
	});

	it("switches between distinct Fast and Ultrafast tiers and toggles each off", async () => {
		const session = createSession(codexModel(["priority", "ultrafast"]));
		await runCommand(session, "/fast");
		expect(session.serviceTierByFamily).toEqual({ openai: "priority" });
		await runCommand(session, "/ultrafast");
		expect(session.serviceTierByFamily).toEqual({ openai: "ultrafast" });
		const outputs = await runCommand(session, "/session info");
		expect(outputs[0]).toContain("Fast tier: Ultrafast");
		await runCommand(session, "/fast");
		expect(session.serviceTierByFamily).toEqual({ openai: "priority" });
		await runCommand(session, "/fast");
		expect(session.serviceTierByFamily).toEqual({});
		await runCommand(session, "/ultrafast");
		await runCommand(session, "/ultrafast");
		expect(session.serviceTierByFamily).toEqual({});
	});

	it("keeps explicit tier controls idempotent without clearing the other tier", async () => {
		const live = createSession(codexModel(["priority", "ultrafast"]));
		for (const [command, tier] of [
			["/fast on", "priority"],
			["/ultrafast off", "priority"],
			["/fast ultra", "ultrafast"],
			["/fast off", undefined],
			["/ultrafast on", "ultrafast"],
			["/ultrafast off", undefined],
		] as const) {
			for (let repeat = 0; repeat < 2; repeat++) {
				await runCommand(live, command);
				expect(live.serviceTierByFamily).toEqual(tier ? { openai: tier } : {});
			}
		}
	});
});
