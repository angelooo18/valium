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
 *       "webSearch": { "enabled": "auto", "backend": "auto", "model": "openai/gpt-5.6-luna" },
 *       "mermaid": false,
 *       "browser": false
 *     },
 *     "subagents": { "maxConcurrent": 4 }
 *   }
 *
 * Web search is Command Code-native by default: it calls the Provider API's OpenAI Responses
 * endpoint with the built-in `web_search` tool, which the docs describe as forwarded to the
 * upstream to accept or refuse. DeepSeek's search API stays available as an alternative
 * backend for people who already pay for it.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type ExtraName = "webSearch" | "mermaid" | "browser";
export type WebBackend = "auto" | "commandcode" | "deepseek";
export type ResolvedBackend = "commandcode" | "deepseek" | null;

export interface WebSearchConfig {
	/** "auto" = on only when a usable key exists. */
	enabled: boolean | "auto";
	backend: WebBackend;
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
		webSearch: { enabled: "auto", backend: "auto", model: DEFAULT_WEB_MODEL },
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
	if (raw === true) return { ...base, enabled: "auto" };
	if (raw === false) return { ...base, enabled: false };
	if (raw === "auto" || raw === "commandcode" || raw === "deepseek") {
		return { ...base, enabled: "auto", backend: raw === "auto" ? "auto" : raw };
	}
	if (!raw || typeof raw !== "object") return base;

	const value = raw as Record<string, unknown>;
	const enabled =
		value.enabled === true || value.enabled === false || value.enabled === "auto" ? value.enabled : base.enabled;
	const backend =
		value.backend === "auto" || value.backend === "commandcode" || value.backend === "deepseek"
			? value.backend
			: base.backend;
	const model = typeof value.model === "string" && value.model.trim() ? value.model.trim() : base.model;
	return { enabled, backend, model };
}

export function loadValiumConfig(): ValiumConfig {
	const raw = readJson(configPath());
	const extras = (raw.extras ?? {}) as Record<string, unknown>;
	const subagents = (raw.subagents ?? {}) as Record<string, unknown>;
	const maxConcurrent = subagents.maxConcurrent;

	return {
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
}

export function saveValiumConfig(cfg: ValiumConfig): void {
	const path = configPath();
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
	writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, "utf-8");
	renameSync(tmp, path);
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

export function deepseekKeyPresent(): boolean {
	if (process.env.DEEPSEEK_API_KEY?.trim()) return true;
	return Boolean(authKey("deepseek"));
}

/** Which backend a web call should use right now, or null when web is off. */
export function resolveWebBackend(): ResolvedBackend {
	const cfg = loadValiumConfig();
	const web = cfg.extras.webSearch;
	if (web.enabled === false) return null;
	if (web.backend === "commandcode") return commandCodeKeyPresent() ? "commandcode" : null;
	if (web.backend === "deepseek") return deepseekKeyPresent() ? "deepseek" : null;
	// auto: Command Code first, DeepSeek as the fallback.
	if (commandCodeKeyPresent()) return "commandcode";
	if (deepseekKeyPresent()) return "deepseek";
	return null;
}

/** Whether a named extra should be active right now. */
export function isExtraEnabled(name: ExtraName): boolean {
	if (name === "webSearch") return resolveWebBackend() !== null;
	return loadValiumConfig().extras[name];
}
