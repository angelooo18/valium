/**
 * VALIUM — a planner/executor split and a synchronous subagent, in one file.
 *
 *   /orchestrator on    planner model, read-only, writes a brief, calls handoff
 *                       executor model, full tools, calls escalate when blocked
 *   subagent(task)      a real pi subprocess, answer returned as this tool's result
 *
 * The rules that keep it cheap and correct:
 *
 *   1. The system prompt is a function of the phase and nothing else. Any plan path, hash or
 *      acceptance text lives in the handoff tool result, which is appended to the transcript,
 *      not prepended to the prefix.
 *   2. The tool set is a function of the phase and is applied only when it changes.
 *   3. Nothing rewrites the prefix while a phase is running. The one rewrite happens at
 *      handoff, where the model changes anyway and the cache is already cold.
 *   4. A subagent's answer is a tool result, so it reaches the session (and its memory) attached
 *      to the call that asked for it.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type Phase = "off" | "planning" | "executing";

interface Config {
	planner: string;
	executor: string;
	subagent: string;
	timeoutMinutes: number;
}

const DEFAULTS: Config = {
	planner: "command-code/google/gemini-4-neon:high",
	executor: "command-code/deepseek/deepseek-v4.1-flash:medium",
	subagent: "command-code/deepseek/deepseek-v4.1-flash:low",
	timeoutMinutes: 15,
};

const PHASE_ENTRY = "valium.phase";
const PLANNER_TOOLS = ["read", "grep", "find", "ls", "subagent", "handoff"];
const PLANNER_PROMPT = [
	"You are the planner. This phase is read-only: edit, write and bash are not available.",
	"Explore with read, grep, find and ls; delegate wide sweeps to subagent.",
	"When you know what to do, call handoff with a brief the executor can follow cold:",
	"what changes, which files, and the commands that prove it worked.",
	"If the request is a question, a review, or an explanation that needs no code, answer it directly.",
].join("\n");

const EXECUTOR_PROMPT = [
	"You are the executor. Follow the brief you were handed; its acceptance criteria are fixed,",
	"so grade yourself against that text rather than a reinterpretation of it.",
	"Prefer running the verification over describing what it would do.",
	"Call escalate with evidence when a check fails twice, when reality contradicts the brief,",
	"or when a decision the brief left open has to be made. Do not improvise around a blocker.",
	"Finish with what changed, the commands you ran and their exit codes, and anything unverified.",
].join("\n");

const SUBAGENT_PROMPT = [
	"You are a subagent in an isolated context. You cannot ask questions.",
	"Work autonomously: read before you edit, run the commands you describe, stay inside the task.",
	"If the task needs a decision it did not settle, report the decision instead of inventing it.",
	"Do not spawn further subagents.",
	"",
	"Your report is the only thing that survives this process, so write it to be read cold:",
	"Result — what you did, three sentences or fewer.",
	"Evidence — commands with exit codes, files changed.",
	"Rejected — approaches ruled out and why.",
	"Open — anything unverified or blocked.",
].join("\n");

// --------------------------------------------------------------------------- config

export function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

function plain(value: unknown, fallback: string): string {
	return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

let configKey = "";
let configCache: Config | undefined;

export function loadConfig(): Config {
	const path = join(agentDir(), "valium.json");
	const stamp = existsSync(path) ? statSync(path).mtimeMs : 0;
	if (configCache && `${stamp}` === configKey) return configCache;

	let raw: Record<string, unknown> = {};
	try {
		raw = existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>) : {};
	} catch {
		raw = {};
	}

	const minutes = typeof raw.timeoutMinutes === "number" ? Math.min(120, Math.max(1, raw.timeoutMinutes)) : DEFAULTS.timeoutMinutes;
	const config: Config = {
		planner: plain(raw.planner, DEFAULTS.planner),
		executor: plain(raw.executor, DEFAULTS.executor),
		subagent: plain(raw.subagent, DEFAULTS.subagent),
		timeoutMinutes: Math.round(minutes),
	};

	configCache = config;
	configKey = `${stamp}`;
	return config;
}

const LEVELS: readonly ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export interface Spec {
	provider: string;
	id: string;
	thinking: ModelThinkingLevel;
}

/** "provider/model-id:thinking" — the suffix is only a level when it names one. */
export function parseSpec(spec: string, fallback: ModelThinkingLevel = "medium"): Spec {
	const colon = spec.lastIndexOf(":");
	const tail = colon > 0 ? spec.slice(colon + 1) : "";
	const thinking = LEVELS.includes(tail as ModelThinkingLevel) ? (tail as ModelThinkingLevel) : fallback;
	const body = LEVELS.includes(tail as ModelThinkingLevel) ? spec.slice(0, colon) : spec;
	const slash = body.indexOf("/");
	const provider = slash > 0 ? body.slice(0, slash) : body;
	const id = slash > 0 ? body.slice(slash + 1) : body;

	return { provider, id, thinking };
}

