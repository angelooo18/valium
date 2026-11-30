/**
 * The plan gate.
 *
 * plan_write  - the planner submits the plan. Nothing else arms execution, so the phase
 *               cannot be flipped by an assistant message that merely claims a plan exists.
 * plan_ready  - hands the frozen plan to the executor.
 * escalate    - the executor returns control to the planner with evidence.
 * plan_status - cheap read of the current phase, for both sides.
 *
 * `plan_write` enforces a floor (size, line count, required sections) and refuses to move
 * the phase when the plan does not clear it. The acceptance criteria are extracted and
 * frozen at that moment: later reviews grade against this text, not against the planner's
 * memory of it.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { OrchestratorConfig } from "./config.js";
import type { PlanRecord } from "./state.js";
import { getState, setState, transition } from "./state.js";

export interface ToolDeps {
	cfg: () => OrchestratorConfig;
	persist: () => void;
	refreshStatus: (ctx: ExtensionContext) => void;
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

function text(value: string, details: Record<string, unknown> = {}) {
	return { content: [{ type: "text" as const, text: value }], details };
}

/** Extract a markdown section body by heading name (case-insensitive, `#`..`###`). */
export function extractSection(markdown: string, heading: string): string | undefined {
	const lines = markdown.split(/\r?\n/);
	const wanted = heading.trim().toLowerCase();
	let start = -1;
	let level = 0;
	for (let i = 0; i < lines.length; i += 1) {
		const match = /^(#{1,3})\s+(.*)$/.exec(lines[i] ?? "");
		if (!match) continue;
		if (start === -1) {
			if ((match[2] ?? "").trim().toLowerCase() === wanted) {
				start = i + 1;
				level = (match[1] ?? "#").length;
			}
		} else if ((match[1] ?? "#").length <= level) {
			return lines.slice(start, i).join("\n").trim();
		}
	}
	return start === -1 ? undefined : lines.slice(start).join("\n").trim();
}

function missingSections(markdown: string, required: readonly string[]): string[] {
	const present = new Set<string>();
	for (const line of markdown.split(/\r?\n/)) {
		const match = /^#{1,3}\s+(.*)$/.exec(line);
		if (match) present.add((match[1] ?? "").trim().toLowerCase());
	}
	return required.filter((section) => !present.has(section.trim().toLowerCase()));
}

function insideRoot(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (!rel.startsWith("..") && !rel.startsWith(`..${sep}`));
}

export function registerTools(pi: ExtensionAPI, deps: ToolDeps): void {
	pi.registerTool({
		name: "plan_write",
		label: "Write Plan",
		description:
			"Planner only. Write the implementation plan to disk and arm it for review. Rejected if the plan is too small or misses a required section.",
		promptSnippet: "Write the implementation plan (planner phase) and arm it for execution",
		promptGuidelines: [
			"Use plan_write once per plan revision, with the complete markdown plan, then call plan_ready.",
			"plan_write must list every file the work will touch in `files`; the executor's edits are checked against that list.",
		],
		parameters: Type.Object({
			slug: Type.String({ description: "Short kebab-case plan name, e.g. 'signup-validation'" }),
			files: Type.Array(Type.String(), {
				description: "Paths the plan expects to change, relative to the project root or absolute",
			}),
			content: Type.String({ description: "The full markdown plan" }),
		}),
		defaultActive: false,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const cfg = deps.cfg();
			const slug = String(params.slug ?? "").trim();
			const content = String(params.content ?? "");
			const files = (params.files ?? []).map((f) => String(f).trim()).filter((f) => f.length > 0);

			if (!SLUG.test(slug)) {
				return text(`PLAN REJECTED: slug "${slug}" must be kebab-case (a-z, 0-9, -).`);
			}
			if (files.length === 0) {
				return text("PLAN REJECTED: `files` is empty. List every path the work will touch.");
			}

			const chars = content.trim().length;
			const nonEmptyLines = content.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
			const missing = missingSections(content, cfg.requiredSections);
			const problems: string[] = [];
			if (chars < cfg.minPlanChars) problems.push(`${chars} chars (floor ${cfg.minPlanChars})`);
			if (nonEmptyLines < cfg.minPlanLines) problems.push(`${nonEmptyLines} lines (floor ${cfg.minPlanLines})`);
			if (missing.length > 0) problems.push(`missing sections: ${missing.join(", ")}`);
			if (problems.length > 0) {
				return text(
					[
						"PLAN REJECTED - nothing was written and the phase did not change.",
						...problems.map((problem) => `- ${problem}`),
						"Rewrite the plan with the required sections and call plan_write again.",
					].join("\n"),
				);
			}

			const root = resolve(ctx.cwd);
			const target = resolve(root, cfg.planDir, `${slug}.md`);
			if (!insideRoot(root, target)) {
				return text(`PLAN REJECTED: ${relative(root, target)} escapes the project root.`);
			}

			mkdirSync(dirname(target), { recursive: true });
			writeFileSync(target, content.endsWith("\n") ? content : `${content}\n`, "utf-8");

			const plan: PlanRecord = {
				slug,
				path: relative(root, target),
				files,
				acceptance: extractSection(content, "Verification") ?? "",
				hash: createHash("sha256").update(content).digest("hex").slice(0, 12),
			};
			transition("ready", `plan "${slug}" written (${chars} chars, ${files.length} files)`, { plan });
			deps.persist();
			deps.refreshStatus(ctx);

			return text(
				[
					`Plan written to ${plan.path} (hash ${plan.hash}).`,
					`Frozen acceptance criteria:\n${plan.acceptance || "(no ## Verification section content)"}`,
					"Call plan_ready with a one-paragraph summary to hand control to the executor.",
				].join("\n\n"),
				{ plan },
			);
		},
	});

	pi.registerTool({
		name: "plan_ready",
		label: "Plan Ready",
		description:
			"Planner only. Hand the written plan to the executor. Requires a plan written by plan_write on this branch.",
		promptSnippet: "Hand the written plan to the executor",
		promptGuidelines: ["Use plan_ready after plan_write, once the plan is complete and specific."],
		parameters: Type.Object({
			summary: Type.String({ description: "One paragraph: what the executor must achieve" }),
		}),
		defaultActive: false,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const state = getState();
			const plan = state.plan;
			if (!plan) {
				return text("No plan on this branch. Call plan_write first.");
			}
			if (state.phase === "executing") {
				return text("Already executing. To change direction, call escalate with the reason.");
			}
			if (!existsSync(resolve(ctx.cwd, plan.path))) {
				return text(`Plan file ${plan.path} is missing. Rewrite it with plan_write.`);
			}

			transition("executing", "plan handed to the executor");
			deps.persist();
			deps.refreshStatus(ctx);

			return text(
				[
					`Control handed to the executor. Plan: ${plan.path} (hash ${plan.hash}).`,
					`Summary: ${String(params.summary ?? "").trim() || "(none)"}`,
					`Files the plan covers:\n${plan.files.map((f) => `- ${f}`).join("\n")}`,
					`Frozen acceptance criteria:\n${plan.acceptance || "(see the plan's Verification section)"}`,
					null,
					readFileSync(resolve(ctx.cwd, plan.path), "utf-8"),
				]
					.filter((part) => part !== null)
					.join("\n"),
				{ plan, phase: "executing" },
			);
		},
	});

	pi.registerTool({
		name: "escalate",
		label: "Escalate",
		description:
			"Executor only. Return control to the planner with evidence: a check that failed twice, reality contradicting the plan, or an undecided design choice.",
		promptSnippet: "Return control to the planner with blocking evidence",
		promptGuidelines: [
			"Use escalate when a verification command fails twice, the plan is contradicted by the code, or a design choice was left open - never improvise around a blocker.",
		],
		parameters: Type.Object({
			reason: Type.String({ description: "The blocker, in one sentence" }),
			evidence: Type.String({ description: "Commands run, their output, and the files involved" }),
		}),
		defaultActive: false,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const state = getState();
			const reason = String(params.reason ?? "").trim();
			const evidence = String(params.evidence ?? "").trim();
			transition("replanning", reason || "executor asked for a replan", {
				escalations: state.escalations + 1,
			});
			deps.persist();
			deps.refreshStatus(ctx);
			return text(
				[
					`Control returned to the planner. Reason: ${reason || "(none given)"}`,
					`Evidence:\n${evidence || "(none given)"}`,
					"Revise the plan, then call plan_ready. Do not re-run the same step unchanged.",
				].join("\n\n"),
				{ phase: "replanning" },
			);
		},
	});

	pi.registerTool({
		name: "plan_status",
		label: "Plan Status",
		description: "Read the current phase, the active plan, and the escalation count.",
		promptSnippet: "Read the orchestrator phase, plan path and escalation count",
		parameters: Type.Object({}),
		defaultActive: false,
		async execute() {
			const state = getState();
			const recent = state.transitions
				.slice(-3)
				.map((t) => `${t.from} -> ${t.to}: ${t.reason}`)
				.join("\n");
			return text(
				[
					`phase: ${state.phase}`,
					`plan: ${state.plan ? `${state.plan.path} (hash ${state.plan.hash})` : "none"}`,
					`files: ${state.plan ? state.plan.files.length : 0}`,
					`escalations: ${state.escalations}`,
					recent ? `recent:\n${recent}` : "",
				]
					.filter((line) => line.length > 0)
					.join("\n"),
				{ state },
			);
		},
	});
}
