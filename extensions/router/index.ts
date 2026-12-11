/**
 * Router: one classifier decides the model for every request, from data the harness and the shared
 * store already hold. Nothing here names a model, a provider or a plan.
 *
 * - `router/auto` offers every chat model with credentials, minus the providers in router.json.
 * - `router/<provider>` is the same routing with that provider's models only.
 * - Each request goes to the classifier with the task, the recent conversation, each candidate's
 *   benchmarks, price and recent health, what each provider has cost, the user's notes and
 *   preferences, and the attempts that already failed on this task.
 * - A failed response is recorded and the same task continues: the classifier reads the error and
 *   picks again. Three failures for a task that did not come from a rate limit stop the loop and
 *   return the decision to the user. Rate limits wait for the reset instead.
 */

import { appendFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext, ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { type ModelBenchmarks, benchmarksFor, syncBenchmarks } from "./benchmarks";
import { type RouterConfig, readConfig, writeConfig } from "./config";
import {
	type Attempt,
	type AttemptRow,
	addNote,
	attemptsSince,
	failuresSince,
	clearNotes,
	closeStore,
	notesSince,
	recordAttempts,
	getMeta,
	setMeta,
	usageSince,
} from "./store";

const VIRTUAL_API = "pi-virtual";
const CLASSIFIERS: Array<[provider: string, id: string]> = [["typesafe", "jev-latest"]];
const MAX_TASK_FAILURES = 3;
const MAX_RATE_LIMIT_WAITS = 12;
/** Overridable so tests do not wait a real minute. */
const RATE_LIMIT_WAIT_MS = Number(process.env.PI_ROUTER_WAIT_MS) || 60_000;
const MAX_WAIT_MS = 5 * 60_000;
const HEALTH_WINDOW_MS = 24 * 3_600_000;
const USAGE_WINDOW_MS = 30 * 24 * 3_600_000;
const ROUTER_MARK = "[router]";
const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
type Level = (typeof LEVELS)[number];
const THINKING: Record<string, string> = {
	low: "quick or ordinary work",
	medium: "hard work that benefits from deliberate reasoning",
	high: "the hardest design or debugging; rare",
};
/**
 * Failures that clear on their own: a rate limit, an overload, or a dropped connection. The
 * router switches away from them like any failure, and waits for them when nothing else is left.
 */
const TRANSIENT = /rate.?limit|\b429\b|too many requests|overloaded|at capacity|high demand|\b50[234]\b|\b529\b|connection lost|connection reset|socket hang up|ETIMEDOUT|ECONNREFUSED|ECONNRESET|EAI_AGAIN|DNS|timed? ?out/i;

interface RouterState {
	model: string;
	thinking: Level;
}

interface Profile {
	/** `auto`, or a provider id. */
	id: string;
	name: string;
	providers?: string;
}

interface Health {
	requests: number;
	failures: number;
	consecutiveFailures: number;
	lastSuccessMinutesAgo: number | null;
	lastError?: { minutesAgo: number; text: string };
	/** The provider's newest diagnostic, as the response carried it. */
	diagnostic?: { minutesAgo: number; data: unknown };
}

interface TaskFailure {
	ref: string;
	error: string;
	atMs: number;
	rateLimit: boolean;
}

const ref = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;

function isChat(model: { api: string; type?: string }): boolean {
	return model.api !== VIRTUAL_API && model.type !== "classifier";
}

function textOf(message: AgentMessage | undefined): string {
	if (!message || !("content" in message)) return "";
	const content: unknown = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((block) => (block && typeof block === "object" && block.type === "text" ? [String(block.text)] : []))
		.join("\n");
}

/** A user message the router wrote itself is not a new task. */
function isTaskMessage(message: AgentMessage): boolean {
	return message.role === "user" && !textOf(message).startsWith(ROUTER_MARK);
}

function lastUserText(messages: readonly AgentMessage[]): string {
	const last = messages.filter((m) => m.role === "user" && !textOf(m).startsWith(ROUTER_MARK)).at(-1);
	return textOf(last);
}

function recentTurns(messages: readonly AgentMessage[], count = 6): Array<{ role: string; text: string }> {
	const lastUser = messages.findLastIndex(isTaskMessage);
	const turns: Array<{ role: string; text: string }> = [];
	for (let i = lastUser - 1; i >= 0 && turns.length < count; i--) {
		const message = messages[i];
		if (message.role !== "user" && message.role !== "assistant") continue;
		const text = textOf(message).trim();
		if (text) turns.unshift({ role: message.role, text: text.slice(0, 1_200) });
	}
	return turns;
}

/** Failed responses since the last task the user wrote, plus the one a retry is replacing. */
function taskFailures(messages: readonly AgentMessage[], failed?: AssistantMessage, failedRef?: string): TaskFailure[] {
	const failures: TaskFailure[] = [];
	const start = messages.findLastIndex(isTaskMessage) + 1;
	for (const message of messages.slice(start)) {
		if (message.role !== "assistant" || message.stopReason !== "error") continue;
		failures.push(toFailure(message));
	}
	if (failed && failedRef) failures.push({ ...toFailure(failed), ref: failedRef });
	return failures;
}

function toFailure(message: AssistantMessage): TaskFailure {
	const error = message.errorMessage ?? "unknown error";
	return {
		ref: `${message.provider}/${message.model}`,
		error: error.slice(0, 400),
		atMs: message.timestamp ?? Date.now(),
		rateLimit: TRANSIENT.test(error),
	};
}

/** When the current task started: the last message the user wrote, or 0. */
function taskStartMs(messages: readonly AgentMessage[]): number {
	const last = messages.filter(isTaskMessage).at(-1);
	return last && "timestamp" in last && typeof last.timestamp === "number" ? last.timestamp : 0;
}

/** Failed responses this session recorded since `sinceMs`, including ones pi dropped from the transcript to retry. */
function sessionFailuresSince(session: string, sinceMs: number): TaskFailure[] {
	if (!sinceMs) return [];
	return failuresSince(session, sinceMs).map((row) => ({
		ref: `${row.provider}/${row.model}`,
		error: (row.error ?? "unknown error").slice(0, 400),
		atMs: row.at_ms,
		rateLimit: TRANSIENT.test(row.error ?? ""),
	}));
}

/** One entry per failed response: the transcript and the store can both hold the same one. */
function mergeFailures(...lists: TaskFailure[][]): TaskFailure[] {
	const seen = new Map<string, TaskFailure>();
	for (const failure of lists.flat()) seen.set(`${failure.ref}@${failure.atMs}`, failure);
	return [...seen.values()].sort((a, b) => a.atMs - b.atMs);
}

/** Health per provider: an account failure such as credits or authentication hits every model of it. */
function providerHealthFrom(rows: readonly AttemptRow[], now: number): Map<string, Health> {
	return healthFrom(rows.map((row) => ({ ...row, model: "*" })), now, (row) => row.provider);
}

function healthFrom(
	rows: readonly AttemptRow[],
	now: number,
	keyOf: (row: AttemptRow) => string = (row) => `${row.provider}/${row.model}`,
): Map<string, Health> {
	const byRef = new Map<string, Health>();
	const lastSuccess = new Map<string, number>();
	const lastFailure = new Map<string, number>();
	const streak = new Map<string, number>();
	const errors = new Map<string, { at: number; text: string }>();
	const diagnostics = new Map<string, { at: number; data: unknown }>();
	for (const row of rows) {
		const key = keyOf(row);
		const h = byRef.get(key) ?? { requests: 0, failures: 0, consecutiveFailures: 0, lastSuccessMinutesAgo: null };
		h.requests++;
		if (row.outcome === "error") {
			h.failures++;
			streak.set(key, (streak.get(key) ?? 0) + 1);
			lastFailure.set(key, row.at_ms);
			errors.set(key, { at: row.at_ms, text: (row.error ?? "").slice(0, 300) });
		} else if (row.outcome === "stop") {
			streak.set(key, 0);
			lastSuccess.set(key, row.at_ms);
		}
		if (row.diagnostics) diagnostics.set(key, { at: row.at_ms, data: safeJson(row.diagnostics) });
		byRef.set(key, h);
	}
	for (const [key, h] of byRef) {
		h.consecutiveFailures = streak.get(key) ?? 0;
		const success = lastSuccess.get(key);
		if (success !== undefined) h.lastSuccessMinutesAgo = Math.round((now - success) / 60_000);
		const error = errors.get(key);
		if (error && lastFailure.get(key) === error.at) {
			h.lastError = { minutesAgo: Math.round((now - error.at) / 60_000), text: error.text };
		}
		const diagnostic = diagnostics.get(key);
		if (diagnostic) h.diagnostic = { minutesAgo: Math.round((now - diagnostic.at) / 60_000), data: diagnostic.data };
	}
	return byRef;
}

function safeJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

function atLeast(level: Level, floor: string | undefined): Level {
	const floorIndex = LEVELS.indexOf(floor as Level);
	return floorIndex > LEVELS.indexOf(level) ? (floor as Level) : level;
}

function describe(
	model: Model<any>,
	bench: ModelBenchmarks | undefined,
	health: Health | undefined,
	providerHealth: Health | undefined,
): string {
	const parts: string[] = [`${model.name}, provider ${model.provider}`];
	if (model.contextWindow) parts.push(`context ${model.contextWindow}`);
	if (model.cost) parts.push(`price $${model.cost.input}/$${model.cost.output} per million tokens in/out`);
	if (bench?.matched) {
		const top = Object.entries(bench.scores)
			.slice(0, 8)
			.map(([name, score]) => `${name} ${score}`)
			.join("; ");
		if (top) parts.push(`benchmarks (Epoch AI): ${top}`);
	} else parts.push("no benchmark data");
	if (providerHealth && providerHealth.failures > 0) {
		const err = providerHealth.lastError ? `, last error ${providerHealth.lastError.minutesAgo} min ago: ${providerHealth.lastError.text}` : "";
		const ok = providerHealth.lastSuccessMinutesAgo === null ? "no success from any of its models in 24h" : `last success from any of its models ${providerHealth.lastSuccessMinutesAgo} min ago`;
		parts.push(`provider ${model.provider} over all its models in 24h: ${providerHealth.requests} requests, ${providerHealth.failures} failed, ${providerHealth.consecutiveFailures} failed in a row, ${ok}${err}`);
	}
	if (health) {
		parts.push(`this model last 24h ${health.requests} requests, ${health.failures} failed, ${health.consecutiveFailures} failed in a row`);
		parts.push(
			health.lastSuccessMinutesAgo === null ? "no success in 24h" : `last success ${health.lastSuccessMinutesAgo} min ago`,
		);
		if (health.lastError) parts.push(`last error ${health.lastError.minutesAgo} min ago: ${health.lastError.text}`);
		if (health.diagnostic) parts.push(`provider diagnostic ${health.diagnostic.minutesAgo} min ago: ${JSON.stringify(health.diagnostic.data).slice(0, 300)}`);
	}
	return parts.join(". ");
}

export default function (pi: ExtensionAPI) {
	const profiles = new Map<string, Profile>();

	/** Chat models the router may offer, read from pi's registry on every call. */
	function candidates(ctx: ExtensionContext, profile: Profile, config: RouterConfig): Model<any>[] {
		return ctx.modelRegistry
			.getAvailable()
			.filter((model) => isChat(model))
			.filter((model) => !config.exclude.includes(model.provider))
			.filter((model) => !profile.providers || model.provider === profile.providers);
	}

	function classifierFor(ctx: ExtensionContext) {
		for (const [p, id] of CLASSIFIERS) {
			const found = ctx.modelRegistry.findOfType("classifier", p, id);
			if (found) return found;
		}
		return undefined;
	}

	async function classify(
		request: ModelRouteRequest<RouterState>,
		ctx: ExtensionContext,
		offered: Model<any>[],
		failures: TaskFailure[],
		config: RouterConfig,
		now: number,
	): Promise<{ model: string; thinking: Level } | undefined> {
		const classifier = classifierFor(ctx);
		if (!classifier || offered.length === 0) return undefined;
		const rows = attemptsSince(now - USAGE_WINDOW_MS);
		const recent = rows.filter((row) => now - row.at_ms <= HEALTH_WINDOW_MS);
		const health = healthFrom(recent, now);
		const providerHealth = providerHealthFrom(recent, now);
		const bench = benchmarksFor(offered);
		const usage = usageSince(now - USAGE_WINDOW_MS);
		const current = request.state?.model ?? (request.previous ? ref(request.previous.model) : undefined);
		const notes = notesSince(now - USAGE_WINDOW_MS).map((n) => ({
			minutesAgo: Math.round((now - n.atMs) / 60_000),
			about: n.about,
			text: n.text,
		}));

		const criteria = Object.fromEntries(
			offered.map((model) => {
				const key = ref(model);
				return [key, describe(model, bench.get(key), health.get(key), providerHealth.get(model.provider))];
			}),
		);
		const questions = {
			model: {
				type: "choice" as const,
				instructions:
					"Pick the model that should do the work in `prompt`. Every choice is available and fits the conversation. Weigh the task against each choice's benchmarks and price, its recent health, what each provider has cost (`usage`), the user's `notes` and `userPreferences`, and `failedThisTask`: attempts on this task that already failed, with their errors. A failure for an account reason such as credits, billing, subscription or authentication keeps failing until the user fixes it, so do not repeat that choice; a rate limit or overload clears after a while. Stay on `currentModel` unless another choice is clearly better, because switching costs a prompt-cache miss. A model the user names or asks for in `prompt` wins over everything else.",
				criteria,
			},
			thinking: {
				type: "choice" as const,
				instructions: "How much reasoning effort should the chosen model spend on `prompt`?",
				criteria: THINKING,
			},
		};
		const result = await ctx.modelRegistry.classify(
			classifier,
			{
				state: {
					prompt: lastUserText(request.messages).slice(0, 16_000),
					recentTurns: recentTurns(request.messages),
					currentModel: current ?? null,
					reason: request.reason,
					contextTokens: ctx.getContextUsage()?.tokens ?? null,
					failedThisTask: failures.map((f) => ({ model: f.ref, error: f.error, minutesAgo: Math.round((now - f.atMs) / 60_000) })),
					usage: usage.map((u) => ({ provider: u.provider, requests30d: u.requests, inputTokens30d: u.input_tokens, outputTokens30d: u.output_tokens, costUsd30d: Math.round(u.cost * 100) / 100 })),
					notes,
					userPreferences: config.preferences,
				},
				questions,
			},
			{ signal: request.signal },
		);
		if (result.stopReason !== "stop") return undefined;
		const model = result.answers.model;
		const thinking = result.answers.thinking;
		if (model?.type !== "choice" || !offered.some((m) => ref(m) === model.choice)) return undefined;
		return {
			model: model.choice,
			thinking: thinking?.type === "choice" && thinking.choice in THINKING ? (thinking.choice as Level) : "low",
		};
	}

	function fitting(models: Model<any>[], tokens: number): Model<any>[] {
		const fits = models.filter((m) => !m.contextWindow || m.contextWindow >= tokens * 1.1);
		return fits.length > 0 ? fits : [...models].sort((a, b) => (b.contextWindow ?? 0) - (a.contextWindow ?? 0)).slice(0, 1);
	}

	function register(profile: Profile) {
		pi.registerVirtualModel<RouterState>({
			provider: "router",
			id: profile.id,
			name: profile.name,
			thinkingLevels: ["low", "medium", "high", "xhigh"],
			contextWindow: 1_000_000,
			maxTokens: 128_000,
			async route(request: ModelRouteRequest<RouterState>, ctx: ExtensionContext) {
				const now = Date.now();
				const config = readConfig();
				const offered = candidates(ctx, profile, config);
				if (offered.length === 0) throw new Error(`router/${profile.id}: no models are available`);

				const lastRef = request.state?.model ?? (request.failed ? ref(request.failed.model) : undefined);
				const direct = request.reason === "direct";
				const failures = mergeFailures(
					taskFailures(request.messages, request.failed?.message, request.failed ? ref(request.failed.model) : undefined),
					sessionFailuresSince(ctx.sessionManager.getSessionId(), taskStartMs(request.messages)),
				);
				const hardFailures = failures.filter((f) => !f.rateLimit);
				const waits = failures.filter((f) => f.rateLimit);
				// A summary (compaction) is not the task: it never stops at the cap and never waits.
				if (!direct && hardFailures.length >= MAX_TASK_FAILURES) {
					throw new Error(`router: ${hardFailures.length} attempts on this task failed. Send a message to retry; see /router-status.`);
				}
				if (!direct && waits.length > MAX_RATE_LIMIT_WAITS) {
					throw new Error(`router: rate limited ${waits.length} times on this task. Send a message to retry.`);
				}

				const tokens = ctx.getContextUsage()?.tokens ?? 0;
				const pool = fitting(offered, tokens);
				const decided = await classify(request, ctx, pool, failures, config, now).catch(() => undefined);
				const picked = decided?.model ?? (lastRef && pool.some((m) => ref(m) === lastRef) ? lastRef : ref(pool[0]));
				const thinking = atLeast(decided?.thinking ?? "low", request.thinkingLevel);

				// A rate limit with nothing better to try waits for the reset instead of failing the task.
				const lastWait = waits.at(-1);
				if (!direct && lastWait && lastWait.ref === picked) {
					const wait = Math.min(MAX_WAIT_MS, RATE_LIMIT_WAIT_MS * waits.length);
					const remaining = lastWait.atMs + wait - now;
					if (remaining > 0) await sleep(remaining, request.signal);
				}

				const model = ctx.modelRegistry.find(picked.split("/")[0], picked.slice(picked.indexOf("/") + 1));
				if (!model) throw new Error(`router: ${picked} is not in the catalog`);
				if (process.env.PI_ROUTER_TRACE) {
					appendFileSync(process.env.PI_ROUTER_TRACE, `${JSON.stringify({ reason: request.reason, by: decided ? "classifier" : "fallback", picked, thinking, failures: failures.map((f) => `${f.ref}:${f.rateLimit ? "transient" : "hard"}`), offered: pool.map(ref) })}\n`);
				}
				const state: RouterState = { model: picked, thinking: thinking as Level };
				return { model, thinkingLevel: thinking, state } satisfies ModelRoute<RouterState>;
			},
		} as any);
		profiles.set(profile.id, profile);
	}

	function registerProvider(provider: string, name: string) {
		if (!profiles.has(provider)) register({ id: provider, name: `${name} only`, providers: provider });
		for (const [alias, target] of Object.entries(readConfig().aliases)) {
			if (target === provider && !profiles.has(alias)) register({ id: alias, name: `${name} only`, providers: provider });
		}
	}

	/**
	 * Registers `router/<provider>` for each provider with credentials, and remembers the list.
	 * pi resolves `--model` and a resumed session's model before session_start, so the next process
	 * registers the remembered providers at load time; a new provider is selectable from then on.
	 */
	function syncProfiles(ctx: ExtensionContext) {
		const config = readConfig();
		const seen = new Map<string, string>();
		for (const m of ctx.modelRegistry.getAvailable()) {
			if (isChat(m) && !config.exclude.includes(m.provider)) {
				seen.set(m.provider, ctx.modelRegistry.getProviderDisplayName(m.provider));
			}
		}
		for (const [provider, name] of seen) registerProvider(provider, name);
		setMeta("providers", JSON.stringify(Object.fromEntries(seen)));
	}

	// Registered at load time so `--model router/...` and resumed sessions resolve. Routing reads the
	// registry per request, so these need no provider list of their own.
	register({ id: "auto", name: "Auto (all providers)" });
	try {
		const known = JSON.parse(getMeta("providers") ?? "{}") as Record<string, string>;
		for (const [provider, name] of Object.entries(known)) {
			if (!readConfig().exclude.includes(provider)) registerProvider(provider, name);
		}
	} catch {}

	pi.on("session_start", async (_event, ctx) => {
		syncProfiles(ctx);
		syncBenchmarks().catch(() => {});
	});

	// Every response the agent loop finishes is recorded, whichever model answered it.
	pi.on("message_end", async (event, ctx) => {
		if (event.message.role !== "assistant") return;
		const message = event.message as AssistantMessage;
		// A routing failure names the virtual model; it says nothing about a provider.
		if (!message.provider || !message.model || message.api === VIRTUAL_API) return;
		const diagnostics: Record<string, unknown> = {};
		for (const item of message.diagnostics ?? []) {
			if (item.type === "claude-code.rate-limit" || item.type === "claude-code.turn-relay") diagnostics[item.type] = item.details;
		}
		const attempt: Attempt = {
			key: `${ctx.sessionManager.getSessionId()}:${message.timestamp}:${message.provider}/${message.model}`,
			atMs: message.timestamp ?? Date.now(),
			session: ctx.sessionManager.getSessionId(),
			profile: undefined,
			reason: undefined,
			provider: message.provider,
			model: message.model,
			thinking: message.thinkingLevel,
			outcome: message.stopReason,
			error: message.errorMessage,
			inputTokens: message.usage?.input,
			outputTokens: message.usage?.output,
			cacheRead: message.usage?.cacheRead,
			cacheWrite: message.usage?.cacheWrite,
			cost: message.usage?.cost?.total,
			diagnostics,
		};
		recordAttempts([attempt]);
	});

	// A failed task is not over: the same turn continues and the classifier reads why it failed.
	pi.on("agent_before_settle", async (event, ctx) => {
		if (event.outcome !== "error") return;
		// Only a session on a router model has someone to pick another model. A session the user
		// pinned to one model would just repeat the same failing call.
		if (ctx.model?.provider !== "router" || !profiles.has(ctx.model.id)) return;
		const last = [...ctx.sessionManager.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "assistant");
		if (!last || last.type !== "message" || last.message.role !== "assistant") return;
		const message = last.message as AssistantMessage;
		if (!message.errorMessage) return;
		const messages = ctx.sessionManager.getBranch().flatMap((e) => (e.type === "message" ? [e.message] : []));
		const failures = mergeFailures(
			taskFailures(messages),
			sessionFailuresSince(ctx.sessionManager.getSessionId(), taskStartMs(messages)),
		);
		// The same caps route() applies, so a turn the router would refuse is not continued.
		if (failures.filter((f) => !f.rateLimit).length >= MAX_TASK_FAILURES) return;
		if (failures.filter((f) => f.rateLimit).length > MAX_RATE_LIMIT_WAITS) return;
		return {
			entries: [
				...event.entries,
				{
					type: "custom_message",
					customType: "router",
					content: `${ROUTER_MARK} The attempt on ${message.provider}/${message.model} failed: ${message.errorMessage.slice(0, 400)}. Continue the task; the router picks the next model.`,
					display: true,
				},
			],
			continue: true,
		};
	});

	pi.registerCommand("router-note", {
		description: "Record a fact the router should weigh, for example: /router-note xai credits added",
		handler: async (args, ctx) => {
			const text = args.trim();
			if (!text) return ctx.ui.notify("usage: /router-note <about> <text>", "warning");
			const [about, ...rest] = text.split(/\s+/);
			addNote(about, rest.join(" ") || about);
			ctx.ui.notify("Noted.", "info");
		},
	});

	pi.registerCommand("router-notes-clear", {
		description: "Forget every router note",
		handler: async (_args, ctx) => {
			clearNotes();
			ctx.ui.notify("Router notes cleared.", "info");
		},
	});

	pi.registerCommand("router-exclude", {
		description: "Stop routing to a provider: /router-exclude <provider>, or /router-exclude --remove <provider>",
		handler: async (args, ctx) => {
			const config = readConfig();
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const remove = parts[0] === "--remove";
			const provider = remove ? parts[1] : parts[0];
			if (!provider) return ctx.ui.notify(`excluded: ${config.exclude.join(", ") || "none"}`, "info");
			config.exclude = remove ? config.exclude.filter((p) => p !== provider) : [...new Set([...config.exclude, provider])];
			writeConfig(config);
			ctx.ui.notify(`${remove ? "Included" : "Excluded"} ${provider}. Reload to update the router models.`, "info");
		},
	});

	pi.registerCommand("router-status", {
		description: "Show recent provider health, usage and notes the router sees",
		handler: async (_args, ctx) => {
			const now = Date.now();
			const health = healthFrom(attemptsSince(now - HEALTH_WINDOW_MS), now);
			const lines = [...health].map(([key, h]) => {
				const err = h.lastError ? ` · last error ${h.lastError.minutesAgo}m ago: ${h.lastError.text.slice(0, 120)}` : "";
				return `${key}: ${h.requests} req, ${h.failures} failed${err}`;
			});
			const notes = notesSince(now - USAGE_WINDOW_MS).map((n) => `note ${Math.round((now - n.atMs) / 60_000)}m ago: ${n.about ?? ""} ${n.text}`);
			ctx.ui.notify([...lines, ...notes].join("\n") || "No router data yet.", "info");
		},
	});

	pi.on("session_shutdown", async () => closeStore());
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => {
			clearTimeout(timer);
			reject(new Error("aborted"));
		});
	});
}
