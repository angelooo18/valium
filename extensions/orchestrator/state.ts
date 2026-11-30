/**
 * Phase state.
 *
 * The virtual model's own router state is not used: every handler in this extension
 * (tool gating, gate detection, prompts) needs to read the phase, and the router state is
 * only handed back to `route()`. Instead the phase lives in one module-level object that is
 * mirrored into a custom session entry. Custom entries never enter LLM context, follow the
 * session branch, and survive `/resume` and `/tree`.
 */

import type { Phase } from "./config.js";

export const STATE_ENTRY = "commandcode-orchestrator";

export interface PlanRecord {
	slug: string;
	path: string;
	/** Paths the planner declared. The executors' `edit`/`write` calls are checked against these. */
	files: string[];
	/** The frozen `Verification` section. The planner grades against this, not against its memory. */
	acceptance: string;
	/** sha256 of the plan body, first 12 hex chars. */
	hash: string;
}

export interface Failure {
	/** Hash of the failing command. */
	key: string;
	count: number;
	lastTs: number;
}

export interface Transition {
	at: number;
	from: Phase;
	to: Phase;
	/** Why control moved. This is what makes frontier usage attributable. */
	reason: string;
}

export interface OrchestratorState {
	phase: Phase;
	plan: PlanRecord | null;
	/** How many times control went back to the planner. */
	escalations: number;
	failures: Failure[];
	/** The last 20 phase changes, newest last. */
	transitions: Transition[];
	updatedAt: number;
}

export function emptyState(): OrchestratorState {
	return { phase: "off", plan: null, escalations: 0, failures: [], transitions: [], updatedAt: Date.now() };
}

let current: OrchestratorState = emptyState();

export function getState(): OrchestratorState {
	return current;
}

export function setState(patch: Partial<OrchestratorState>): OrchestratorState {
	current = { ...current, ...patch, updatedAt: Date.now() };
	return current;
}

/** Move to a phase and record why. The ledger is what makes frontier spend explicable. */
export function transition(to: Phase, reason: string, patch: Partial<OrchestratorState> = {}): OrchestratorState {
	const from = current.phase;
	current = { ...current, ...patch, phase: to, updatedAt: Date.now() };
	if (from !== to) {
		current.transitions = [...current.transitions, { at: Date.now(), from, to, reason }].slice(-20);
	}
	return current;
}

export function resetState(): OrchestratorState {
	current = emptyState();
	return current;
}

export function isPlannerPhase(phase: Phase): boolean {
	return phase === "planning" || phase === "replanning";
}

/** Count one failure of a command. Returns the new count for that key. */
export function noteFailure(key: string, now = Date.now()): number {
	const existing = current.failures.find((f) => f.key === key);
	if (existing) {
		existing.count += 1;
		existing.lastTs = now;
		return existing.count;
	}
	current.failures.push({ key, count: 1, lastTs: now });
	// Bound the ring: escalation is rare, and stale keys are useless.
	if (current.failures.length > 32) current.failures.shift();
	return 1;
}

export function clearFailure(key: string): void {
	current.failures = current.failures.filter((f) => f.key !== key);
}

/** Restore the newest persisted state from the session branch. */
export function restoreState(entries: readonly unknown[]): OrchestratorState {
	for (let i = entries.length - 1; i >= 0; i -= 1) {
		const entry = entries[i] as { type?: string; customType?: string; data?: unknown } | undefined;
		if (!entry || entry.type !== "custom" || entry.customType !== STATE_ENTRY) continue;
		const data = entry.data as Partial<OrchestratorState> | undefined;
		if (!data || typeof data !== "object" || typeof data.phase !== "string") continue;
		current = {
			phase: data.phase,
			plan: data.plan ?? null,
			escalations: typeof data.escalations === "number" ? data.escalations : 0,
			failures: Array.isArray(data.failures) ? data.failures.slice(-32) : [],
			transitions: Array.isArray(data.transitions) ? data.transitions.slice(-20) : [],
			updatedAt: typeof data.updatedAt === "number" ? data.updatedAt : Date.now(),
		};
		return current;
	}
	current = emptyState();
	return current;
}
