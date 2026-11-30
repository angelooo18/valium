/**
 * Orchestrator configuration.
 *
 * Resolution order (later wins): DEFAULTS, <agentDir>/orchestrator.json,
 * <cwd>/.pi/orchestrator.json (project overrides only when the project is trusted).
 *
 * Parsing is table-driven: one helper per field type, so adding a field never grows a branch
 * chain.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Phase = "off" | "planning" | "ready" | "executing" | "replanning";
export type Thinking = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type Drift = "off" | "warn" | "escalate";

export interface ModelRef {
	provider: string;
	id: string;
	thinking: Thinking;
}

export interface Config {
	enabled: boolean;
	virtual: {
		provider: string;
		id: string;
		name: string;
		contextWindow: number;
		maxTokens: number;
	};
	planner: ModelRef;
	executor: ModelRef;
	planDir: string;
	minPlanChars: number;
	minPlanLines: number;
	requiredSections: string[];
	planningTools: string[];
	repeatFailure: number;
	planDrift: Drift;
}

export const DEFAULTS: Config = {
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
	planningTools: ["read", "grep", "find", "ls", "subagent", "subagents_list", "subagent_limits", "permissions_status"],
	repeatFailure: 2,
	planDrift: "warn",
};

const THINKING: readonly Thinking[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const DRIFT: readonly Drift[] = ["off", "warn", "escalate"];

type Bag = Record<string, unknown>;

function bag(value: unknown): Bag {
	return value && typeof value === "object" ? (value as Bag) : {};
}

function str(value: unknown, fallback: string): string {
	return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function num(value: unknown, fallback: number, min: number, max: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, Math.round(value)));
}

function list(value: unknown, fallback: string[]): string[] {
	if (!Array.isArray(value)) return fallback;
	const kept = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
	return kept.length > 0 ? kept : fallback;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
	return allowed.includes(value as T) ? (value as T) : fallback;
}

function model(raw: unknown, fallback: ModelRef): ModelRef {
	const value = bag(raw);
	return {
		provider: str(value.provider, fallback.provider),
		id: str(value.id, fallback.id),
		thinking: oneOf(value.thinking, THINKING, fallback.thinking),
	};
}

function merge(raw: Bag, fallback: Config): Config {
	const virtual = bag(raw.virtual);
	return {
		enabled: typeof raw.enabled === "boolean" ? raw.enabled : fallback.enabled,
		virtual: {
			provider: str(virtual.provider, fallback.virtual.provider),
			id: str(virtual.id, fallback.virtual.id),
			name: str(virtual.name, fallback.virtual.name),
			contextWindow: num(virtual.contextWindow, fallback.virtual.contextWindow, 1024, 4_000_000),
			maxTokens: num(virtual.maxTokens, fallback.virtual.maxTokens, 256, 1_000_000),
		},
		planner: model(raw.planner, fallback.planner),
		executor: model(raw.executor, fallback.executor),
		planDir: str(raw.planDir, fallback.planDir),
		minPlanChars: num(raw.minPlanChars, fallback.minPlanChars, 0, 100_000),
		minPlanLines: num(raw.minPlanLines, fallback.minPlanLines, 0, 5_000),
		requiredSections: list(raw.requiredSections, fallback.requiredSections),
		planningTools: list(raw.planningTools, fallback.planningTools),
		repeatFailure: num(raw.repeatFailure, fallback.repeatFailure, 1, 20),
		planDrift: oneOf(raw.planDrift, DRIFT, fallback.planDrift),
	};
}

export function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

function read(path: string): Bag {
	if (!existsSync(path)) return {};
	try {
		return bag(JSON.parse(readFileSync(path, "utf-8")));
	} catch {
		return {};
	}
}

function mtime(path: string): number {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return 0;
	}
}

let cacheKey = "";
let cache: Config | undefined;

/** Cached by the mtime of both files: two stats per call instead of two reads and two merges. */
export function loadConfig(cwd: string, trusted: boolean): Config {
	const globalPath = join(agentDir(), "orchestrator.json");
	const projectPath = join(cwd, ".pi", "orchestrator.json");
	const key = [cwd, trusted ? "1" : "0", mtime(globalPath), mtime(projectPath)].join("\u0000");

	if (cache && key === cacheKey) return cache;

	let config = merge(read(globalPath), DEFAULTS);

	if (trusted) config = merge(read(projectPath), config);

	cache = config;
	cacheKey = key;
	return config;
}