// --------------------------------------------------------------------------- phase

let phase: Phase = "off";
let baseline: string[] | null = null;
let applied = "";

function persist(pi: ExtensionAPI): void {
	pi.appendEntry(PHASE_ENTRY, { phase });
}

function restore(entries: readonly unknown[]): void {
	const found = entries.findLast((entry) => {
		const value = entry as { type?: string; customType?: string };
		return value?.type === "custom" && value.customType === PHASE_ENTRY;
	});

	const data = (found as { data?: { phase?: Phase } } | undefined)?.data;
	phase = data?.phase === "planning" || data?.phase === "executing" ? data.phase : "off";
}

// --------------------------------------------------------------------------- context

/**
 * The executor's view: the brief, then everything that happened after the handoff.
 *
 * The planner explores inside the same user turn, so cutting at a user message would keep its
 * whole scrollback. Instead the handoff result is replaced by a synthetic user message carrying
 * the brief, which keeps the request user-first and keeps every later tool call paired with its
 * result. This runs only while executing, and only at the handoff — the one moment the model
 * changed and the prefix cache was invalidated anyway.
 */
interface AnyMessage {
	role: string;
	toolName?: string;
	content?: unknown;
	timestamp?: number;
}

interface UserLike {
	role: "user";
	content: string;
	timestamp: number;
}

export function executorView<T extends AnyMessage>(messages: readonly T[]): Array<T | UserLike> | undefined {
	const at = messages.findLastIndex((message) => message.role === "toolResult" && message.toolName === "handoff");
	if (at < 0) return undefined;

	const brief = text(messages[at]?.content);
	const view: Array<T | UserLike> = [{ role: "user", content: `Handoff brief:\n${brief}`, timestamp: Date.now() }];
	return view.concat(messages.slice(at + 1));
}

function text(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";

	const parts: string[] = [];
	for (const block of content) {
		const item = block as { type?: string; text?: unknown };
		if (item?.type === "text" && typeof item.text === "string") parts.push(item.text);
	}

	return parts.join("\n").trim();
}

// --------------------------------------------------------------------------- extension

