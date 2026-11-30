/**
 * The virtual model: one `/model` entry, two physical models.
 *
 * `route()` is pure. It reads the phase and returns a physical model - no I/O, no
 * classification, no history mutation. Anything that changes the phase happens in a tool
 * handler or a gate, never in here, so a request can never be routed by a half-updated
 * phase.
 *
 * Routing is sticky by construction: the phase only changes at phase boundaries, so every
 * tool-continuation and retry inside one phase stays on the same physical model and keeps
 * the provider's prompt cache warm.
 */

import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { OrchestratorConfig } from "./config.js";
import { getState, isPlannerPhase } from "./state.js";

const catalog = new Map<string, Model<Api>>();

export function resolveModel(ctx: ExtensionContext, provider: string, id: string): Model<Api> {
	const key = `${provider}/${id}`;
	const cached = catalog.get(key);
	if (cached) return cached;
	const found = ctx.modelRegistry.find(provider, id);
	if (!found) {
		throw new Error(
			`orchestrator: model ${key} is not in the catalog. Check that the provider is logged in and the id matches /model.`,
		);
	}
	catalog.set(key, found);
	return found;
}

/** Drop cached model handles (used after the config is reloaded). */
export function clearModelCache(): void {
	catalog.clear();
}

export function registerRouter(pi: ExtensionAPI, cfg: () => OrchestratorConfig): void {
	const initial = cfg();
	if (!initial.enabled) return;

	pi.registerVirtualModel({
		provider: initial.virtual.provider,
		id: initial.virtual.id,
		name: initial.virtual.name,
		thinkingLevels: ["low", "medium", "high", "xhigh"],
		contextWindow: initial.virtual.contextWindow,
		maxTokens: initial.virtual.maxTokens,
		route(request, ctx) {
			const conf = cfg();
			const state = getState();

			// Compaction summaries and extension calls never need the frontier model.
			if (request.reason === "direct") {
				return {
					model: resolveModel(ctx, conf.executor.provider, conf.executor.id),
					thinkingLevel: conf.executor.thinking as ModelThinkingLevel,
				};
			}

			// planning, ready (waiting for plan_ready) and replanning belong to the planner.
			// executing and off belong to the executor. "off" is deliberately the cheap side.
			const plannerSide = isPlannerPhase(state.phase) || state.phase === "ready";
			const role = plannerSide ? conf.planner : conf.executor;

			return {
				model: resolveModel(ctx, role.provider, role.id),
				thinkingLevel: role.thinking as ModelThinkingLevel,
			};
		},
	});
}

/** Human-readable "which model is answering right now" for the footer and status output. */
export function activeModelLabel(cfg: OrchestratorConfig): string {
	const state = getState();
	const plannerSide = isPlannerPhase(state.phase) || state.phase === "ready";
	const role = plannerSide ? cfg.planner : cfg.executor;
	return `${role.id}:${role.thinking}`;
}
