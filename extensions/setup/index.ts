/**
 * /valium - one-command setup for the whole stack.
 *
 * The stack reads four different places:
 *   ~/.pi/agent/orchestrator.json          planner / executor models and the plan floor
 *   ~/.pi/agent/settings.json              observational-memory.models.{observer,consolidator}
 *   ~/.pi/agent/agents/<name>.md            per-agent model + thinking (frontmatter)
 *   ~/.pi/agent/{permissions,subagent-limits}.json   written by scripts/setup.sh
 *
 * `/valium setup` walks those four in order, so a fresh install is: install the package,
 * /login, /valium setup. Nothing else needs hand-editing.
 *
 * Writes are surgical and reversible: settings.json is backed up before being touched,
 * and an agent override is only overwritten when it carries the `valium-managed` marker.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	commandCodeKeyPresent,
	deepseekKeyPresent,
	loadValiumConfig,
	resolveWebBackend,
	saveValiumConfig,
	type ExtraName,
	type ValiumConfig,
} from "../valium-config.js";

const BASE_AGENTS = ["scout", "worker", "verifier", "vision"] as const;
const EXTRA_AGENTS = ["researcher", "browser"] as const;
const LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
const BUNDLED_AGENTS = fileURLToPath(new URL("../../agents/", import.meta.url));
const EXTRA_AGENTS_DIR = fileURLToPath(new URL("../../extras/agents/", import.meta.url));
const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));

type Level = (typeof LEVELS)[number];

interface ModelChoice {
	provider: string;
	id: string;
	label: string;
}

function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

function readJson(path: string): Record<string, unknown> {
	if (!existsSync(path)) return {};
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
		return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

function writeFileAtomic(path: string, contents: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
	writeFileSync(tmp, contents, "utf-8");
	renameSync(tmp, path);
}

function writeJson(path: string, value: unknown): void {
	writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** Back up a file once per run before rewriting it. */
function backup(path: string): string | undefined {
	if (!existsSync(path)) return undefined;
	const target = `${path}.bak-${Date.now()}`;
	writeFileAtomic(target, readFileSync(path, "utf-8"));
	return target;
}

function uniq<T>(values: readonly T[]): T[] {
	return [...new Set(values)];
}

