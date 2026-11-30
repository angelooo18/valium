/**
 * The plan gate: the four tools, the quality floor, and the per-phase tool sets.
 *
 * plan_write is the only thing that can arm execution, and it refuses to move the phase when
 * the plan does not clear the floor. The acceptance text is frozen at that moment, so a later
 * review grades the agreed criteria instead of a reinterpretation.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Config, Phase } from "./config.js";
import type { Plan } from "./state.js";
import { state, transition } from "./state.js";

export const PLAN_TOOLS = ["plan_write", "plan_ready", "plan_status"];
export const EXEC_TOOLS = ["escalate", "plan_status"];
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

const PLANNER = [
	"You are the planner. You are read-only in this phase: no edit, no write, no bash.",
	"Explore with read/grep/find/ls, delegate wide sweeps to a subagent, then write one plan with plan_write.",
	"Call plan_ready when it is ready.",
	"The plan must name every file you expect to change and the exact commands that prove the work.",
	"If the request is a question, a review, or an explanation that needs no code change, answer it directly.",
].join("\n");

const REPLANNER = [
	"You are the planner, and control came back because the executor hit a blocker.",
	"Read the evidence, then revise the plan: say what changes and why. Do not restate the original plan.",
	"Call plan_ready when the revision is ready. The executor already has the working tree.",
].join("\n");

const EXECUTOR = [
	"You are the executor. Follow the plan you were handed.",
	"Its acceptance criteria are frozen: grade yourself against that text, not a reinterpretation.",
	"Prefer running the plan's verification commands over describing what they would do.",
	"Call escalate when a check fails twice, when reality contradicts the plan, or when a design",
	"choice the plan left open has to be made. Do not improvise around a blocker.",
	"Finish with what changed, the commands you ran and their exit codes, and anything unverified.",
].join("\n");

type PromptBuilder = (where: string, acceptance: string) => string;

const PROMPTS: Partial<Record<Phase, PromptBuilder>> = {
	planning: (where) => PLANNER + where,
	replanning: (where) => REPLANNER + where,
	ready: (where) => `${PLANNER}${where}\nThe plan is written but not handed over. Call plan_ready.`,
	executing: (where, acceptance) => `${EXECUTOR}${where}\nFrozen acceptance criteria:\n${acceptance}`,
};

export function promptFor(phase: Phase, plan: Plan | null): string | undefined {
	const build = PROMPTS[phase];
	if (!build) return undefined;

	const where = plan ? `\nActive plan: ${plan.path} (hash ${plan.hash}).` : "";
	return build(where, plan?.acceptance.trim() || "(none recorded)");
}

/** Tools the planner keeps: the allow-list plus its own plan tools. */
export function plannerTools(config: Config, baseline: readonly string[]): string[] {
	const allowed = new Set([...config.planningTools, ...PLAN_TOOLS]);
	const kept = baseline.filter((name) => allowed.has(name));
	return [...new Set([...kept, ...PLAN_TOOLS])];
}

/** Tools the executor keeps: everything it had, plus the way back. */
export function executorTools(baseline: readonly string[]): string[] {
	return [...new Set([...baseline, ...EXEC_TOOLS])];
}

export interface PlanDeps {
	config: () => Config;
	persist: () => void;
	status: (ctx: ExtensionContext) => void;
}

function textOf(body: string, details: Record<string, unknown> = {}) {
	return { content: [{ type: "text" as const, text: body }], details };
}

function headings(markdown: string): Set<string> {
	const found = new Set<string>();

	for (const line of markdown.split(/\r?\n/)) {
		const match = /^#{1,3}\s+(.*)$/.exec(line);
		if (match) found.add((match[1] ?? "").trim().toLowerCase());
	}

	return found;
}

