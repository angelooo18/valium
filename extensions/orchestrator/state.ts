/**
 * Phase state.
 *
 * Held in one module value and mirrored into a custom session entry. Custom entries never
 * enter LLM context, follow the branch, and survive /resume and /tree.
 *
 * The transition ledger is the point of this file: every move into the frontier model records
 * who asked for it, so spend is always attributable.
 */

import type { Phase } from "./config.js";

export const STATE_ENTRY = "valium.orchestrator";

export interface Plan {
	slug: string;
	path: string;
	files: string[];
	acceptance: string;
	hash: string;
}

export interface Transition {
	at: number;
	from: Phase;
	to: Phase;
	reason: string;
}

export interface State {
	phase: Phase;
	plan: Plan | null;
	escalations: number;
	transitions: Transition[];
	failures: Array<{ key: string; count: number }>;
}

const EMPTY: State = { phase: "off", plan: null, escalations: 0, transitions: [], failures: [] };

let current: State = { ...EMPTY };

export function state(): State {
	return current;
}

export function isPlanning(phase: Phase): boolean {
	return phase === "planning" || phase === "ready" || phase === "replanning";
}

export function transition(to: Phase, reason: string, patch: Partial<State> = {}): State {
	const from = current.phase;
	current = { ...current, ...patch, phase: to };

	if (from !== to) current.transitions = [...current.transitions, { at: Date.now(), from, to, reason }].slice(-20);

	return current;
}

export function reset(): State {
	current = { ...EMPTY, transitions: [] };
	return current;
}

/** Count one failure of a command key; returns the new count. */
export function fail(key: string): number {
	const hit = current.failures.find((entry) => entry.key === key);

	if (hit) {
		hit.count += 1;
		return hit.count;
	}

	current.failures = [...current.failures, { key, count: 1 }].slice(-32);
	return 1;
}

export function clearFail(key: string): void {
	current.failures = current.failures.filter((entry) => entry.key !== key);
}

/** Restore the newest persisted state on this branch. */
export function restore(entries: readonly unknown[]): State {
	const found = entries.findLast(hasState);

	if (!found) {
		current = { ...EMPTY };
		return current;
	}

	const data = (found as { data?: Partial<State> }).data ?? {};
	current = {
		phase: typeof data.phase === "string" ? data.phase : "off",
		plan: data.plan ?? null,
		escalations: typeof data.escalations === "number" ? data.escalations : 0,
		transitions: Array.isArray(data.transitions) ? data.transitions.slice(-20) : [],
		failures: Array.isArray(data.failures) ? data.failures.slice(-32) : [],
	};
	return current;
}

function hasState(entry: unknown): boolean {
	const value = entry as { type?: string; customType?: string } | undefined;
	return value?.type === "custom" && value.customType === STATE_ENTRY;
}
