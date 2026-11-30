/**
 * Escalation gates: the only signals that pull control back from the executor.
 *
 * They are mechanical, so a model that claims success cannot satisfy them and a model that
 * fails cannot launder the failure. They never rewrite a tool result — rewriting drops
 * structured content and changes the transcript the provider sees. The phase flips instead,
 * which is what routes the next request to the planner.
 */

import { createHash } from "node:crypto";
import { relative, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Config } from "./config.js";
import { clearFail, fail, state } from "./state.js";

export interface GateDeps {
	config: () => Config;
	escalate: (ctx: ExtensionContext, reason: string, evidence: string) => void;
	warn: (ctx: ExtensionContext, message: string) => void;
}

const TOOLING = [".pi", ".memory", "node_modules"];

function keyOf(command: string): string {
	const normal = command.trim().replace(/\s+/g, " ");
	const digest = createHash("sha256").update(normal).digest("hex");
	return digest.slice(0, 16);
}

function textOf(content: readonly unknown[]): string {
	const parts: string[] = [];

	for (const block of content) {
		const item = block as { type?: string; text?: unknown };
		if (item?.type === "text" && typeof item.text === "string") parts.push(item.text);
	}

	return parts.join("\n");
}

function clip(value: string, max: number): string {
	const body = value.trim();
	return body.length <= max ? body : `${body.slice(0, max)}…`;
}

function inside(cwd: string, path: string, roots: readonly string[]): boolean {
	const target = resolve(cwd, path).replace(/\\/g, "/").toLowerCase();

	return roots.some((root) => {
		const base = resolve(cwd, root).replace(/\\/g, "/").toLowerCase();
		return target === base || target.startsWith(`${base}/`);
	});
}

/** Failures of the same command escalate; a success forgets them. */
type BashResult = { input: unknown; isError: boolean; content: readonly unknown[] };

function onBash(config: Config, deps: GateDeps, event: BashResult, ctx: ExtensionContext): void {
	const input = event.input as { command?: unknown };
	const command = typeof input.command === "string" ? input.command : "";

	if (!command) return;

	const key = keyOf(command);

	if (!event.isError) {
		clearFail(key);
		return;
	}

	if (state().phase !== "executing") return;

	const count = fail(key);
	if (count < config.repeatFailure) return;

	clearFail(key);
	const reason = `the same command failed ${count}×: \`${clip(command, 160)}\``;
	deps.escalate(ctx, reason, clip(textOf(event.content), 1500));
}

/** An edit outside the plan's file list is drift; how loud that is comes from config. */
function onEdit(config: Config, deps: GateDeps, event: { input: unknown }, ctx: ExtensionContext): void {
	const current = state();
	const input = event.input as { path?: unknown };
	const path = typeof input.path === "string" ? input.path : "";

	if (!path || current.phase !== "executing" || !current.plan) return;
	if (config.planDrift === "off" || inside(ctx.cwd, path, [...current.plan.files, ...TOOLING])) return;

	const detail = `${relative(ctx.cwd, resolve(ctx.cwd, path))} is not in the plan's file list`;

	if (config.planDrift === "escalate") {
		deps.escalate(ctx, "the executor edited a file the plan does not cover", detail);
		return;
	}

	deps.warn(ctx, `plan drift: ${detail}`);
}

export function registerGates(pi: ExtensionAPI, deps: GateDeps): void {
	pi.on("tool_result", async (event, ctx) => {
		const config = deps.config();
		if (state().phase === "off") return;

		if (event.toolName === "bash") {
			onBash(config, deps, event, ctx);
			return;
		}

		if (event.toolName === "edit" || event.toolName === "write") onEdit(config, deps, event, ctx);
	});
}
