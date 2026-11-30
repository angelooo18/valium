/**
 * command-code/orchestrator — one /model entry, two physical models.
 *
 *   planning / ready / replanning  ->  planner   (frontier, read-only)
 *   executing                      ->  executor  (cheap, full tools)
 *
 * route() is pure: it reads the phase and returns a model. Nothing changes the phase inside it,
 * so a request can never be routed by a half-updated state, and every tool continuation stays on
 * the model that started the phase (keeping the provider's prompt cache warm).
 *
 * The only edge into `executing` is plan_ready, and plan_ready refuses without a plan on the
 * branch. There is no path from a user message straight to the executor.
 */

import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { agentDir, DEFAULTS, loadConfig, type Config, type ModelRef } from "./config.js";
import { registerGates } from "./gates.js";
import { executorTools, plannerTools, promptFor, registerPlanTools } from "./plan.js";
import { isPlanning, reset, restore, state, transition, STATE_ENTRY } from "./state.js";

const STATUS_KEY = "orchestrator";

let config: Config = DEFAULTS;
let baseline: string[] | null = null;
let applied: string | null = null;
let lastStatus = "";

const catalog = new Map<string, Model<Api>>();

function model(ctx: ExtensionContext, ref: ModelRef): Model<Api> {
	const key = `${ref.provider}/${ref.id}`;
	const cached = catalog.get(key);
	if (cached) return cached;

	const found = ctx.modelRegistry.find(ref.provider, ref.id);
	if (!found) throw new Error(`orchestrator: ${key} is not in the catalog. Check /login and the model id.`);

	catalog.set(key, found);
	return found;
}