export default function valium(pi: ExtensionAPI): void {
	let config = loadConfig();
	const models = new Map<string, Model<Api>>();

	function resolve(ctx: ExtensionContext, spec: string): Model<Api> {
		const parsed = parseSpec(spec);
		const key = `${parsed.provider}/${parsed.id}`;
		const cached = models.get(key);
		if (cached) return cached;

		const found = ctx.modelRegistry.find(parsed.provider, parsed.id);
		if (!found) throw new Error(`valium: ${key} is not in the catalog. Check /login and valium.json.`);

		models.set(key, found);
		return found;
	}

	function setPhase(next: Phase, ctx: ExtensionContext): void {
		phase = next;
		persist(pi);
		status(ctx);
	}

	function status(ctx: ExtensionContext): void {
		const label = phase === "off" ? "off" : `${phase} · ${phase === "planning" ? config.planner : config.executor}`;
		try {
			ctx.ui.setStatus("valium", label);
		} catch {
			// a footer is cosmetic
		}
	}

	function applyTools(): void {
		const base = baseline ?? pi.getActiveTools();
		if (base.length === 0) return;

		baseline = base;
		if (phase === "off") return;

		const next = phase === "planning" ? [...PLANNER_TOOLS] : [...new Set([...base, "escalate"])];
		const signature = next.join(",");
		if (signature === applied) return;

		applied = signature;
		pi.setActiveTools(next);
	}

	pi.registerVirtualModel({
		provider: parseSpec(DEFAULTS.planner).provider,
		id: "orchestrator",
		name: "Orchestrator",
		thinkingLevels: ["low", "medium", "high", "xhigh"],
		contextWindow: 1_000_000,
		maxTokens: 32_768,
		route(_request, ctx) {
			const spec = phase === "executing" ? config.executor : config.planner;
			const parsed = parseSpec(spec);
			return { model: resolve(ctx, spec), thinkingLevel: parsed.thinking };
		},
	});

	// ------------------------------------------------------------------ tools

	pi.registerTool({
		name: "handoff",
		label: "Handoff",
		description: "Planner only. Hand the plan to the executor as a brief it can follow cold.",
		promptSnippet: "Hand the plan to the executor",
		parameters: Type.Object({
			brief: Type.String({ description: "What changes, which files, and the commands that prove it worked" }),
		}),
		defaultActive: false,
		async execute(_call, params, _signal, _update, ctx) {
			if (phase !== "planning") return fail("handoff is only available while planning");

			const brief = String(params.brief ?? "").trim();
			if (brief.length < 40) return fail("handoff needs a usable brief: what changes, which files, how to verify");

			setPhase("executing", ctx);
			return { content: [{ type: "text" as const, text: `Control handed to the executor.\n\n${brief}` }], details: { brief } };
		},
	});

	pi.registerTool({
		name: "escalate",
		label: "Escalate",
		description: "Executor only. Return control to the planner with blocking evidence.",
		promptSnippet: "Return control to the planner with evidence",
		parameters: Type.Object({
			reason: Type.String({ description: "The blocker, in one sentence" }),
			evidence: Type.String({ description: "Commands run, their output, and the files involved" }),
		}),
		defaultActive: false,
		async execute(_call, params, _signal, _update, ctx) {
			if (phase !== "executing") return fail("escalate is only available while executing");

			const reason = String(params.reason ?? "").trim() || "no reason given";
			const evidence = String(params.evidence ?? "").trim() || "(none given)";
			setPhase("planning", ctx);

			return {
				content: [
					{
						type: "text" as const,
						text: `Control returned to the planner.\nReason: ${reason}\nEvidence:\n${evidence}\n\nRevise the brief, then call handoff again.`,
					},
				],
				details: { reason },
			};
		},
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description:
			"Run one task, or a batch of tasks, in isolated pi subprocesses and return their reports. Blocks until they finish.",
		promptSnippet: "Delegate a task to a subagent process and get its report",
		promptGuidelines: [
			"Use subagent for work you do not want in this context: wide recon, parallel slices, an independent second pass.",
			"Give each task everything it needs: a subagent has no conversation history.",
		],
		parameters: Type.Object({
			task: Type.Optional(Type.String({ description: "One task" })),
			tasks: Type.Optional(Type.Array(Type.String(), { description: "Up to 8 independent tasks, 4 run at once" })),
			model: Type.Optional(Type.String({ description: "Model override, provider/model-id[:thinking]" })),
		}),
		async execute(_call, params, signal, _update, ctx) {
			const batch = normalize(params.task, params.tasks);
			if (typeof batch === "string") return fail(batch);

			const model = plain(params.model, config.subagent);
			const reports = await pool(batch, 4, (task) => runSubagent(pi, ctx, signal, task, model));
			return { content: [{ type: "text" as const, text: render(batch, reports) }], details: { model, tasks: batch.length } };
		},
	});

	// ------------------------------------------------------------------ hooks

	pi.on("session_start", async (_event, ctx) => {
		config = loadConfig();
		models.clear();
		restore(entries(ctx));
		baseline = null;
		applied = "";
		status(ctx);
	});

	pi.on("model_select", async (_event, ctx) => status(ctx));

	pi.on("before_agent_start", async (event, ctx) => {
		if (phase === "off") return;

		applyTools();
		const sections = promptSections(event);
		if (sections) sections.valium = phase === "planning" ? PLANNER_PROMPT : EXECUTOR_PROMPT;
		status(ctx);
	});

	pi.on("context", async (event) => {
		if (phase !== "executing") return;

		const view = executorView(event.messages);
		return view ? { messages: view } : undefined;
	});

	// ------------------------------------------------------------------ command

	pi.registerCommand("orchestrator", {
		description: "Planner/executor split: frontier plans, cheap model executes",
		handler: async (args, ctx) => {
			config = loadConfig();
			models.clear();

			const verb = (args ?? "").trim().split(/\s+/)[0] || "status";
			if (verb === "on") return arm(pi, ctx);
			if (verb === "off") return disarm(pi, ctx);
			if (verb === "status") return show(pi, ctx);

			ctx.ui.notify(usage(), "info");
		},
	});

	async function arm(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
		if (parseSpec(config.planner).id === parseSpec(config.executor).id) {
			ctx.ui.notify("orchestrator: planner and executor are the same model, so the split does nothing.", "error");
			return;
		}

		for (const spec of [config.planner, config.executor]) {
			try {
				resolve(ctx, spec);
			} catch (error) {
				ctx.ui.notify(`${error}`, "error");
				return;
			}
		}

		const current = pi.getActiveTools();
		if (current.length > 0) baseline = current;

		const virtual = ctx.modelRegistry.find(parseSpec(DEFAULTS.planner).provider, "orchestrator");
		if (virtual) await pi.setModel(virtual);

		applied = "";
		setPhase("planning", ctx);
		ctx.ui.notify(`armed: ${config.planner} -> ${config.executor}`, "info");
	}

	async function disarm(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
		if (baseline?.length) pi.setActiveTools(baseline);
		applied = "";
		setPhase("off", ctx);

		try {
			await pi.setModel(resolve(ctx, config.executor));
			ctx.ui.notify(`orchestrator off. Switched to ${config.executor}.`, "info");
		} catch {
			ctx.ui.notify("orchestrator off. Pick another model with /model.", "info");
		}
	}

	function show(pi: ExtensionAPI, ctx: ExtensionContext): void {
		const lines = [
			`phase:    ${phase}`,
			`planner:  ${config.planner}`,
			`executor: ${config.executor}`,
			`subagent: ${config.subagent}`,
			`config:   ${join(agentDir(), "valium.json")}`,
			"",
			usage(),
		];

		ctx.ui.notify(lines.join("\n"), "info");
	}
}

