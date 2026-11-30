/**
 * /valium — one command to configure the whole stack.
 *
 * It writes the three places the stack reads, and nothing else:
 *   ~/.pi/agent/orchestrator.json   planner, executor, thinking levels
 *   ~/.pi/agent/settings.json       observational-memory.models
 *   ~/.pi/agent/agents/subagent.md  the model every subagent spawn inherits
 *
 * Writes are surgical: settings.json is backed up first, and an agent override is only
 * overwritten when it carries the `valium-managed` marker.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
const AGENTS_SOURCE = fileURLToPath(new URL("../../agents/", import.meta.url));
const SUBAGENT = "subagent";
const STAR = "★ ";

type Level = (typeof LEVELS)[number];
type Choice = { provider: string; id: string; label: string };
type ModelSlot = { provider?: string; id?: string; thinking?: string };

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

function writeAtomic(path: string, body: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
	writeFileSync(temp, body, "utf-8");
	renameSync(temp, path);
}

function writeJson(path: string, value: unknown): void {
	writeAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

function backup(path: string): string | undefined {
	if (!existsSync(path)) return undefined;

	const copy = `${path}.bak-${Date.now()}`;
	writeAtomic(copy, readFileSync(path, "utf-8"));
	return copy;
}

/** Chat models whose provider has credentials, sorted and deduped. */
function choices(ctx: ExtensionContext): Choice[] {
	const list = ctx.modelRegistry.getAvailable();
	const seen = new Set<string>();
	const out: Choice[] = [];

	for (const model of list) {
		const key = `${model.provider}/${model.id}`;
		if (seen.has(key)) continue;

		seen.add(key);
		out.push({ provider: model.provider, id: model.id, label: `${model.provider} :: ${model.id}` });
	}

	return out.sort((left, right) => left.label.localeCompare(right.label));
}

function options(list: readonly Choice[], preferred?: string): string[] {
	const rendered = list.map((item) => `${item.id === preferred ? STAR : ""}${item.label}`);
	const index = rendered.findIndex((label) => label.startsWith(STAR));

	if (index > 0) rendered.unshift(rendered.splice(index, 1)[0] as string);
	return rendered;
}

function decode(picked: string, list: readonly Choice[]): Choice | undefined {
	const label = picked.startsWith(STAR) ? picked.slice(STAR.length) : picked;
	return list.find((item) => item.label === label);
}

async function pickModel(ctx: ExtensionContext, title: string, list: readonly Choice[], preferred?: string): Promise<Choice | undefined> {
	const picked = await ctx.ui.select(title, options(list, preferred));
	return picked ? decode(picked, list) : undefined;
}

async function pickLevel(ctx: ExtensionContext, title: string, fallback: Level): Promise<Level | undefined> {
	const rendered = LEVELS.map((level) => (level === fallback ? `${STAR}${level}` : level));
	const index = rendered.findIndex((label) => label.startsWith(STAR));

	if (index > 0) rendered.unshift(rendered.splice(index, 1)[0] as string);

	const picked = await ctx.ui.select(title, rendered);
	if (!picked) return undefined;

	const level = picked.startsWith(STAR) ? picked.slice(STAR.length) : picked;
	return (LEVELS as readonly string[]).includes(level) ? (level as Level) : fallback;
}

function rewriteAgent(body: string, model: string, thinking: string): string {
	const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(body);
	if (!front) return body;

	const kept = (front[1] ?? "")
		.split(/\r?\n/)
		.filter((line) => !/^\s*(model|thinking|valium-managed)\s*:/.test(line));

	kept.push(`model: ${model}`, `thinking: ${thinking}`, 'valium-managed: "true"');
	return `---\n${kept.join("\n").trim()}\n---\n${body.slice(front[0].length)}`;
}

function managed(path: string): boolean {
	if (!existsSync(path)) return true;
	return /valium-managed\s*:/.test(readFileSync(path, "utf-8").slice(0, 2000));
}

