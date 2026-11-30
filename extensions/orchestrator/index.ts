/**
 * commandcode-orchestrator - a phase-routed planner/executor for pi.
 *
 * One `/model` entry (`command-code/orchestrator`) that dispatches every request to one of
 * two physical models:
 *
 *   planning / replanning / plan-ready  -> the planner   (frontier, read-only tools)
 *   executing / off                     -> the executor  (cheap, full tools)
 *
 * The frontmatter of the design, in one place:
 *
 *  - The planner never edits. Tool gating removes edit/write/bash for the whole phase, so
 *    "plan first" is enforced by the harness, not by a prompt asking nicely.
 *  - The executor never replans. It can only call `escalate`, which is the single edge back
 *    to the planner. Escalation is also triggered mechanically: the same command failing
 *    `repeatFailure` times, an edit outside the plan's file list, or a verifier FAIL.
 *  - Acceptance criteria are frozen at plan_write and handed to the executor verbatim, so a
 *    later review compares against the agreed text instead of a reinterpretation.
 *  - Nothing here rewrites the transcript or touches compaction. Both models share one
 *    session, so observational memory observes the planning *and* the execution in a single
 *    ledger, and the provider's prompt cache stays valid inside each phase.
 *
 * Credit safety is a design constraint, not a feature: the frontier model is only asked at
 * phase boundaries, it never receives the executor's tool output by construction (it is not
 * the model making those requests), and `/orchestrator off` returns to the plain model.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULTS, loadConfig, type OrchestratorConfig } from "./config.js";
import { registerGates } from "./gates.js";
import { executorToolSet, plannerToolSet, promptFor, statusLine } from "./phase.js";
import { deepseekWindow, hasTimeOfDayPricing } from "./rate.js";
import { activeModelLabel, clearModelCache, registerRouter, resolveModel } from "./router.js";
import { getState, isPlannerPhase, resetState, restoreState, setState, transition, STATE_ENTRY } from "./state.js";
import { registerTools } from "./tools.js";

const STATUS_KEY = "orchestrator";

let cfg: OrchestratorConfig = DEFAULTS;
/** Tools the session had before we started gating. `null` means "not captured yet". */
let baselineTools: string[] | null = null;
/** Signature of the tool set currently applied, so an unchanged set costs nothing. */
let appliedTools: string | null = null;
/** Last status line written, so identical status does not redraw the footer every turn. */
let lastStatus = "";

