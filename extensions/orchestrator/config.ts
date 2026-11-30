/**
 * Configuration for commandcode-orchestrator.
 *
 * Resolution order (later wins):
 *   1. DEFAULTS below
 *   2. <agentDir>/orchestrator.json        (agentDir = $PI_CODING_AGENT_DIR or ~/.pi/agent)
 *   3. <cwd>/.pi/orchestrator.json         (only when the project is trusted)
 *
 * The file is re-read when the orchestrator is armed, so tuning does not need a restart.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Phase = "off" | "planning" | "ready" | "executing" | "replanning";

export type ThinkingLevelName = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelRef {
	/** Provider the physical model is registered under, e.g. "command-code". */
	provider: string;
	/** Physical model id, e.g. "google/gemini-4-neon". */
	id: string;
	thinking: ThinkingLevelName;
}

export interface OrchestratorConfig {
	/** false disables the extension entirely (no virtual model, no commands). */
	enabled: boolean;
	/** The single `/model` entry the user picks. */
	virtual: {
		provider: string;
		id: string;
		name: string;
		contextWindow: number;
		maxTokens: number;
	};
	/** Frontier model. Active only while planning or replanning. */
	planner: ModelRef;
	/** Cheap model. Active while executing. */
	executor: ModelRef;
	/** Where `plan_write` puts the plan, relative to the project root. */
	planDir: string;
	/** Plan quality floor. A plan under either floor is rejected and does not arm execution. */
	minPlanChars: number;
	minPlanLines: number;
	/** Markdown headings the plan must contain (case-insensitive, `#`/`##`/`###`). */
	requiredSections: string[];
	/** Tools available to the planner in addition to the orchestrator's own plan tools. */
	planningTools: string[];
	/** How many failures of the same bash command escalate to the planner. */
	repeatFailure: number;
	/** What happens when the executor touches a file the plan did not list. */
	planDrift: "off" | "warn" | "escalate";
	/** Optional independent verifier agent. When set, its FAIL/BLOCKED result escalates. */
	verifierAgent: string | null;
	/** Show the DeepSeek peak/off-peak state in the footer status. */
	peakNotice: boolean;
}

export const DEFAULTS: OrchestratorConfig = {
	enabled: true,
	virtual: {
		provider: "command-code",
		id: "orchestrator",
		name: "Orchestrator",
		contextWindow: 1_000_000,
		maxTokens: 32_768,
	},
	planner: { provider: "command-code", id: "google/gemini-4-neon", thinking: "high" },
	executor: { provider: "command-code", id: "deepseek/deepseek-v4.1-flash", thinking: "medium" },
	planDir: ".pi/plans",
	minPlanChars: 400,
	minPlanLines: 8,
	requiredSections: ["Goal", "Approach", "Files", "Verification", "Replan triggers"],
	planningTools: [
		"read",
		"grep",
		"find",
		"ls",
		"web_search",
		"web_fetch",
		"render_mermaid",
		"subagent",
		"subagents_list",
		"subagent_limits",
		"permissions_status",
	],
	repeatFailure: 2,
	planDrift: "warn",
	verifierAgent: null,
	peakNotice: true,
};

export function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

function readJson(path: string): Record<string, unknown> | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
		return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, Math.round(value)));
}

function mergeModel(base: ModelRef, raw: unknown): ModelRef {
	if (!raw || typeof raw !== "object") return base;
	const r = raw as Record<string, unknown>;
	return {
		provider: typeof r.provider === "string" && r.provider ? r.provider : base.provider,
		id: typeof r.id === "string" && r.id ? r.id : base.id,
		thinking: isThinking(r.thinking) ? r.thinking : base.thinking,
	};
}

function isThinking(value: unknown): value is ThinkingLevelName {
	return (
		value === "off" ||
		value === "minimal" ||
		value === "low" ||
		value === "medium" ||
		value === "high" ||
		value === "xhigh" ||
		value === "max"
	);
}

function merge(raw: Record<string, unknown>, base: OrchestratorConfig): OrchestratorConfig {
	const out: OrchestratorConfig = { ...base };

	if (typeof raw.enabled === "boolean") out.enabled = raw.enabled;

	const virtual = raw.virtual;
	if (virtual && typeof virtual === "object") {
		const v = virtual as Record<string, unknown>;
		out.virtual = {
			provider: typeof v.provider === "string" && v.provider ? v.provider : base.virtual.provider,
			id: typeof v.id === "string" && v.id ? v.id : base.virtual.id,
			name: typeof v.name === "string" && v.name ? v.name : base.virtual.name,
			contextWindow: clampInt(v.contextWindow, base.virtual.contextWindow, 1024, 4_000_000),
			maxTokens: clampInt(v.maxTokens, base.virtual.maxTokens, 256, 1_000_000),
		};
	}

	out.planner = mergeModel(base.planner, raw.planner);
	out.executor = mergeModel(base.executor, raw.executor);

	if (typeof raw.planDir === "string" && raw.planDir.trim()) out.planDir = raw.planDir.trim();
	out.minPlanChars = clampInt(raw.minPlanChars, base.minPlanChars, 0, 100_000);
	out.minPlanLines = clampInt(raw.minPlanLines, base.minPlanLines, 0, 5000);
	out.repeatFailure = clampInt(raw.repeatFailure, base.repeatFailure, 1, 20);

	if (Array.isArray(raw.requiredSections)) {
		const sections = raw.requiredSections.filter((s): s is string => typeof s === "string" && s.trim().length > 0);
		if (sections.length > 0) out.requiredSections = sections;
	}
	if (Array.isArray(raw.planningTools)) {
		const tools = raw.planningTools.filter((s): s is string => typeof s === "string" && s.length > 0);
		if (tools.length > 0) out.planningTools = tools;
	}
	if (raw.planDrift === "off" || raw.planDrift === "warn" || raw.planDrift === "escalate") out.planDrift = raw.planDrift;
	if (raw.verifierAgent === null) out.verifierAgent = null;
	else if (typeof raw.verifierAgent === "string" && raw.verifierAgent.trim()) out.verifierAgent = raw.verifierAgent.trim();
	if (typeof raw.peakNotice === "boolean") out.peakNotice = raw.peakNotice;

	return out;
}

function mtimeOf(path: string): number {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return 0;
	}
}

let cachedKey = "";
let cached: OrchestratorConfig | undefined;

/**
 * Cached by the mtime of both files, so the per-turn cost is two stats instead of two reads,
 * two parses and two merges.
 */
export function loadConfig(cwd: string, trusted: boolean): OrchestratorConfig {
	const globalPath = join(agentDir(), "orchestrator.json");
	const projectPath = join(cwd, ".pi", "orchestrator.json");
	const key = `${cwd}\u0000${trusted ? 1 : 0}\u0000${mtimeOf(globalPath)}\u0000${mtimeOf(projectPath)}`;
	if (cached && key === cachedKey) return cached;

	let cfg = DEFAULTS;
	const global = readJson(globalPath);
	if (global) cfg = merge(global, cfg);
	if (trusted) {
		const project = readJson(projectPath);
		if (project) cfg = merge(project, cfg);
	}
	cached = cfg;
	cachedKey = key;
	return cfg;
}
