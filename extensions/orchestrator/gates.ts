/**
 * Escalation gates.
 *
 * These are the only signals that pull control back from the executor. They are deliberately
 * mechanical: a model that claims success cannot satisfy them, and a model that fails cannot
 * launder the failure.
 *
 * They never rewrite a tool result. Rewriting would drop structured content and break the
 * provider-facing shape of the transcript; instead the phase flips and a hidden message is
 * steered in, which is what makes the next request land on the planner.
 */

import { createHash } from "node:crypto";
import { relative, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { OrchestratorConfig } from "./config.js";
import { clearFailure, getState, noteFailure } from "./state.js";

export interface GateDeps {
	cfg: () => OrchestratorConfig;
	escalate: (ctx: ExtensionContext, reason: string, evidence: string) => void;
	warn: (ctx: ExtensionContext, message: string) => void;
}

function hashCommand(command: string): string {
	return createHash("sha256").update(command.trim().replace(/\s+/g, " ")).digest("hex").slice(0, 16);
}

function textOf(content: readonly unknown[]): string {
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
			const value = (block as { text?: unknown }).text;
			if (typeof value === "string") parts.push(value);
		}
	}
	return parts.join("\n");
}

function truncate(value: string, max: number): string {
	const trimmed = value.trim();
	return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`;
}

function normalize(cwd: string, path: string): string {
	return resolve(cwd, path).replace(/\\/g, "/").toLowerCase();
}

function coveredByPlan(cwd: string, path: string, files: readonly string[], planDir: string): boolean {
	const target = normalize(cwd, path);
	// Plans, memory and lockfiles are tooling, not deliverables.
	const tooling = [planDir, ".pi", ".memory", "node_modules"]
		.map((dir) => normalize(cwd, dir))
		.some((dir) => target === dir || target.startsWith(`${dir}/`));
	if (tooling) return true;

	return files.some((file) => {
		const declared = normalize(cwd, file);
		return target === declared || target.startsWith(`${declared}/`);
	});
}

export function registerGates(pi: ExtensionAPI, deps: GateDeps): void {
	pi.on("tool_result", async (event, ctx) => {
		const cfg = deps.cfg();
		const state = getState();
		if (state.phase === "off") return;

		// 1. The same verification command failing repeatedly.
		if (event.toolName === "bash") {
			const input = event.input as { command?: unknown };
			const command = typeof input.command === "string" ? input.command : "";
			if (!command) return;
			const key = hashCommand(command);
			if (event.isError) {
				if (state.phase !== "executing") return;
				const count = noteFailure(key);
				if (count >= cfg.repeatFailure) {
					clearFailure(key);
					deps.escalate(
						ctx,
						`the same command failed ${count} times: \`${truncate(command, 160)}\``,
						truncate(textOf(event.content), 1500),
					);
				}
			} else {
				clearFailure(key);
			}
			return;
		}

		// 2. The executor touching something the plan never listed.
		if (event.toolName === "edit" || event.toolName === "write") {
			if (state.phase !== "executing" || !state.plan || cfg.planDrift === "off") return;
			const input = event.input as { path?: unknown };
			const path = typeof input.path === "string" ? input.path : "";
			if (!path) return;
			if (coveredByPlan(ctx.cwd, path, state.plan.files, cfg.planDir)) return;

			const detail = `${relative(ctx.cwd, resolve(ctx.cwd, path))} is not in the plan's file list`;
			if (cfg.planDrift === "escalate") {
				deps.escalate(ctx, "the executor edited a file the plan does not cover", detail);
			} else {
				deps.warn(ctx, `plan drift: ${detail}`);
			}
			return;
		}

		// 3. Optional: an independent verifier agent said no.
		if (cfg.verifierAgent && event.toolName === "subagent") {
			const input = event.input as { agent?: unknown };
			if (input.agent !== cfg.verifierAgent) return;
			const body = textOf(event.content);
			if (!/(^|\n)\s*(FAIL|BLOCKED)\b/i.test(body)) return;
			deps.escalate(ctx, `${cfg.verifierAgent} reported FAIL/BLOCKED`, truncate(body, 1500));
		}
	});
}
