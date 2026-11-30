/**
 * VALIUM's switchboard.
 *
 * Optional capabilities are off unless enabled, so a fresh install carries no provider
 * lock-in: the core stack (agents, subagents, permissions, limits, memory, orchestrator) works
 * with whatever provider you logged into.
 *
 * File: <agentDir>/valium.json  (agentDir = $PI_CODING_AGENT_DIR or ~/.pi/agent)
 *
 *   {
 *     "extras": {
 *       "webSearch": { "enabled": "auto", "model": "openai/gpt-5.6-luna" },
 *       "mermaid": false,
 *       "browser": false
 *     },
 *     "subagents": { "maxConcurrent": 4 }
 *   }
 *
 * Web search is Command Code-native: it calls the Provider API's OpenAI Responses endpoint with
 * the built-in `web_search` tool, which the docs describe as forwarded to the upstream to accept
 * or refuse. There is no second provider anywhere in the package.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type ExtraName = "webSearch" | "mermaid" | "browser";

export interface WebSearchConfig {
	/** "auto" = on only when a Command Code key exists. */
	enabled: boolean | "auto";
	/** Model used for the Command Code search call. */
	model: string | null;
}

export interface ValiumConfig {
	extras: {
		webSearch: WebSearchConfig;
		mermaid: boolean;
		browser: boolean;
	};
	subagents: {
		maxConcurrent: number;
	};
}

export const DEFAULT_WEB_MODEL = "openai/gpt-5.6-luna";

export const DEFAULTS: ValiumConfig = {
	extras: {
		webSearch: { enabled: "auto", model: DEFAULT_WEB_MODEL },
		mermaid: false,
		browser: false,
	},
	subagents: { maxConcurrent: 4 },
};

export function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

export function configPath(): string {
	return join(agentDir(), "valium.json");
}

function readJson(path: string): Record<string, unknown> {
	if (!existsSync(path)) return {};
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
		return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

function parseWebSearch(raw: unknown): WebSearchConfig {
	const base = DEFAULTS.extras.webSearch;
	// Accept the older scalar form so an existing valium.json keeps working.
	if (raw === true || raw === "auto") return { ...base, enabled: "auto" };
	if (raw === false) return { ...base, enabled: false };
	if (!raw || typeof raw !== "object") return base;

	const value = raw as Record<string, unknown>;
	const enabled =
		value.enabled === true || value.enabled === false || value.enabled === "auto" ? value.enabled : base.enabled;
	const model = typeof value.model === "string" && value.model.trim() ? value.model.trim() : base.model;
	return { enabled, model };
}

let cachedConfig: ValiumConfig | undefined;
let cachedMtime = -1;

/** Cached by file mtime, so repeated calls cost one stat instead of a read and a parse. */
export function loadValiumConfig(): ValiumConfig {
	let mtime = 0;
	try {
		mtime = statSync(configPath()).mtimeMs;
	} catch {
		mtime = 0;
	}
	if (cachedConfig && mtime === cachedMtime) return cachedConfig;
	const raw = readJson(configPath());
	const extras = (raw.extras ?? {}) as Record<string, unknown>;
	const subagents = (raw.subagents ?? {}) as Record<string, unknown>;
	const maxConcurrent = subagents.maxConcurrent;

	const parsed: ValiumConfig = {
		extras: {
			webSearch: parseWebSearch(extras.webSearch),
			mermaid: typeof extras.mermaid === "boolean" ? extras.mermaid : DEFAULTS.extras.mermaid,
			browser: typeof extras.browser === "boolean" ? extras.browser : DEFAULTS.extras.browser,
		},
		subagents: {
			maxConcurrent:
				typeof maxConcurrent === "number" && Number.isFinite(maxConcurrent)
					? Math.min(16, Math.max(1, Math.round(maxConcurrent)))
					: DEFAULTS.subagents.maxConcurrent,
		},
	};
	cachedConfig = parsed;
	cachedMtime = mtime;
	return parsed;
}

export function saveValiumConfig(cfg: ValiumConfig): void {
	const path = configPath();
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
	writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, "utf-8");
	renameSync(tmp, path);
	cachedConfig = cfg;
	cachedMtime = -1; // force a re-stat on the next read
}

/** Read a provider credential pi stored through /login. */
export function authKey(provider: string): string | undefined {
	const auth = readJson(join(agentDir(), "auth.json"));
	const entry = auth[provider];
	if (!entry || typeof entry !== "object") return undefined;
	const key = (entry as { key?: unknown }).key;
	return typeof key === "string" && key ? key : undefined;
}

export function commandCodeKeyPresent(): boolean {
	if (process.env.CMD_API_KEY?.trim()) return true;
	if (process.env.COMMAND_CODE_API_KEY?.trim()) return true;
	return Boolean(authKey("command-code"));
}

export function commandCodeKey(): string | undefined {
	return process.env.CMD_API_KEY?.trim() || process.env.COMMAND_CODE_API_KEY?.trim() || authKey("command-code");
}

/** Whether web search should be active right now. */
export function webEnabled(): boolean {
	const web = loadValiumConfig().extras.webSearch;
	if (web.enabled === false) return false;
	return commandCodeKeyPresent();
}

/** Whether a named extra should be active right now. */
export function isExtraEnabled(name: ExtraName): boolean {
	if (name === "webSearch") return webEnabled();
	return loadValiumConfig().extras[name];
}
