/**
 * `composer/status-line` corpus: the standalone status bar in every preset
 * (default, minimal, compact, full, custom, no hooks, transparent) through
 * composer placements, extension statuses and live modes.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { createRoot, jsx, signal } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { SymbolPreset } from "@oh-my-pi/pi-tui/theme/schema";
import { getSegmentGalleryEntries } from "../../../src/cli/gallery-fixtures/segments";
import type { StatusLineSegmentId } from "../../../src/config/status-line-schema";
import type { StatusFacts, StatusPlacement } from "../../../src/ui/status/facts";
import { createStatusLine, StatusLine } from "../../../src/ui/status/status-line";
import "../../../src/ui/styles/status";
import { ensureTheme } from "../../../src/ui/theme/service";
import { effectiveStatusSettings, segmentView } from "../../../src/ui/status/segments";
import type { StatusLineSettings } from "../../../src/modes/view-model/status-line/types";
import { stagedSuite } from "./corpus-suite";
import { corpusStatusFacts } from "./fixture";

const HOOK_A = "hook \x1b[31mred\x1b[0m\twith tab and a long long long long long long text";
const HOOK_B = "second 日本語";

describe("status segment gallery", () => {
	let restoreTheme: () => void;
	beforeEach(() => {
		const theme = currentTheme();
		restoreTheme = () => setCurrentTheme(theme);
		ensureTheme();
	});
	afterEach(() => restoreTheme());

	async function rows(id: StatusLineSegmentId, variant: number, preset: SymbolPreset): Promise<string[]> {
		setCurrentTheme(loadThemeSync("dark", { symbolPreset: preset }));
		const entry = getSegmentGalleryEntries().find(entry => entry.id === id);
		const sample = entry?.variants[variant];
		if (!sample) throw new Error(`Missing ${id} sample ${variant}`);
		return (await sample.render(100, false)).map(row => Bun.stripANSI(row).trim());
	}

	test.each(["nerd", "unicode", "ascii"] as const)(
		"draws cost and rewind indicators with the %s preset",
		async preset => {
			const { symbols } = loadThemeSync("dark", { symbolPreset: preset });
			const advisor = symbols.icon("advisor");
			const advisorCost = preset === "ascii" ? `0.08 ${advisor}` : `${advisor} 0.08`;
			const subscription = symbols.icon("subscription");
			const subscriptionUnit = preset === "nerd" ? `${subscription} ` : "S";
			expect(await rows("cost", 0, preset)).toEqual([`$0.42 ★ 2 + ${advisorCost}`]);
			expect(await rows("cost", 1, preset)).toEqual([subscription]);
			expect(await rows("cost", 2, preset)).toEqual([`${subscriptionUnit}0.38 (+1.27)`]);
			expect(await rows("tree", 0, preset)).toEqual([`${symbols.icon("worktree")} 3 ahead /tree`]);
		},
	);

	test("shows the selected child repository beside the workspace path", async () => {
		const { symbols } = loadThemeSync("dark", { symbolPreset: "nerd" });
		expect(await rows("path", 0, "nerd")).toEqual([`${symbols.icon("folder")} /workspace/oh-my-pi ↳ oh-my-pi`]);
	});

	test("shows extension statuses only in the isolated segment", async () => {
		const { symbols } = loadThemeSync("dark", { symbolPreset: "nerd" });
		expect(await rows("status", 0, "nerd")).toEqual([`Indexer ready${symbols.symbol("sep.dot")}Tests passing`]);
	});
});

test("compact automatic thinking distinguishes pending, low and high in the model prefix", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "unicode" }));
	const { symbols } = env.theme();
	const auto = symbols.symbol("thinking.autoPending");
	const settings: StatusLineSettings = {
		preset: "custom",
		leftSegments: ["model"],
		rightSegments: [],
		compactThinkingLevel: true,
	};
	createRoot(dispose => {
		try {
			const facts = signal<StatusFacts>({ ...corpusStatusFacts(), autoThinking: true });
			const { preview } = createStatusLine({
				settings: () => settings,
				facts,
				placement: () => ({ bar: "full", gap: false, autocomplete: false }),
			});
			const bar = preview(undefined);
			for (const level of [undefined, "low", "high"]) {
				facts.set({ ...facts(), autoResolvedLevel: level });
				const effort = level ? symbols.symbol(`thinking.${level}`).split(" ")[0] : "";
				expect(Bun.stripANSI(paintNode(env, bar, 40).rows[0] ?? "").trim()).toBe(`${auto}${effort} Opus`);
			}
		} finally {
			dispose();
		}
	});
});

describe("status line model segment subagent Fast override", () => {
	test.each([
		["on", false],
		["ultra", false],
		["off", false],
		[undefined, false],
		["on", true],
		["ultra", true],
	] as const)("renders %s independently of the main tier (text fallback: %s)", (label, textOnly) => {
		const priorTheme = currentTheme();
		const theme = loadThemeSync("dark", { symbolPreset: "unicode" });
		const { symbols } = theme;
		const env = staticEnvironment(theme);
		const settings: StatusLineSettings = {
			preset: "custom",
			leftSegments: ["model"],
			rightSegments: [],
			sessionAccent: false,
			segmentOptions: { model: { showThinkingLevel: false } },
		};
		const facts = { ...corpusStatusFacts(), subagentFastLabel: label };
		const fast = textOnly ? "" : symbols.icon("fast");
		const modes = { off: "off", on: fast || "fast", ultra: fast ? `${fast}ultra` : "fast ultra" };
		const suffix = label ? `${symbols.symbol("sep.dot")}sub ${modes[label]}` : "";
		const icon = symbols.icon.bind(symbols);
		const spy = textOnly
			? vi.spyOn(symbols, "icon").mockImplementation(name => (name === "fast" ? "" : icon(name)))
			: undefined;
		setCurrentTheme(theme);
		try {
			const model = segmentView("model", facts, effectiveStatusSettings(settings));
			expect(model?.spans).toEqual([
				{ t: "Opus", s: "statusLineModel" },
				...(suffix ? [{ t: suffix, s: "statusLineModel" }] : []),
			]);
			createRoot(dispose => {
				try {
					const { preview } = createStatusLine({
						settings: () => settings,
						facts: () => facts,
						placement: () => ({ bar: "full", gap: false, autocomplete: false }),
					});
					const prefix = symbols.icon("model");
					expect(Bun.stripANSI(paintNode(env, preview(undefined), 64).rows[0] ?? "").trim()).toBe(
						`${prefix ? `${prefix} ` : ""}Opus${suffix}`,
					);
				} finally {
					dispose();
				}
			});
		} finally {
			spy?.mockRestore();
			setCurrentTheme(priorTheme);
		}
	});
});

test("the brand hides the profile when its segment opts out", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "nerd" }));
	const facts = { ...corpusStatusFacts(), profile: "work" };
	const base: StatusLineSettings = { preset: "custom", leftSegments: ["pi"], rightSegments: [] };
	createRoot(dispose => {
		try {
			const settings = signal(base);
			const { preview } = createStatusLine({
				settings,
				facts: () => facts,
				placement: () => ({ bar: "full", gap: false, autocomplete: false }),
			});
			const bar = preview(undefined);
			const brand = env.theme().symbols.icon("omp");
			expect(paintNode(env, bar, 40).rows.map(row => Bun.stripANSI(row).trim())).toEqual([`${brand}-work`]);
			settings.set({ ...base, segmentOptions: { pi: { showProfile: false } } });
			expect(paintNode(env, bar, 40).rows.map(row => Bun.stripANSI(row).trim())).toEqual([brand]);
		} finally {
			dispose();
		}
	});
});

stagedSuite("composer/status-line", corpusCase => {
	const inputs = corpusCase.inputs as { settings: StatusLineSettings };
	const facts = signal(corpusStatusFacts());
	const placement = signal<StatusPlacement>({ bar: "none", gap: false, autocomplete: false });
	const update = (patch: Partial<StatusFacts>) => facts.set({ ...facts(), ...patch });
	const place = (patch: Partial<StatusPlacement>) => placement.set({ ...placement(), ...patch });
	const steps: Record<string, () => void> = {
		"full bar": () => place({ bar: "full", gap: false }),
		"hook a": () => update({ hooks: [HOOK_A] }),
		"hook b": () => update({ hooks: [HOOK_A, HOOK_B] }),
		"top-rule chip, left bar, gap": () => place({ bar: "left", gap: true }),
		"plan mode": () => update({ plan: { enabled: true, paused: false } }),
		"plan paused": () => update({ plan: { enabled: true, paused: true } }),
		"autocomplete active": () => place({ autocomplete: true }),
		"autocomplete inactive": () => place({ autocomplete: false }),
		"subagents running": () => update({ subagents: 2 }),
		recording: () => update({ recording: true }),
		"autocompact off": () => update({ autoCompact: false }),
		"clear hooks": () => update({ hooks: [] }),
		"top-border attachment, no bar": () => place({ bar: "none", gap: false }),
	};
	return {
		tree: jsx(StatusLine, { settings: () => inputs.settings, facts, placement }),
		step(label) {
			const step = steps[label];
			if (!step) throw new Error(`status-line: unknown stage ${label}`);
			step();
		},
	};
});