export default function orchestrator(pi: ExtensionAPI): void {
	config = loadConfig(process.cwd(), false);
	if (!config.enabled) return;

	registerPlanTools(pi, { config: () => config, persist, status: refreshStatus });
	registerGates(pi, { config: () => config, escalate, warn });

	registerRouter(pi);
	registerCommands(pi);
	registerHooks(pi);

	function persist(): void {
		pi.appendEntry(STATE_ENTRY, state());
	}

	function statusText(): string {
		const current = state();
		const parts = [`orchestrator: ${current.phase}`];

		if (current.plan) parts.push(`plan ${current.plan.path}`);
		if (current.escalations > 0) parts.push(`escalations ${current.escalations}`);

		const role = isPlanning(current.phase) ? config.planner : config.executor;
		parts.push(`${role.id}:${role.thinking}`);
		return parts.join(" · ");
	}

	function refreshStatus(ctx: ExtensionContext): void {
		const next = statusText();
		if (next === lastStatus) return;

		lastStatus = next;
		try {
			ctx.ui.setStatus(STATUS_KEY, next);
		} catch {
			// a footer is cosmetic; never fail a turn over it
		}
	}

	function warn(ctx: ExtensionContext, message: string): void {
		ctx.ui.notify(message, "warning");
	}

	function escalate(ctx: ExtensionContext, reason: string, evidence: string): void {
		if (state().phase !== "executing") return;

		transition("replanning", reason, { escalations: state().escalations + 1 });
		persist();
		refreshStatus(ctx);

		const plan = state().plan;
		const lines = [
			"ORCHESTRATOR: control returned to the planner.",
			`Reason: ${reason}`,
			`Evidence:\n${evidence || "(none captured)"}`,
			plan ? `Plan: ${plan.path} (hash ${plan.hash})` : "",
			plan?.acceptance ? `Frozen acceptance criteria:\n${plan.acceptance}` : "",
			"Revise the plan, then call plan_ready. Do not re-run the same step unchanged.",
		].filter(Boolean);

		const message = { customType: "orchestrator-escalation", display: false, content: lines.join("\n\n") };
		pi.sendMessage(message, { deliverAs: "steer" });
	}

	/** Swap the tool set only when the phase changes it. */
	function applyTools(): void {
		const base = baseline ?? pi.getActiveTools();
		if (base.length === 0) return;

		baseline = base;
		const phase = state().phase;
		if (phase === "off") return;

		const next = isPlanning(phase) ? plannerTools(config, base) : executorTools(base);
		const signature = next.join(",");
		if (signature === applied) return;

		applied = signature;
		pi.setActiveTools(next);
	}

	function registerRouter(pi: ExtensionAPI): void {
		pi.registerVirtualModel({
			provider: config.virtual.provider,
			id: config.virtual.id,
			name: config.virtual.name,
			thinkingLevels: ["low", "medium", "high", "xhigh"],
			contextWindow: config.virtual.contextWindow,
			maxTokens: config.virtual.maxTokens,
			route(request, ctx) {
				const role = isPlanning(state().phase) ? config.planner : config.executor;
				const level = role.thinking as ModelThinkingLevel;
				return { model: model(ctx, role), thinkingLevel: level };
			},
		});
	}

	function registerHooks(pi: ExtensionAPI): void {
		pi.on("session_start", async (_event, ctx) => {
			config = loadConfig(ctx.cwd, ctx.isProjectTrusted());
			catalog.clear();
			restore(entries(ctx));
			baseline = null;
			applied = null;
			lastStatus = "";

			await leaveVirtualModelIfDisarmed(pi, ctx);
			refreshStatus(ctx);
		});

		pi.on("model_select", async (_event, ctx) => {
			lastStatus = "";
			refreshStatus(ctx);
		});

		pi.on("before_agent_start", async (event, ctx) => {
			if (state().phase === "off") return;

			applyTools();
			const prompt = promptFor(state().phase, state().plan);
			const options = (event as unknown as { systemPromptOptions?: { sections?: Record<string, string> } })
				.systemPromptOptions;

			if (prompt && options?.sections) options.sections.orchestrator = prompt;

			refreshStatus(ctx);
		});
	}

	/** A resumed session can restore the virtual model while disarmed. Do not leave it there. */
	async function leaveVirtualModelIfDisarmed(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
		const selected = ctx.model;
		if (state().phase !== "off" || !selected) return;
		if (selected.provider !== config.virtual.provider || selected.id !== config.virtual.id) return;

		await trySet(pi, ctx, config.executor);
	}

	function registerCommands(pi: ExtensionAPI): void {
		const handlers: Record<string, (ctx: ExtensionContext, rest: string) => Promise<void>> = {
			on: async (ctx) => arm(pi, ctx),
			plan: async (ctx, rest) => arm(pi, ctx, rest),
			status: async (ctx) => show(ctx),
			off: async (ctx) => disarm(pi, ctx),
			reset: async (ctx) => clear(ctx),
		};

		pi.registerCommand("orchestrator", {
			description: "Phase-routed planner/executor: frontier plans, cheap model executes",
			handler: async (args, ctx) => {
				config = loadConfig(ctx.cwd, ctx.isProjectTrusted());
				catalog.clear();

				const raw = (args ?? "").trim();
				const words = raw.split(/\s+/).filter(Boolean);
				const verb = words[0] ?? "status";
				const rest = words.slice(1).join(" ");
				const handler = handlers[verb];

				if (!handler) {
					ctx.ui.notify(usage(), "info");
					return;
				}

				await handler(ctx, rest);
			},
		});
	}

	function usable(ctx: ExtensionContext): boolean {
		const same = config.planner.provider === config.executor.provider && config.planner.id === config.executor.id;
		if (same) {
			ctx.ui.notify("orchestrator: planner and executor are the same model, so the split does nothing.", "error");
			return false;
		}

		for (const role of [config.planner, config.executor]) {
			if (ctx.modelRegistry.find(role.provider, role.id)) continue;
			ctx.ui.notify(`orchestrator: ${role.provider}/${role.id} is unavailable. Check /login.`, "error");
			return false;
		}

		return true;
	}

	async function arm(pi: ExtensionAPI, ctx: ExtensionContext, task = ""): Promise<void> {
		if (!usable(ctx)) return;

		const current = pi.getActiveTools();
		if (current.length > 0) baseline = current;

		const selected = ctx.modelRegistry.find(config.virtual.provider, config.virtual.id);
		if (selected) await pi.setModel(selected);

		transition("planning", "armed");
		persist();
		refreshStatus(ctx);

		const armed = `orchestrator armed: ${config.planner.id} -> ${config.executor.id}`;
		ctx.ui.notify(task ? armed : `${armed}\nDescribe the task to start planning.`, "info");

		if (task) {
			pi.sendUserMessage(task);
			return;
		}

		if (!selected) tellToPick(ctx);
	}

	async function disarm(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
		transition("off", "disarmed");
		persist();

		if (baseline?.length) pi.setActiveTools(baseline);
		applied = null;

		// Leaving the virtual model selected would mean "answer without a plan", which is the
		// bypass this command exists to remove.
		const released = await releaseModel(ctx);
		refreshStatus(ctx);

		ctx.ui.notify(
			released
				? `orchestrator off. Switched to ${config.executor.provider}/${config.executor.id}.`
				: "orchestrator off. Switch off the orchestrator model with /model.",
			"info",
		);
	}

	async function releaseModel(ctx: ExtensionContext): Promise<boolean> {
		try {
			return await pi.setModel(model(ctx, config.executor));
		} catch {
			return false;
		}
	}

	function show(ctx: ExtensionContext): void {
		const current = state();
		const lines = [
			statusText(),
			`planner:  ${config.planner.provider}/${config.planner.id}:${config.planner.thinking}`,
			`executor: ${config.executor.provider}/${config.executor.id}:${config.executor.thinking}`,
			`phase:    ${current.phase}`,
			current.plan ? `plan:     ${current.plan.path} (${current.plan.hash})` : "plan:     none",
			current.plan ? `files:    ${current.plan.files.join(", ")}` : "",
			...current.transitions.slice(-4).map((item) => `move:     ${item.from} -> ${item.to}: ${item.reason}`),
			"",
			usage(),
		].filter((line) => line !== "");

		ctx.ui.notify(lines.join("\n"), "info");
	}

	function clear(ctx: ExtensionContext): void {
		reset();
		persist();
		lastStatus = "";
		refreshStatus(ctx);
		ctx.ui.notify("orchestrator reset: no plan, no failures, phase off. Plan files on disk are untouched.", "info");
	}
}

async function trySet(pi: ExtensionAPI, ctx: ExtensionContext, ref: ModelRef): Promise<boolean> {
	try {
		const found = ctx.modelRegistry.find(ref.provider, ref.id);
		return found ? await pi.setModel(found) : false;
	} catch {
		return false;
	}
}

function tellToPick(ctx: ExtensionContext): void {
	const target = `${config.virtual.provider}/${config.virtual.id}`;
	ctx.ui.notify(`Pick ${target} from /model to activate routing.`, "info");
}

function entries(ctx: ExtensionContext): readonly unknown[] {
	const manager = ctx.sessionManager as unknown as { getEntries?: () => readonly unknown[] };
	return manager.getEntries?.() ?? [];
}

function usage(): string {
	return [
		"/orchestrator on        arm: planning phase first",
		"/orchestrator plan <t>  arm and send the task",
		"/orchestrator status    phase, models, plan, transitions",
		"/orchestrator off       disarm and leave the virtual model",
		"/orchestrator reset     forget the plan and failures",
		`config: ${agentDir()}/orchestrator.json`,
	].join("\n");
}