/** Every chat model whose provider has working credentials, as pickable strings. */
function modelChoices(ctx: ExtensionContext): ModelChoice[] {
	let models: ReturnType<typeof ctx.modelRegistry.getAvailable>;
	try {
		models = ctx.modelRegistry.getAvailable();
	} catch {
		models = ctx.modelRegistry.getAll();
	}
	const seen = new Set<string>();
	const choices: ModelChoice[] = [];
	for (const model of models) {
		const key = `${model.provider}/${model.id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		choices.push({ provider: model.provider, id: model.id, label: `${model.provider} :: ${model.id}` });
	}
	return choices.sort((a, b) => a.label.localeCompare(b.label));
}

const RECOMMENDED = "★ ";

function renderOptions(choices: readonly ModelChoice[], recommended?: string): string[] {
	return choices.map((choice) => {
		const hint = recommended && choice.id === recommended ? RECOMMENDED : "";
		return `${hint}${choice.label}`;
	});
}

function parseChoice(picked: string | undefined, choices: readonly ModelChoice[]): ModelChoice | undefined {
	if (!picked) return undefined;
	const label = picked.startsWith(RECOMMENDED) ? picked.slice(RECOMMENDED.length) : picked;
	return choices.find((choice) => choice.label === label);
}

async function pickModel(
	ctx: ExtensionContext,
	title: string,
	choices: readonly ModelChoice[],
	recommended?: string,
): Promise<ModelChoice | undefined> {
	const options = renderOptions(choices, recommended);
	if (recommended) {
		// Put the recommended entry first so Enter picks it.
		const index = options.findIndex((option) => option.startsWith(RECOMMENDED));
		if (index > 0) options.unshift(options.splice(index, 1)[0] as string);
	}
	return parseChoice(await ctx.ui.select(title, options), choices);
}

async function pickLevel(ctx: ExtensionContext, title: string, fallback: Level): Promise<Level | undefined> {
	const options = LEVELS.map((level) => (level === fallback ? `${RECOMMENDED}${level}` : level));
	const index = options.findIndex((option) => option.startsWith(RECOMMENDED));
	if (index > 0) options.unshift(options.splice(index, 1)[0] as string);
	const picked = await ctx.ui.select(title, options);
	if (!picked) return undefined;
	const level = picked.startsWith(RECOMMENDED) ? picked.slice(RECOMMENDED.length) : picked;
	return (LEVELS as readonly string[]).includes(level) ? (level as Level) : fallback;
}

/** Replace `model:` / `thinking:` in an agent's frontmatter, preserving the prompt body. */
function rewriteAgent(text: string, model: string, thinking: string): string {
	const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
	if (!match) return text;
	const kept = (match[1] ?? "")
		.split(/\r?\n/)
		.filter((line) => !/^\s*(model|thinking|valium-managed)\s*:/.test(line));
	kept.push(`model: ${model}`, `thinking: ${thinking}`, 'valium-managed: "true"');
	const body = text.slice(match[0].length);
	return `---\n${kept.join("\n").trim()}\n---\n${body}`;
}

function isManaged(path: string): boolean {
	if (!existsSync(path)) return true;
	try {
		const head = readFileSync(path, "utf-8").slice(0, 2000);
		return /valium-managed\s*:/.test(head);
	} catch {
		return false;
	}
}

// ------------------------------------------------------------------ setup

async function setup(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	if (!ctx.hasUI) {
		ctx.ui.notify("/valium setup needs interactive mode. Use scripts/setup.sh for headless installs.", "error");
		return;
	}

	const choices = modelChoices(ctx);
	if (choices.length === 0) {
		ctx.ui.notify("No models with working credentials. Run /login first, then /valium setup.", "error");
		return;
	}

	const proceed = await ctx.ui.confirm("VALIUM setup", "Configure orchestrator, memory and subagent models now?");
	if (!proceed) {
		ctx.ui.notify("Nothing written.", "info");
		return;
	}

	// 1. Planner --------------------------------------------------------------
	const planner = await pickModel(ctx, "Planner model — frontier, plans and reviews", choices, "google/gemini-4-neon");
	if (!planner) return void ctx.ui.notify("Setup cancelled at planner. Nothing written.", "info");
	const plannerThinking = await pickLevel(ctx, "Planner thinking level", "high");
	if (!plannerThinking) return void ctx.ui.notify("Setup cancelled. Nothing written.", "info");

	// 2. Executor -------------------------------------------------------------
	const executorPool = choices.filter((choice) => !(choice.provider === planner.provider && choice.id === planner.id));
	const executor = await pickModel(ctx, "Executor model — cheap, does the work", executorPool, "deepseek/deepseek-v4.1-flash");
	if (!executor) return void ctx.ui.notify("Setup cancelled at executor. Nothing written.", "info");
	const executorThinking = await pickLevel(ctx, "Executor thinking level", "medium");
	if (!executorThinking) return void ctx.ui.notify("Setup cancelled. Nothing written.", "info");

	// 3. Observational memory -------------------------------------------------
	const memoryKeep = await ctx.ui.confirm(
		"Observational memory",
		"Point the memory observer and consolidator at the executor model (cheap, recommended)?\nChoose No to pick a different model.",
	);
	let memoryModel = executor;
	let memoryThinking: Level = "low";
	if (!memoryKeep) {
		const picked = await pickModel(ctx, "Memory observer/consolidator model", choices, "meta/muse-ember");
		if (!picked) return void ctx.ui.notify("Setup cancelled at memory. Nothing written.", "info");
		memoryModel = picked;
		const level = await pickLevel(ctx, "Memory thinking level", "low");
		if (!level) return void ctx.ui.notify("Setup cancelled. Nothing written.", "info");
		memoryThinking = level;
	}

	if (memoryModel.provider === planner.provider && memoryModel.id === planner.id) {
		const proceed = await ctx.ui.confirm(
			"Frontier model for memory",
			"The memory observer would run on the planner model. Memory is distilled on every turn, so this raises frontier usage without the phase split limiting it. Continue?",
		);
		if (!proceed) return void ctx.ui.notify("Setup cancelled. Nothing written.", "info");
	}

	// 4. Subagents ------------------------------------------------------------
	const subagentKeep = await ctx.ui.confirm(
		"Subagent models",
		`Point all bundled agents (${agentSources()
			.map((entry) => entry.name)
			.join(", ")}) at one model?\nChoose No to leave their frontmatter as is.`,
	);
	let subagentModel: ModelChoice | undefined;
	let subagentThinking: Level = "medium";
	if (subagentKeep) {
		subagentModel = await pickModel(ctx, "Subagent model", choices, executor.id);
		if (!subagentModel) return void ctx.ui.notify("Setup cancelled at subagents. Nothing written.", "info");
		const level = await pickLevel(ctx, "Subagent thinking level", "medium");
		if (!level) return void ctx.ui.notify("Setup cancelled. Nothing written.", "info");
		subagentThinking = level;
	}

	// 5. Summary + write ------------------------------------------------------
	const summary = [
		"Write this configuration?",
		"",
		`planner      ${planner.provider}/${planner.id} (${plannerThinking})`,
		`executor     ${executor.provider}/${executor.id} (${executorThinking})`,
		`memory       ${memoryModel.provider}/${memoryModel.id} (${memoryThinking})`,
		`subagents    ${subagentModel ? `${subagentModel.provider}/${subagentModel.id} (${subagentThinking})` : "unchanged"}`,
		"",
		`Files: ~/.pi/agent/orchestrator.json, settings.json${subagentModel ? ", agents/*.md" : ""}`,
	].join("\n");
	if (!(await ctx.ui.confirm("Confirm", summary))) {
		ctx.ui.notify("Nothing written.", "info");
		return;
	}

	const written: string[] = [];
	const agentDirPath = agentDir();
	const orchestratorPath = join(agentDirPath, "orchestrator.json");
	const existingOrchestrator = readJson(orchestratorPath);
	const virtualConfig =
		existingOrchestrator.virtual && typeof existingOrchestrator.virtual === "object"
			? (existingOrchestrator.virtual as Record<string, unknown>)
			: {};

	writeJson(orchestratorPath, {
		...existingOrchestrator,
		enabled: true,
		virtual: {
			provider: typeof virtualConfig.provider === "string" ? virtualConfig.provider : "command-code",
			id: typeof virtualConfig.id === "string" ? virtualConfig.id : "orchestrator",
			name: typeof virtualConfig.name === "string" ? virtualConfig.name : "Orchestrator",
			contextWindow: typeof virtualConfig.contextWindow === "number" ? virtualConfig.contextWindow : 1_000_000,
			maxTokens: typeof virtualConfig.maxTokens === "number" ? virtualConfig.maxTokens : 32_768,
		},
		planner: { provider: planner.provider, id: planner.id, thinking: plannerThinking },
		executor: { provider: executor.provider, id: executor.id, thinking: executorThinking },
	});
	written.push(orchestratorPath);

	const settingsPath = join(agentDirPath, "settings.json");
	const settings = readJson(settingsPath);
	const om = settings["observational-memory"];
	const omBlock = om && typeof om === "object" ? { ...(om as Record<string, unknown>) } : {};
	omBlock.models = {
		observer: { provider: memoryModel.provider, id: memoryModel.id, thinking: memoryThinking },
		consolidator: { provider: memoryModel.provider, id: memoryModel.id, thinking: memoryThinking },
	};
	settings["observational-memory"] = omBlock;
	const settingsBackup = backup(settingsPath);
	writeJson(settingsPath, settings);
	written.push(`${settingsPath}${settingsBackup ? ` (backup: ${settingsBackup.split("/").pop()})` : ""}`);

	if (subagentModel) {
		let count = 0;
		for (const { name, source } of agentSources()) {
			const target = join(agentDirPath, "agents", `${name}.md`);
			if (!isManaged(target)) continue; // never clobber a hand-written override
			writeFileAtomic(target, rewriteAgent(readFileSync(source, "utf-8"), subagentModel.id, subagentThinking));
			count += 1;
		}
		if (count > 0) written.push(`${join(agentDirPath, "agents")}/*.md (${count} agents)`);
	}

	ctx.ui.notify(
		[
			"Configuration written:",
			...written.map((path) => `  ${path}`),
			"",
			"Run /reload, then /orchestrator on.",
			"Observational memory: /om on.",
		].join("\n"),
		"info",
	);
}

// ------------------------------------------------------------------ show

function show(pi: ExtensionAPI, ctx: ExtensionContext): void {
	const cfg = readJson(join(agentDir(), "orchestrator.json"));
	const settings = readJson(join(agentDir(), "settings.json"));
	const om = settings["observational-memory"] as { models?: Record<string, { provider?: string; id?: string; thinking?: string }> } | undefined;

	const fmt = (ref: unknown): string => {
		if (!ref || typeof ref !== "object") return "(unset)";
		const value = ref as { provider?: string; id?: string; thinking?: string };
		return `${value.provider ?? "?"}/${value.id ?? "?"}${value.thinking ? `:${value.thinking}` : ""}`;
	};

	const lines = [
		`planner   ${fmt(cfg.planner)}`,
		`executor  ${fmt(cfg.executor)}`,
		`memory    ${fmt(om?.models?.observer)}`,
	];

	for (const { name, source } of agentSources()) {
		const override = join(agentDir(), "agents", `${name}.md`);
		const path = existsSync(override) ? override : source;
		let model = "(frontmatter default)";
		try {
			const head = readFileSync(path, "utf-8").slice(0, 2000);
			model = /^model:\s*(.+)$/m.exec(head)?.[1]?.trim() ?? model;
		} catch {
			// keep the default label
		}
		lines.push(`${name.padEnd(10)}${model}${existsSync(override) ? " (override)" : ""}`);
	}
	lines.push("", `config: ${join(agentDir(), "orchestrator.json")}`);
	ctx.ui.notify(lines.join("\n"), "info");
}


/** Every agent definition this package can install: base roster plus the extras. */
function agentSources(): Array<{ name: string; source: string }> {
	const out: Array<{ name: string; source: string }> = [];
	for (const name of [...BASE_AGENTS, ...EXTRA_AGENTS]) {
		for (const dir of [BUNDLED_AGENTS, EXTRA_AGENTS_DIR]) {
			const source = join(dir, `${name}.md`);
			if (existsSync(source)) {
				out.push({ name, source });
				break;
			}
		}
	}
	return out;
}

// ------------------------------------------------------------------ extras

const EXTRAS: Record<string, ExtraName> = {
	"web-search": "webSearch",
	websearch: "webSearch",
	search: "webSearch",
	mermaid: "mermaid",
	browser: "browser",
};

/** Agent definitions that only make sense when their extra is on. */
const EXTRA_AGENT: Partial<Record<ExtraName, string>> = {
	webSearch: "researcher",
	browser: "browser",
};

function extrasReport(): string {
	const cfg = loadValiumConfig();
	const web = cfg.extras.webSearch;
	const backend = resolveWebBackend();
	const enabled = (value: boolean | "auto"): string =>
		value === "auto" ? "auto (on when a key is configured)" : value ? "on" : "off";

	return [
		"Optional capabilities:",
		`  web-search  ${enabled(web.enabled)} · backend ${web.backend} · ${backend ? `active: ${backend}` : "inactive"}`,
		`              model ${web.model ?? "(not set)"}`,
		`  mermaid     ${enabled(cfg.extras.mermaid)}`,
		`  browser     ${enabled(cfg.extras.browser)}`,
		"",
		`Command Code key: ${commandCodeKeyPresent() ? "configured" : "missing - /login command-code"}`,
		`DeepSeek key:     ${deepseekKeyPresent() ? "configured" : "missing"}`,
		"",
		"Commands:",
		"  /valium extras <name> on|off|auto          toggle",
		"  /valium extras web-search backend <auto|commandcode|deepseek>",
		"  /valium extras web-search model <provider/id>",
		"Then /reload.",
	].join("\n");
}

/** Agent definitions that only exist while their extra is on. */
function installExtraAgent(name: string, enable: boolean, backend?: "commandcode" | "deepseek"): void {
	const target = join(agentDir(), "agents", `${name}.md`);
	if (!enable) {
		if (existsSync(target) && isManaged(target)) unlinkSync(target);
		return;
	}
	const variant = name === "researcher" && backend === "deepseek" ? "researcher.deepseek" : name;
	const source = join(EXTRA_AGENTS_DIR, `${variant}.md`);
	if (!existsSync(source)) return;
	if (!isManaged(target)) return; // hand-written override wins
	writeFileAtomic(target, readFileSync(source, "utf-8"));
}

async function extrasCommand(ctx: ExtensionContext, argv: readonly string[]): Promise<void> {
	const cfg: ValiumConfig = loadValiumConfig();
	const key = (argv[0] ?? "").toLowerCase();
	const action = (argv[1] ?? "").toLowerCase();
	const value = argv[2];

	if (!key) {
		ctx.ui.notify(extrasReport(), "info");
		return;
	}

	const name = EXTRAS[key];
	if (!name) {
		ctx.ui.notify(`Unknown extra "${key}".\n\n${extrasReport()}`, "info");
		return;
	}

	if (name === "webSearch") {
		const web = cfg.extras.webSearch;
		if (action === "backend") {
			if (value !== "auto" && value !== "commandcode" && value !== "deepseek") {
				ctx.ui.notify("Usage: /valium extras web-search backend <auto|commandcode|deepseek>", "info");
				return;
			}
			web.backend = value;
		} else if (action === "model") {
			if (!value) {
				ctx.ui.notify("Usage: /valium extras web-search model <provider/id>", "info");
				return;
			}
			web.model = value;
		} else if (action === "on" || action === "off" || action === "auto") {
			web.enabled = action === "auto" ? "auto" : action === "on";
		} else {
			ctx.ui.notify(`Usage: /valium extras web-search <on|off|auto|backend|model>\n\n${extrasReport()}`, "info");
			return;
		}
	} else if (action === "on" || action === "off") {
		cfg.extras[name] = action === "on";
	} else {
		ctx.ui.notify(`Usage: /valium extras ${key} <on|off>`, "info");
		return;
	}

	saveValiumConfig(cfg);

	const backend = resolveWebBackend();
	if (name === "webSearch") {
		installExtraAgent("researcher", backend !== null, backend ?? undefined);
	} else if (name === "browser" && EXTRA_AGENT.browser) {
		installExtraAgent(EXTRA_AGENT.browser, cfg.extras.browser);
	}

	const deps: Record<string, string> = {
		mermaid: "npm install @mermaid-js/mermaid-cli puppeteer sharp",
		browser: "npm install playwright && npx playwright install chromium",
		webSearch: "",
	};
	const enabledNow = name === "webSearch" ? cfg.extras.webSearch.enabled !== false : Boolean(cfg.extras[name]);
	const needed = enabledNow ? deps[name] : "";
	const missingKey =
		name === "webSearch" && enabledNow && resolveWebBackend() === null
			? "No usable key for this backend. Run /login command-code, or switch with: /valium extras web-search backend deepseek"
			: "";

	ctx.ui.notify(
		[
			`${key}: ${
				name === "webSearch" && (action === "backend" || action === "model") ? `${action} ${value}` : action
			}`,
			extrasReport(),
			needed ? `Dependencies (run in the VALIUM package): ${needed}` : "",
			missingKey,
			"Run /reload to apply extension changes.",
		]
			.filter((line) => line.length > 0)
			.join("\n"),
		"info",
	);
}

export default function valiumSetup(pi: ExtensionAPI): void {
	pi.registerCommand("valium", {
		description: "VALIUM setup: choose orchestrator, memory and subagent models",
		handler: async (args, ctx) => {
			const words = (args ?? "").trim().split(/\s+/).filter(Boolean);
			const verb = words[0] ?? "setup";
			if (verb === "show" || verb === "status") return show(pi, ctx);
			if (verb === "extras") return extrasCommand(ctx, words.slice(1));
			if (verb === "setup") return setup(pi, ctx);
			ctx.ui.notify(
				[
					"usage: /valium [setup|show|extras]",
					"  setup                     choose planner, executor, memory and subagent models",
					"  show                      print the effective model configuration",
					"  extras                    list optional capabilities",
					"  extras <name> <on|off|auto>  toggle web-search, mermaid or browser",
				].join("\n"),
				"info",
			);
		},
	});
}
