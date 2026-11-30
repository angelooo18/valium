/**
 * Web search and fetch through Command Code.
 *
 * Search uses the provider's own capability: the Provider API's OpenAI Responses endpoint
 * forwards built-in tool declarations such as `web_search` to the upstream, so no second
 * provider key is needed. The model is configurable (`extras.webSearch.model`) because the
 * upstream is the one that accepts or refuses the built-in tool.
 *
 * Fetch is a plain HTTP GET with an HTML-to-text pass. There is no documented fetch endpoint on
 * the Provider API, so pretending otherwise would be worse than saying it plainly.
 *
 * Both tools disappear when the extra is off, and neither adds a dependency.
 *
 * There is no second provider: if there is no Command Code key, the tools are simply absent.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { commandCodeKey, loadValiumConfig, webEnabled } from "./valium-config.js";

const API_BASE = "https://api.commandcode.ai/provider/v1";
const SEARCH_TIMEOUT_MS = 90_000;
const FETCH_TIMEOUT_MS = 45_000;
const MAX_FETCH_CHARS = 60_000;

interface Annotation {
	type?: string;
	url?: string;
	title?: string;
}

interface OutputPart {
	type?: string;
	text?: string;
	annotations?: Annotation[];
}

interface OutputItem {
	type?: string;
	content?: OutputPart[];
}

function text(value: string, details: Record<string, unknown> = {}) {
	return { content: [{ type: "text" as const, text: value }], details };
}

function truncate(value: string, max: number): string {
	return value.length <= max ? value : `${value.slice(0, max)}\n\n[...truncated at ${max} characters]`;
}

function citations(items: readonly OutputItem[]): Array<{ url: string; title?: string }> {
	const seen = new Set<string>();
	const out: Array<{ url: string; title?: string }> = [];
	for (const item of items) {
		for (const part of item.content ?? []) {
			for (const annotation of part.annotations ?? []) {
				if (annotation.type !== "url_citation" || !annotation.url || seen.has(annotation.url)) continue;
				seen.add(annotation.url);
				out.push({ url: annotation.url, title: annotation.title });
			}
		}
	}
	return out;
}

function outputText(items: readonly OutputItem[]): string {
	const parts: string[] = [];
	for (const item of items) {
		for (const part of item.content ?? []) {
			if (part.type === "output_text" && part.text) parts.push(part.text);
		}
	}
	return parts.join("\n\n").trim();
}

async function search(query: string, signal: AbortSignal | undefined): Promise<ReturnType<typeof text>> {
	const key = commandCodeKey();
	if (!key) return text("web_search: no Command Code key. Run /login command-code first.");
	const model = loadValiumConfig().extras.webSearch.model;
	if (!model) return text("web_search: no model configured. /valium extras web-search model <provider/id>");

	const body = {
		model,
		input: `Search the web and answer from what you find.\n\nQuery: ${query}\n\nReturn a compact synthesis with the facts that matter, then the source URLs you used.`,
		tools: [{ type: "web_search" }],
		stream: false,
	};

	const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
	const response = await fetch(`${API_BASE}/responses`, {
		method: "POST",
		headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
		body: JSON.stringify(body),
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	});

	const raw = await response.text();
	if (!response.ok) {
		let detail = raw.slice(0, 600);
		try {
			const parsed = JSON.parse(raw) as { error?: { message?: string; code?: string; type?: string } };
			detail = parsed.error?.message ?? parsed.error?.code ?? parsed.error?.type ?? detail;
		} catch {
			// keep the raw body excerpt
		}
		const hint =
			response.status === 422
				? " The upstream refused web_search: it is unavailable under CMD_ZDR=1, which only allows tools your client executes."
				: response.status === 400
					? ` The model "${model}" may not accept the built-in web_search tool. Pick another with /valium extras web-search model <provider/id>.`
					: "";
		return text(`web_search failed (HTTP ${response.status}): ${detail}${hint}`, { status: response.status });
	}

	let parsed: { output?: OutputItem[]; output_text?: string; error?: { message?: string } };
	try {
		parsed = JSON.parse(raw) as typeof parsed;
	} catch {
		return text(`web_search: unreadable response (${response.status}). ${raw.slice(0, 300)}`);
	}
	if (parsed.error?.message) return text(`web_search: ${parsed.error.message}`);

	const items = parsed.output ?? [];
	const body_text = outputText(items) || parsed.output_text || "";
	const sources = citations(items);

	const rendered = [
		body_text || "(the model returned no text)",
		sources.length > 0
			? `\nSources:\n${sources.map((source, index) => `${index + 1}. ${source.title ?? source.url} — ${source.url}`).join("\n")}`
			: "",
	].join("");

	return text(truncate(rendered, 40_000), { model, sources, status: 200 });
}

function htmlToText(html: string): string {
	return html
		.replace(/<script[\s\S]*?<\/script>/gi, " ")
		.replace(/<style[\s\S]*?<\/style>/gi, " ")
		.replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/<\/(p|div|li|tr|h[1-6]|section|article|blockquote)>/gi, "\n")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<[^>]+>/g, " ")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/[ \t]+/g, " ")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

async function fetchUrl(url: string, signal: AbortSignal | undefined): Promise<ReturnType<typeof text>> {
	let parsedUrl: URL;
	try {
		parsedUrl = new URL(url);
	} catch {
		return text(`web_fetch: "${url}" is not a valid absolute URL.`);
	}
	if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
		return text(`web_fetch: only http(s) is supported, got ${parsedUrl.protocol}`);
	}

	const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
	const response = await fetch(parsedUrl, {
		headers: {
			"user-agent": "Mozilla/5.0 (compatible; valium/1.0; +https://github.com/angelooo18/valium)",
			accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5",
		},
		redirect: "follow",
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	});

	const contentType = response.headers.get("content-type") ?? "";
	const raw = await response.text();
	const isHtml = /html|xml/i.test(contentType) || /^\s*<(?:!doctype|html)/i.test(raw.slice(0, 200));
	const body = isHtml ? htmlToText(raw) : raw;

	if (!response.ok) {
		return text(`web_fetch failed (HTTP ${response.status} ${response.statusText}) for ${parsedUrl.href}\n\n${truncate(body, 2000)}`, {
			status: response.status,
		});
	}

	return text(`# ${parsedUrl.href}\n\n${truncate(body, MAX_FETCH_CHARS)}`, {
		status: response.status,
		contentType,
		chars: body.length,
	});
}

export default function webExtension(pi: ExtensionAPI): void {
	if (!webEnabled()) return;

	pi.registerTool({
		name: "web_search",
		label: "Web Search",
		description:
			"Search the live web through Command Code's web_search tool and return a synthesis with source URLs.",
		promptSnippet: "Search the live web (Command Code) and get a synthesis with sources",
		promptGuidelines: [
			"Use web_search when the answer depends on current information that is not in the repository or your training data.",
			"Prefer web_fetch for a specific URL you already know; use web_search when you need to find one.",
		],
		parameters: Type.Object({
			query: Type.String({ description: "What to search for. Be specific: names, versions, error text." }),
		}),
		async execute(_toolCallId, params, signal) {
			return search(String(params.query ?? "").trim(), signal);
		},
	});

	pi.registerTool({
		name: "web_fetch",
		label: "Web Fetch",
		description: "Fetch one URL over HTTP(S) and return it as text (HTML is converted to text).",
		promptSnippet: "Fetch a URL and return its text content",
		promptGuidelines: ["Use web_fetch for a page you already have a URL for; it returns text, not a rendering."],
		parameters: Type.Object({
			url: Type.String({ description: "Absolute http(s) URL" }),
		}),
		async execute(_toolCallId, params, signal) {
			return fetchUrl(String(params.url ?? "").trim(), signal);
		},
	});
}