export default function orchestrator(pi: ExtensionAPI): void {
	cfg = loadConfig(process.cwd(), false);
	if (!cfg.enabled) return;

	registerRouter(pi, () => cfg);

	function persist(): void {
		pi.appendEntry(STATE_ENTRY, getState());
	}

	/** Swap the tool set only when the phase changed the set itself. */
	function applyTools(plannerSide: boolean): void {
		const base = baselineTools ?? pi.getActiveTools();
		if (base.length > 0) baselineTools = base;
		if (base.length === 0) return;
		const next = plannerSide ? plannerToolSet(cfg, base) : executorToolSet(base);
		const signature = next.join(",");
		if (signature === appliedTools) return;
		appliedTools = signature;
		pi.setActiveTools(next);
	}

	function statusText(): string {
		const state = getState();
		const plannerSide = isPlannerPhase(state.phase) || state.phase === "ready";
		const head = `orchestrator: ${statusLine(state.phase, state.plan)} · ${activeModelLabel(cfg)}`;
		const parts = [head];

		if (state.plan) parts.push(`plan ${state.plan.path}`);
		if (state.escalations > 0) parts.push(`escalations ${state.escalations}`);

		if (cfg.peakNotice && !plannerSide && hasTimeOfDayPricing(cfg.executor.provider, cfg.executor.id)) {
			parts.push(deepseekWindow().next);
		}
		return parts.join(" · ");
	}

	function refreshStatus(ctx: ExtensionContext): void {
		try {
			const next = statusText();
			if (next === lastStatus) return;
			lastStatus = next;
			ctx.ui.setStatus(STATUS_KEY, next);
		} catch {
			// status is cosmetic; never break a turn over it
		}
	}

	function escalate(ctx: ExtensionContext, reason: string, evidence: string): void {
		const state = getState();
		if (state.phase !== "executing") return;
		transition("replanning", reason, { escalations: state.escalations + 1 });
		persist();
		refreshStatus(ctx);

		try {
			pi.sendMessage(
				{
					customType: "orchestrator-escalation",
					display: false,
					content: [
						"ORCHESTRATOR: control returned to the planner.",
						`Reason: ${reason}`,
						`Evidence:\n${evidence || "(none captured)"}`,
						state.plan ? `Plan: ${state.plan.path} (hash ${state.plan.hash})` : "",
						state.plan?.acceptance ? `Frozen acceptance criteria:\n${state.plan.acceptance}` : "",
						"Revise the plan, then call plan_ready. Do not re-run the same step unchanged.",
					]
						.filter((line) => line.length > 0)
						.join("\n\n"),
				},
				{ deliverAs: "steer" },
			);
		} catch {
			// the phase flip alone still routes the next request to the planner
		}
	}

	function warn(ctx: ExtensionContext, message: string): void {
		try {
			ctx.ui.notify(message, "info");
		} catch {
			// ignore
		}
	}

	registerTools(pi, { cfg: () => cfg, persist, refreshStatus });
	registerGates(pi, { cfg: () => cfg, escalate, warn });

	// ---------------------------------------------------------------- session state

	const entries = (ctx: ExtensionContext): readonly unknown[] => {
		try {
			const manager = ctx.sessionManager as unknown as { getEntries?: () => readonly unknown[] };
			return manager.getEntries?.() ?? [];
		} catch {
			return [];
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		cfg = loadConfig(ctx.cwd, safeTrusted(ctx));
		clearModelCache();
		restoreState(entries(ctx));
		baselineTools = null;
		appliedTools = null;
		lastStatus = "";

		// A resumed session can restore the virtual model while the orchestrator is off.
		// Leaving it there would route every request to the executor with no plan.
		const selected = ctx.model;
		if (
			getState().phase === "off" &&
			selected &&
			selected.provider === cfg.virtual.provider &&
			selected.id === cfg.virtual.id
		) {
			try {
				await pi.setModel(resolveModel(ctx, cfg.executor.provider, cfg.executor.id));
			} catch {
				// the router still falls back to the executor, with a notice below
			}
		}
		refreshStatus(ctx);
	});

	pi.on("model_select", async (_event, ctx) => {
		refreshStatus(ctx);
	});

	// ---------------------------------------------------------------- phase gating

	pi.on("before_agent_start", async (event, ctx) => {
		const state = getState();
		if (state.phase === "off") return;

		applyTools(isPlannerPhase(state.phase) || state.phase === "ready");

		const prompt = promptFor(state.phase, state.plan);
		const options = (event as unknown as { systemPromptOptions?: { sections?: Record<string, string> } })
			.systemPromptOptions;
		if (prompt && options?.sections) options.sections.orchestrator = prompt;

		refreshStatus(ctx);
		return undefined;
	});

	// ---------------------------------------------------------------- commands

	const usage = [
		"/orchestrator on        arm: planning phase, planner model first",
		"/orchestrator plan <t>  arm and send the task",
		"/orchestrator status    phase, models, plan",
		"/orchestrator off       stop gating and return to the plain model",
		"/orchestrator reset     forget the plan and start clean",
	].join("\n");

	pi.registerCommand("orchestrator", {
		description: "Phase-routed planner/executor: frontier plans, cheap model executes",
		handler: async (args, ctx) => {
			cfg = loadConfig(ctx.cwd, safeTrusted(ctx));
			clearModelCache();
			const [verb = "status", ...rest] = (args ?? "").trim().split(/\s+/);
			const tail = (args ?? "").trim().slice(verb.length).trim();

			if (verb === "on" || verb === "plan") {
				if (cfg.planner.id === cfg.executor.id && cfg.planner.provider === cfg.executor.provider) {
					ctx.ui.notify(
						`orchestrator: planner and executor are the same model (${cfg.planner.id}). A phase split on one model buys nothing - point them at different models in orchestrator.json.`,
						"error",
					);
					return;
				}

				for (const role of [cfg.planner, cfg.executor]) {
					const resolved = ctx.modelRegistry.find(role.provider, role.id);
					if (!resolved) {
						ctx.ui.notify(
							`orchestrator: ${role.provider}/${role.id} is not available. Check the provider login or fix orchestrator.json.`,
							"error",
						);
						return;
					}
				}

				const current = pi.getActiveTools();
				if (current.length > 0) baselineTools = current;

				let selected = "";
				try {
					const virtual = resolveModel(ctx, cfg.virtual.provider, cfg.virtual.id);
					const ok = await pi.setModel(virtual);
					selected = ok ? cfg.virtual.id : "";
				} catch {
					selected = "";
				}

				setState({ phase: "planning" });
				persist();
				refreshStatus(ctx);

				ctx.ui.notify(
					[
						`orchestrator armed: planner ${cfg.planner.id}:${cfg.planner.thinking} -> executor ${cfg.executor.id}:${cfg.executor.thinking}`,
						selected
							? `model: ${cfg.virtual.provider}/${selected}`
							: `pick ${cfg.virtual.provider}/${cfg.virtual.id} from /model to activate routing`,
					].join("\n"),
					"info",
				);

				if (verb === "plan") {
					const task = tail.replace(/^plan\s+/, "").trim();
					if (!task) {
						ctx.ui.notify(usage, "info");
						return;
					}
					pi.sendUserMessage(task);
				}
				return;
			}

			if (verb === "off") {
				setState({ phase: "off" });
				persist();
				if (baselineTools && baselineTools.length > 0) pi.setActiveTools(baselineTools);
				appliedTools = null;

				// Leave the virtual model as well. `command-code/orchestrator` means "always plan
				// first"; keeping it selected after disarming would route straight to the executor
				// with no plan, which is exactly the bypass this command is supposed to remove.
				let released = false;
				try {
					released = await pi.setModel(resolveModel(ctx, cfg.executor.provider, cfg.executor.id));
				} catch {
					released = false;
				}

				refreshStatus(ctx);
				ctx.ui.notify(
					released
						? `orchestrator off. Tool gating released; switched to ${cfg.executor.provider}/${cfg.executor.id}.`
						: "orchestrator off. Tool gating released. Switch off the command-code/orchestrator model with /model.",
					"info",
				);
				return;
			}

			if (verb === "reset") {
				resetState();
				persist();
				refreshStatus(ctx);
				ctx.ui.notify("orchestrator reset: no plan, no failures, phase off. Plan files on disk are untouched.", "info");
				return;
			}

			if (verb === "status" || rest.length === 0) {
				const state = getState();
				const lines = [
					statusText(),
					`planner:  ${cfg.planner.provider}/${cfg.planner.id}:${cfg.planner.thinking}`,
					`executor: ${cfg.executor.provider}/${cfg.executor.id}:${cfg.executor.thinking}`,
					`phase:    ${state.phase}${state.plan ? ` (plan ${state.plan.path}, hash ${state.plan.hash})` : ""}`,
				];
				if (state.plan) lines.push(`files:    ${state.plan.files.join(", ")}`);
				if (state.escalations > 0) lines.push(`escalations: ${state.escalations}`);
				const recent = state.transitions.slice(-4).map((t) => `${t.from} -> ${t.to}: ${t.reason}`);
				if (recent.length > 0) lines.push("transitions:", ...recent.map((line) => `  ${line}`));
				const window = deepseekWindow();
				lines.push(`executor billing: ${window.peak ? "PEAK (full price)" : "off-peak (half price)"} - ${window.next}`);
				lines.push("", usage);
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			ctx.ui.notify(`unknown subcommand "${verb}"\n\n${usage}`, "info");
		},
	});
}

function safeTrusted(ctx: ExtensionContext): boolean {
	try {
		return ctx.isProjectTrusted();
	} catch {
		return false;
	}
}
