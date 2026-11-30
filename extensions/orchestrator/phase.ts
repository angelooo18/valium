/**
 * Phase behaviour: which tools the model gets, and what it is told about its job.
 *
 * The prompt sections are deliberately short. They are re-sent on every request of the
 * phase, and the planner runs on the expensive model - the cheapest prompt is the one that
 * is never repeated.
 */

import type { OrchestratorConfig, Phase } from "./config.js";
import type { PlanRecord } from "./state.js";

export const PLAN_TOOLS = ["plan_write", "plan_ready", "plan_status"] as const;
export const EXEC_TOOLS = ["escalate", "plan_status"] as const;

const PLANNER_PROMPT = `You are the planner. You are read-only: you cannot edit files in this phase.
Explore with read/grep/find/ls, delegate wide sweeps to the scout agent, then write one concrete plan with plan_write and call plan_ready.
The plan must name every file you expect to change and the exact commands that prove the work.
If the request is a question, a code review, or an explanation that needs no code change, answer it directly - do not write a plan.`;

const REPLANNER_PROMPT = `You are the planner, and control has come back to you because the executor hit a blocker.
Read the blocking evidence, then revise the plan: say what changes and why. Do not restate the original plan.
Call plan_ready when the revision is ready. Keep it short - the executor already has the working tree.`;

const EXECUTOR_PROMPT = `You are the executor. Follow the plan that was handed to you.
Its acceptance criteria are frozen: grade yourself against what the plan says, not against a reinterpretation of it.
Use bash/edit/write freely, and prefer running the plan's verification commands over describing what they would do.
Call escalate with the evidence if a check fails twice, if reality contradicts the plan, or if you must make a design choice the plan does not settle. Do not improvise around a blocker.
Finish with: what changed, the commands you ran with their exit codes, and anything left unverified.`;

export function promptFor(phase: Phase, plan: PlanRecord | null): string | undefined {
	const where = plan ? `\nActive plan: ${plan.path} (hash ${plan.hash}).` : "";
	switch (phase) {
		case "planning":
			return `${PLANNER_PROMPT}${where}`;
		case "ready":
			return `${PLANNER_PROMPT}${where}\nThe plan is written but execution has not started. Call plan_ready to hand it over.`;
		case "replanning":
			return `${REPLANNER_PROMPT}${where}`;
		case "executing":
			return `${EXECUTOR_PROMPT}${where}\nFrozen acceptance criteria:\n${
				plan?.acceptance?.trim() || "(none recorded - treat the plan's Verification section as authoritative)"
			}`;
		default:
			return undefined;
	}
}

/** Tool names the planner keeps: the configured allow-list, plus the orchestrator's own plan tools. */
export function plannerToolSet(cfg: OrchestratorConfig, baseline: readonly string[]): string[] {
	const allowed = new Set<string>([...cfg.planningTools, ...PLAN_TOOLS]);
	const filtered = baseline.filter((name) => allowed.has(name));
	// Orchestrator tools are registered inactive, so they are not in the baseline.
	for (const name of PLAN_TOOLS) filtered.push(name);
	return [...new Set(filtered)];
}

/** Tool names the executor gets: everything it had before, plus the escalation escape hatch. */
export function executorToolSet(baseline: readonly string[]): string[] {
	return [...new Set([...baseline, ...EXEC_TOOLS])];
}

export function statusLine(phase: Phase, plan: PlanRecord | null): string {
	switch (phase) {
		case "off":
			return "off";
		case "planning":
			return "planning";
		case "ready":
			return "plan ready";
		case "executing":
			return plan ? `executing · ${plan.slug}` : "executing";
		case "replanning":
			return "replanning";
	}
}