interface Picks {
	planner: Choice;
	plannerThinking: Level;
	executor: Choice;
	executorThinking: Level;
	memory: Choice;
	memoryThinking: Level;
	subagent?: Choice;
	subagentThinking: Level;
}

async function collect(ctx: ExtensionContext): Promise<Picks | undefined> {
	const list = choices(ctx);

	if (list.length === 0) {
		ctx.ui.notify("No models with working credentials. Run /login first, then /valium setup.", "error");
		return undefined;
	}

	const cancel = (where: string): undefined => {
		ctx.ui.notify(`Setup cancelled at ${where}. Nothing written.`, "info");
		return undefined;
	};

	const planner = await pickModel(ctx, "Planner model — frontier, plans and reviews", list, "google/gemini-4-neon");
	if (!planner) return cancel("planner");

	const plannerThinking = await pickLevel(ctx, "Planner thinking level", "high");
	if (!plannerThinking) return cancel("planner thinking");

	const pool = list.filter((item) => item.provider !== planner.provider || item.id !== planner.id);
	const executor = await pickModel(ctx, "Executor model — cheap, does the work", pool, "deepseek/deepseek-v4.1-flash");
	if (!executor) return cancel("executor");

	const executorThinking = await pickLevel(ctx, "Executor thinking level", "medium");
	if (!executorThinking) return cancel("executor thinking");

	const reuse = await ctx.ui.confirm(
		"Observational memory",
		"Distil memory with the executor model (cheap, recommended)?\nNo lets you pick a different model.",
	);

	let memory = executor;
	let memoryThinking: Level = "low";

	if (!reuse) {
		const picked = await pickModel(ctx, "Memory observer/consolidator model", list);
		if (!picked) return cancel("memory");

		const level = await pickLevel(ctx, "Memory thinking level", "low");
		if (!level) return cancel("memory thinking");

		memory = picked;
		memoryThinking = level;
	}

	const picks: Picks = { planner, plannerThinking, executor, executorThinking, memory, memoryThinking, subagentThinking: "medium" };

	if (memory.provider === planner.provider && memory.id === planner.id) {
		const ok = await ctx.ui.confirm(
			"Frontier model for memory",
			"Memory is distilled on every turn, so this raises frontier usage outside the phase split. Continue?",
		);

		if (!ok) return cancel("memory model");
	}

	const stamp = await ctx.ui.confirm("Subagent model", `Stamp one model on the ${SUBAGENT} definition?\nNo leaves it inheriting the session model.`);
	if (!stamp) return picks;

	const subagent = await pickModel(ctx, "Subagent model", list, executor.id);
	if (!subagent) return cancel("subagent");

	const subagentThinking = await pickLevel(ctx, "Subagent thinking level", "medium");
	if (!subagentThinking) return cancel("subagent thinking");

	return { ...picks, subagent, subagentThinking };
}

function summary(picks: Picks): string {
	const line = (role: string, choice: Choice, level: Level): string => `${role.padEnd(10)} ${choice.provider}/${choice.id} (${level})`;
	const subagent = picks.subagent ? line("subagent", picks.subagent, picks.subagentThinking) : "subagent   unchanged";

	return [
		"Write this configuration?",
		"",
		line("planner", picks.planner, picks.plannerThinking),
		line("executor", picks.executor, picks.executorThinking),
		line("memory", picks.memory, picks.memoryThinking),
		subagent,
	].join("\n");
}

function writeOrchestrator(picks: Picks): string {
	const path = join(agentDir(), "orchestrator.json");
	const existing = readJson(path);
	const virtual = (existing.virtual ?? {}) as Record<string, unknown>;
	const virtualProvider = typeof virtual.provider === "string" ? virtual.provider : "command-code";
	const virtualId = typeof virtual.id === "string" ? virtual.id : "orchestrator";

	writeJson(path, {
		...existing,
		enabled: true,
		virtual: { ...virtual, provider: virtualProvider, id: virtualId },
		planner: { provider: picks.planner.provider, id: picks.planner.id, thinking: picks.plannerThinking },
		executor: { provider: picks.executor.provider, id: picks.executor.id, thinking: picks.executorThinking },
	});

	return path;
}