function section(markdown: string, name: string): string {
	const lines = markdown.split(/\r?\n/);
	const wanted = name.trim().toLowerCase();
	let start = -1;
	let level = 0;

	for (const [index, line] of lines.entries()) {
		const match = /^(#{1,3})\s+(.*)$/.exec(line);
		if (!match) continue;

		const depth = (match[1] ?? "#").length;
		const title = (match[2] ?? "").trim().toLowerCase();

		if (start === -1 && title === wanted) {
			start = index + 1;
			level = depth;
			continue;
		}

		if (start !== -1 && depth <= level) return lines.slice(start, index).join("\n").trim();
	}

	return start === -1 ? "" : lines.slice(start).join("\n").trim();
}

function digest(content: string): string {
	const full = createHash("sha256").update(content).digest("hex");
	return full.slice(0, 12);
}

function rejection(reasons: readonly string[]): string {
	return ["PLAN REJECTED. Nothing was written and the phase did not change.", ...reasons.map((line) => `- ${line}`)].join("\n");
}

function problems(content: string, files: string[], config: Config): string[] {
	const chars = content.trim().length;
	const lineCount = content.split(/\r?\n/).filter((line) => line.trim()).length;
	const present = headings(content);
	const missing = config.requiredSections.filter((name) => !present.has(name.trim().toLowerCase()));
	const checks: Array<[boolean, string]> = [
		[files.length === 0, "`files` is empty: list every path the work will touch"],
		[chars < config.minPlanChars, `${chars} characters (floor ${config.minPlanChars})`],
		[lineCount < config.minPlanLines, `${lineCount} lines (floor ${config.minPlanLines})`],
		[missing.length > 0, `missing sections: ${missing.join(", ")}`],
	];

	return checks.filter(([fails]) => fails).map(([, message]) => message);
}

export function registerPlanTools(pi: ExtensionAPI, deps: PlanDeps): void {
	pi.registerTool({
		name: "plan_write",
		label: "Write Plan",
		description: "Planner only. Write the implementation plan to disk and arm it for handoff.",
		promptSnippet: "Write the implementation plan and arm it for handoff",
		promptGuidelines: [
			"Use plan_write once per plan revision, with the complete markdown plan, then call plan_ready.",
			"plan_write must list every file the work will touch in `files`; edits outside that list are flagged.",
		],
		parameters: Type.Object({
			slug: Type.String({ description: "Kebab-case plan name, e.g. signup-validation" }),
			files: Type.Array(Type.String(), { description: "Paths the plan expects to change" }),
			content: Type.String({ description: "Full markdown plan" }),
		}),
		defaultActive: false,
		async execute(_call, params, _signal, _update, ctx) {
			const config = deps.config();
			const slug = String(params.slug ?? "").trim();
			const content = String(params.content ?? "");
			const declared = params.files ?? [];
			const files = declared.map((file) => String(file).trim()).filter(Boolean);

			if (!SLUG.test(slug)) return textOf(`PLAN REJECTED: "${slug}" is not kebab-case.`);

			const rejected = problems(content, files, config);
			if (rejected.length > 0) return textOf(rejection(rejected));

			const root = resolve(ctx.cwd);
			const target = resolve(root, config.planDir, `${slug}.md`);
			const escapes = relative(root, target).startsWith(`..${sep}`);
			if (escapes) return textOf("PLAN REJECTED: the path escapes the project.");

			mkdirSync(dirname(target), { recursive: true });
			writeFileSync(target, content.endsWith("\n") ? content : `${content}\n`, "utf-8");

			const plan: Plan = {
				slug,
				path: relative(root, target),
				files,
				acceptance: section(content, "Verification"),
				hash: digest(content),
			};

			transition("ready", `plan ${slug} written`, { plan });
			deps.persist();
			deps.status(ctx);

			const body = [
				`Plan written to ${plan.path} (hash ${plan.hash}).`,
				`Frozen acceptance criteria:\n${plan.acceptance || "(no Verification content)"}`,
				"Call plan_ready with a summary to hand control to the executor.",
			].join("\n\n");

			return textOf(body, { plan });
		},
	});

	pi.registerTool({
		name: "plan_ready",
		label: "Plan Ready",
		description: "Planner only. Hand the written plan to the executor.",
		promptSnippet: "Hand the written plan to the executor",
		parameters: Type.Object({
			summary: Type.String({ description: "One paragraph: what the executor must achieve" }),
		}),
		defaultActive: false,
		async execute(_call, params, _signal, _update, ctx) {
			const current = state();
			const plan = current.plan;

			if (!plan) return textOf("No plan on this branch. Call plan_write first.");
			if (current.phase === "executing") return textOf("Already executing. Call escalate to change direction.");
			if (!existsSync(resolve(ctx.cwd, plan.path))) return textOf(`Plan file ${plan.path} is missing. Rewrite it.`);

			transition("executing", "plan handed over");
			deps.persist();
			deps.status(ctx);

			const body = [
				`Control handed to the executor. Plan: ${plan.path} (hash ${plan.hash}).`,
				`Summary: ${String(params.summary ?? "").trim() || "(none)"}`,
				`Files:\n${plan.files.map((file) => `- ${file}`).join("\n")}`,
				`Frozen acceptance criteria:\n${plan.acceptance || "(see the plan's Verification section)"}`,
				readFileSync(resolve(ctx.cwd, plan.path), "utf-8"),
			].join("\n\n");

			return textOf(body, { plan });
		},
	});

	pi.registerTool({
		name: "escalate",
		label: "Escalate",
		description: "Executor only. Return control to the planner with blocking evidence.",
		promptSnippet: "Return control to the planner with blocking evidence",
		parameters: Type.Object({
			reason: Type.String({ description: "The blocker, in one sentence" }),
			evidence: Type.String({ description: "Commands run, their output, and the files involved" }),
		}),
		defaultActive: false,
		async execute(_call, params, _signal, _update, ctx) {
			const reason = String(params.reason ?? "").trim() || "no reason given";
			const evidence = String(params.evidence ?? "").trim() || "(none given)";

			transition("replanning", reason, { escalations: state().escalations + 1 });
			deps.persist();
			deps.status(ctx);

			const body = [
				`Control returned to the planner. Reason: ${reason}`,
				`Evidence:\n${evidence}`,
				"Revise the plan, then call plan_ready. Do not re-run the same step unchanged.",
			].join("\n\n");

			return textOf(body, { phase: "replanning" });
		},
	});

	pi.registerTool({
		name: "plan_status",
		label: "Plan Status",
		description: "Read the current phase, plan and escalation count.",
		promptSnippet: "Read the orchestrator phase and plan",
		parameters: Type.Object({}),
		defaultActive: false,
		async execute() {
			const current = state();
			const recent = current.transitions.slice(-3).map((item) => `${item.from} -> ${item.to}: ${item.reason}`);
			const body = [
				`phase: ${current.phase}`,
				`plan: ${current.plan ? current.plan.path : "none"}`,
				`escalations: ${current.escalations}`,
				...(recent.length > 0 ? ["recent:", ...recent] : []),
			].join("\n");

			return textOf(body, { state: current });
		},
	});
}