// --------------------------------------------------------------------------- subagent

function normalize(task: unknown, tasks: unknown): string[] | string {
	const single = typeof task === "string" ? task.trim() : "";
	const batch = Array.isArray(tasks) ? tasks.map((item) => String(item).trim()).filter(Boolean) : [];

	if (single && batch.length > 0) return "pass either task or tasks, not both";
	if (single) return [single];
	if (batch.length === 0) return "subagent needs a task";
	if (batch.length > 8) return "at most 8 tasks per call";
	return batch;
}

async function runSubagent(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	signal: AbortSignal | undefined,
	task: string,
	model: string,
): Promise<string> {
	const parsed = parseSpec(model);
	const args = ["--print", "--no-session", "--model", `${parsed.provider}/${parsed.id}:${parsed.thinking}`];
	args.push(`Task:\n${task}`.concat("\n\n", SUBAGENT_PROMPT));

	let run: Awaited<ReturnType<ExtensionAPI["exec"]>>;
	try {
		run = await pi.exec("pi", args, {
			cwd: ctx.cwd,
			signal,
			timeout: loadConfig().timeoutMinutes * 60_000,
			maxBuffer: 4 * 1024 * 1024,
		});
	} catch (error) {
		return `SUBAGENT FAILED: ${error instanceof Error ? error.message : String(error)}`;
	}

	const output = run.stdout.trim();
	if (run.code !== 0) {
		const detail = run.stderr.trim().slice(0, 2000) || output.slice(0, 2000);
		return `SUBAGENT FAILED (exit ${run.code}):\n${detail}`;
	}

	return output || "SUBAGENT RETURNED NO TEXT";
}

async function pool<T>(items: readonly T[], size: number, work: (item: T) => Promise<string>): Promise<string[]> {
	const out: string[] = new Array(items.length).fill("");
	let next = 0;

	async function worker(): Promise<void> {
		while (next < items.length) {
			const index = next;
			next += 1;
			out[index] = await work(items[index] as T);
		}
	}

	await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
	return out;
}

function render(tasks: readonly string[], reports: readonly string[]): string {
	if (tasks.length === 1) return reports[0] as string;

	const sections = tasks.map((task, index) => `## Task ${index + 1}: ${task}\n\n${reports[index]}`);
	return sections.join("\n\n---\n\n");
}

function fail(message: string) {
	return { content: [{ type: "text" as const, text: message }], details: { error: message } };
}

function promptSections(event: unknown): Record<string, string> | undefined {
	const holder = event as { systemPromptOptions?: { sections?: Record<string, string> } };
	return holder.systemPromptOptions?.sections;
}

function entries(ctx: ExtensionContext): readonly unknown[] {
	const manager = ctx.sessionManager as unknown as { getEntries?: () => readonly unknown[] };
	return manager.getEntries?.() ?? [];
}

function usage(): string {
	return [
		"/orchestrator on|off|status",
		"model strings live in ~/.pi/agent/valium.json:",
		'  { "planner": "command-code/google/gemini-4-neon:high",',
		'    "executor": "command-code/deepseek/deepseek-v4.1-flash:medium",',
		'    "subagent": "command-code/deepseek/deepseek-v4.1-flash:low" }',
	].join("\n");
}