function writeMemory(picks: Picks): string {
	const path = join(agentDir(), "settings.json");
	const settings = readJson(path);
	const block = (settings["observational-memory"] ?? {}) as Record<string, unknown>;
	const model = (thinking: Level) => ({ provider: picks.memory.provider, id: picks.memory.id, thinking });

	block.models = { observer: model(picks.memoryThinking), consolidator: model(picks.memoryThinking) };
	settings["observational-memory"] = block;

	const copy = backup(path);
	writeJson(path, settings);
	return copy ? `${path} (backup ${copy.split("/").pop()})` : path;
}

function writeSubagent(picks: Picks): string | undefined {
	if (!picks.subagent) return undefined;

	const source = join(AGENTS_SOURCE, `${SUBAGENT}.md`);
	const target = join(agentDir(), "agents", `${SUBAGENT}.md`);
	if (!existsSync(source) || !managed(target)) return undefined;

	writeAtomic(target, rewriteAgent(readFileSync(source, "utf-8"), picks.subagent.id, picks.subagentThinking));
	return target;
}

async function setup(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	if (!ctx.hasUI) {
		ctx.ui.notify("/valium setup needs interactive mode. Headless installs use scripts/setup.sh.", "error");
		return;
	}

	const picks = await collect(ctx);
	if (!picks) return;

	if (!(await ctx.ui.confirm("Confirm", summary(picks)))) {
		ctx.ui.notify("Nothing written.", "info");
		return;
	}

	const written = [writeOrchestrator(picks), writeMemory(picks), writeSubagent(picks)].filter(Boolean);

	ctx.ui.notify(
		["Configuration written:", ...written.map((path) => `  ${path}`), "", "Run /reload, then /orchestrator on."].join("\n"),
		"info",
	);
}

function show(ctx: ExtensionContext): void {
	const orchestrator = readJson(join(agentDir(), "orchestrator.json"));
	const settings = readJson(join(agentDir(), "settings.json"));
	const memory = (settings["observational-memory"] ?? {}) as { models?: { observer?: unknown } };

	const render = (value: unknown): string => {
		const ref = value as ModelSlot | undefined;
		if (!ref || !ref.id) return "(unset)";

		const where = `${ref.provider ?? "?"}/${ref.id}`;
		return ref.thinking ? `${where}:${ref.thinking}` : where;
	};

	const agentPath = join(agentDir(), "agents", `${SUBAGENT}.md`);
	const source = existsSync(agentPath) ? agentPath : join(AGENTS_SOURCE, `${SUBAGENT}.md`);
	const body = existsSync(source) ? readFileSync(source, "utf-8").slice(0, 2000) : "";
	const agentModel = /^model:\s*(.+)$/m.exec(body)?.[1]?.trim() ?? "(inherits the session model)";

	ctx.ui.notify(
		[
			`planner    ${render(orchestrator.planner)}`,
			`executor   ${render(orchestrator.executor)}`,
			`memory     ${render(memory.models?.observer)}`,
			`subagent   ${agentModel}${existsSync(agentPath) ? " (override)" : ""}`,
			"",
			`config: ${join(agentDir(), "orchestrator.json")}`,
		].join("\n"),
		"info",
	);
}

export default function valium(pi: ExtensionAPI): void {
	pi.registerCommand("valium", {
		description: "VALIUM setup: choose the planner, executor, memory and subagent models",
		handler: async (args, ctx) => {
			const verb = (args ?? "").trim().split(/\s+/)[0] ?? "setup";

			if (verb === "show" || verb === "status") {
				show(ctx);
				return;
			}

			if (verb === "setup") {
				await setup(pi, ctx);
				return;
			}

			ctx.ui.notify(
				["usage: /valium [setup|show]", "  setup  choose planner, executor, memory and subagent models", "  show   print the effective model configuration"].join("\n"),
				"info",
			);
		},
	});
}
