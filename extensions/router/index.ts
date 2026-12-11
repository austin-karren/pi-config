/**
 * Router: one classifier decides the model for every request, from data the harness and the shared
 * store already hold. Nothing here names a model, a provider or a plan.
 *
 * - `router/auto` offers every chat model with credentials, minus the providers in router.json.
 * - `router/<provider>` is the same routing with that provider's models only.
 * - Each request goes to the classifier with the task, the recent conversation, each candidate's
 *   price, context window and recent health, its provider's health and newest diagnostic, what each
 *   provider has cost, the user's notes and preferences, and the attempts that failed on this task.
 * - A failed response is recorded and the same turn continues: the classifier reads the error and
 *   picks again. Without a classifier the router still moves off a model that failed on this task.
 * - Three failures that will not clear by themselves end the turn. When every candidate is rate
 *   limited the router waits: until the reset time a provider reported, or with a growing backoff,
 *   and ends the turn with one message once the wait would pass MAX_WAIT_TOTAL_MS.
 * - A compaction summary is a `direct` request: the classifier picks its model from the same health
 *   data, so a provider other lanes saw rate limited is avoided. pi retries that pick itself.
 */

import { appendFileSync } from "node:fs";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, type Model, isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { type RouterConfig, readConfig, writeConfig } from "./config";
import {
	type Attempt,
	type HealthRow,
	addNote,
	clearNotes,
	closeStore,
	failuresSince,
	getMeta,
	health,
	latestDiagnostics,
	notesSince,
	recordAttempts,
	setMeta,
	usageSince,
} from "./store";

const ROUTER_PROVIDER = "router";
const VIRTUAL_API = "pi-virtual";
const CLASSIFIERS: Array<[provider: string, id: string]> = [["typesafe", "jev-latest"]];
const MAX_TASK_FAILURES = 3;
/** Overridable so tests do not wait real minutes. */
const BACKOFF_MS = Number(process.env.PI_ROUTER_WAIT_MS) || 60_000;
const MAX_BACKOFF_MS = 5 * 60_000;
/** With no reset time reported, a turn backs off for at most this long in total, then ends with one message. */
const MAX_BLIND_WAIT_MS = Number(process.env.PI_ROUTER_MAX_WAIT_MS) || 30 * 60_000;
/** A provider that reported when its limit resets is waited for up to this long. */
const MAX_RESET_WAIT_MS = Number(process.env.PI_ROUTER_MAX_RESET_WAIT_MS) || 6 * 3_600_000;
const CLASSIFY_TIMEOUT_MS = 8_000;
/** Reset times are often reported to the second; retrying right on it can still meet the limit. */
const RESET_MARGIN_MS = 3_000;
const HEALTH_WINDOW_MS = 24 * 3_600_000;
const USAGE_WINDOW_MS = 30 * 24 * 3_600_000;
const ROUTER_MARK = "[router]";
/** Errors the router throws itself start with this, so the router never reads them as provider failures. */
const STOP_MARK = "Router stopped:";
const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
type Level = (typeof LEVELS)[number];
const THINKING: Record<string, string> = {
	low: "quick or ordinary work",
	medium: "hard work that benefits from deliberate reasoning",
	high: "the hardest design or debugging; rare",
};
/**
 * Failures that clear by themselves: a rate limit, an overload, or a dropped connection. The
 * router moves away from them like any failure, and waits for them when nothing else is left.
 */
const TRANSIENT =
	/rate.?limit|\b429\b|too many requests|overloaded|at capacity|high demand|\b50[234]\b|\b529\b|connection lost|connection reset|socket hang up|ETIMEDOUT|ECONNREFUSED|ECONNRESET|EAI_AGAIN|DNS|timed? ?out/i;

interface RouterState {
	model: string;
	thinking: Level;
}

interface Profile {
	/** `auto`, or the provider this profile is limited to. */
	id: string;
	name: string;
	provider?: string;
}

interface TaskFailure {
	ref: string;
	error: string;
	atMs: number;
	transient: boolean;
}

interface Pick {
	model: string;
	thinking: Level;
	by: "classifier" | "fallback";
}

const ref = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;
const providerOf = (key: string) => key.slice(0, key.indexOf("/"));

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

/** A message the router wrote itself is not a new task. */
function isTaskMessage(message: AgentMessage): boolean {
	return message.role === "user" && !textOf(message).startsWith(ROUTER_MARK);
}

function lastUserText(messages: readonly AgentMessage[]): string {
	return textOf(messages.filter(isTaskMessage).at(-1));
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

function failure(key: string, error: string, atMs: number): TaskFailure {
	return { ref: key, error: error.slice(0, 400), atMs, transient: TRANSIENT.test(error) };
}

/**
 * Failed responses of the current task: those still in the transcript, those pi dropped to retry
 * (router.db has them), and the one a retry is replacing. The router's own errors are left out.
 */
function taskFailures(
	messages: readonly AgentMessage[],
	session: string,
	failed?: { ref: string; message: AssistantMessage },
): TaskFailure[] {
	const all: TaskFailure[] = [];
	const start = messages.findLastIndex(isTaskMessage);
	for (const message of messages.slice(start + 1)) {
		if (message.role !== "assistant" || message.stopReason !== "error") continue;
		if (message.api === VIRTUAL_API) continue;
		all.push(failure(`${message.provider}/${message.model}`, message.errorMessage ?? "unknown error", message.timestamp));
	}
	const taskStart = start >= 0 && "timestamp" in messages[start] ? Number(messages[start].timestamp) : 0;
	if (taskStart) {
		for (const row of failuresSince(session, taskStart)) {
			all.push(failure(`${row.provider}/${row.model}`, row.error ?? "unknown error", row.at_ms));
		}
	}
	if (failed && failed.message.api !== VIRTUAL_API) {
		all.push(failure(failed.ref, failed.message.errorMessage ?? "unknown error", failed.message.timestamp));
	}
	const unique = new Map<string, TaskFailure>();
	for (const f of all) unique.set(`${f.ref}@${f.atMs}`, f);
	return [...unique.values()].sort((a, b) => a.atMs - b.atMs);
}

function atLeast(level: Level, floor: string | undefined): Level {
	const floorIndex = LEVELS.indexOf(floor as Level);
	return floorIndex > LEVELS.indexOf(level) ? (floor as Level) : level;
}

function minutesAgo(atMs: number | null, now: number): number | null {
	return atMs === null ? null : Math.round((now - atMs) / 60_000);
}

function healthText(label: string, row: HealthRow | undefined, now: number): string | undefined {
	if (!row) return undefined;
	const ok = row.last_ok === null ? "no success in 24h" : `last success ${minutesAgo(row.last_ok, now)} min ago`;
	const err = row.last_error ? `, last error ${minutesAgo(row.last_err, now)} min ago: ${row.last_error}` : "";
	return `${label} last 24h: ${row.requests} requests, ${row.failures} failed, ${row.streak} failed since the last success, ${ok}${err}`;
}

/**
 * The time a provider reported its limit resets, from the newest diagnostic it attached to a
 * response. Read generically: any `resetsAt` (seconds or milliseconds) under a diagnostic that
 * also reports a status other than allowed.
 */
function reportedResetMs(diagnostics: unknown, now: number): number | undefined {
	let best: number | undefined;
	const visit = (value: unknown, depth: number) => {
		if (!value || typeof value !== "object" || depth > 4) return;
		const record = value as Record<string, unknown>;
		const status = typeof record.status === "string" ? record.status : undefined;
		const reset = typeof record.resetsAt === "number" ? record.resetsAt : undefined;
		if (reset !== undefined && status !== undefined && !status.startsWith("allowed")) {
			const ms = reset < 1e12 ? reset * 1000 : reset;
			if (ms > now && (best === undefined || ms > best)) best = ms;
		}
		for (const child of Object.values(record)) visit(child, depth + 1);
	};
	visit(diagnostics, 0);
	return best;
}

function safeJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/**
 * Ends the turn. pi retries errors whose text looks transient, so a stop message that would read
 * that way loses the quoted detail rather than be retried.
 */
class RouterStop extends Error {
	constructor(message: string, detail?: string) {
		const withDetail = detail ? `${message} Last error: ${detail.slice(0, 200)}` : message;
		const probe = { role: "assistant", stopReason: "error", errorMessage: withDetail, content: [] } as unknown as AssistantMessage;
		super(isRetryableAssistantError(probe) ? message : withDetail);
	}
}

export default function (pi: ExtensionAPI) {
	const profiles = new Map<string, Profile>();

	/** Chat models a profile may offer, read from pi's registry on every call. */
	function candidates(ctx: ExtensionContext, profile: Profile, config: RouterConfig): Model<any>[] {
		return ctx.modelRegistry
			.getAvailable()
			.filter((model) => isChat(model))
			.filter((model) => !config.exclude.includes(model.provider))
			.filter((model) => !profile.provider || model.provider === profile.provider);
	}

	function fitting(models: Model<any>[], tokens: number): Model<any>[] {
		const fits = models.filter((m) => !m.contextWindow || m.contextWindow >= tokens * 1.1);
		return fits.length > 0 ? fits : [...models].sort((a, b) => (b.contextWindow ?? 0) - (a.contextWindow ?? 0)).slice(0, 1);
	}

	function classifierFor(ctx: ExtensionContext) {
		for (const [p, id] of CLASSIFIERS) {
			const found = ctx.modelRegistry.findOfType("classifier", p, id);
			if (found) return found;
		}
		return undefined;
	}

	/**
	 * Without a classifier answer, keep the current model unless it failed on this task; otherwise
	 * take a model that has not failed on this task, preferring another provider after a hard failure.
	 * When everything failed, the transient failure that is oldest is the best bet.
	 */
	function fallback(pool: Model<any>[], current: string | undefined, failures: TaskFailure[]): string {
		const failed = new Set(failures.map((f) => f.ref));
		const hardProviders = new Set(failures.filter((f) => !f.transient).map((f) => providerOf(f.ref)));
		if (current && !failed.has(current) && pool.some((m) => ref(m) === current)) return current;
		const clean = pool.filter((m) => !failed.has(ref(m)));
		const best = clean.find((m) => !hardProviders.has(m.provider)) ?? clean[0];
		if (best) return ref(best);
		const lastTransient = new Map<string, number>();
		for (const f of failures) if (f.transient) lastTransient.set(f.ref, f.atMs);
		const waitable = pool.filter((m) => lastTransient.has(ref(m)) && !hardProviders.has(m.provider));
		waitable.sort((a, b) => (lastTransient.get(ref(a)) ?? 0) - (lastTransient.get(ref(b)) ?? 0));
		return ref(waitable[0] ?? pool[0]);
	}

	async function classify(
		ctx: ExtensionContext,
		messages: readonly AgentMessage[],
		offered: Model<any>[],
		failures: TaskFailure[],
		current: string | undefined,
		reason: string,
		config: RouterConfig,
		now: number,
		signal?: AbortSignal,
	): Promise<Pick | undefined> {
		const classifier = classifierFor(ctx);
		if (!classifier || offered.length === 0) return undefined;
		const since = now - HEALTH_WINDOW_MS;
		const models = new Map(health(since, "model").map((row) => [row.key, row]));
		const providers = new Map(health(since, "provider").map((row) => [row.key, row]));
		const diagnostics = new Map(latestDiagnostics(since).map((row) => [row.provider, row]));
		const failedHere = new Set(failures.map((f) => f.ref));

		const criteria = Object.fromEntries(
			offered.map((model) => {
				const key = ref(model);
				const parts: string[] = [`${model.name}, provider ${model.provider}`];
				if (model.contextWindow) parts.push(`context ${model.contextWindow} tokens`);
				if (model.cost) parts.push(`list price $${model.cost.input}/$${model.cost.output} per million tokens in/out`);
				if (failedHere.has(key)) parts.push("FAILED ON THIS TASK; see failedThisTask");
				const provider = healthText(`provider ${model.provider} (all its models)`, providers.get(model.provider), now);
				if (provider) parts.push(provider);
				const own = healthText("this model", models.get(key), now);
				if (own) parts.push(own);
				const diagnostic = diagnostics.get(model.provider);
				if (diagnostic) {
					parts.push(`provider diagnostic ${minutesAgo(diagnostic.at_ms, now)} min ago: ${diagnostic.diagnostics.slice(0, 400)}`);
				}
				if (key === current) parts.push("current model: staying keeps the prompt cache");
				return [key, parts.join(". ")];
			}),
		);
		const timeout = AbortSignal.timeout(CLASSIFY_TIMEOUT_MS);
		const result = await ctx.modelRegistry.classify(
			classifier,
			{
				state: {
					prompt: lastUserText(messages).slice(0, 16_000),
					recentTurns: recentTurns(messages),
					currentModel: current ?? null,
					reason,
					contextTokens: ctx.getContextUsage()?.tokens ?? null,
					failedThisTask: failures.map((f) => ({ model: f.ref, error: f.error, minutesAgo: minutesAgo(f.atMs, now) })),
					usage30d: usageSince(now - USAGE_WINDOW_MS).map((u) => ({
						provider: u.provider,
						requests: u.requests,
						inputTokens: u.input_tokens,
						outputTokens: u.output_tokens,
						listPriceUsd: Math.round(u.cost * 100) / 100,
					})),
					notes: notesSince(now - USAGE_WINDOW_MS).map((n) => ({ minutesAgo: minutesAgo(n.atMs, now), about: n.about, text: n.text })),
					userPreferences: config.preferences,
				},
				questions: {
					model: {
						type: "choice",
						instructions:
							"Pick the model for the next request. Every choice is available and fits the conversation. Weigh the task in `prompt` against each choice's price, context window and recent health, its provider's health and diagnostic, what each provider has cost (`usage30d`), the user's `notes` and `userPreferences`, and `failedThisTask`. A failure for an account reason such as credits, billing, subscription or authentication repeats for every model of that provider until the user fixes it, so do not pick that provider. A rate limit or overload clears after a while. Switching model re-sends the whole conversation without the prompt cache, so stay on `currentModel` when it is healthy and suits the task. A model the user names or asks for in `prompt` wins over everything else.",
						criteria,
					},
					thinking: {
						type: "choice",
						instructions: "How much reasoning effort should the chosen model spend on `prompt`?",
						criteria: THINKING,
					},
				},
			},
			{ signal: signal ? AbortSignal.any([signal, timeout]) : timeout },
		);
		if (result.stopReason !== "stop") return undefined;
		const model = result.answers.model;
		const thinking = result.answers.thinking;
		if (model?.type !== "choice" || !offered.some((m) => ref(m) === model.choice)) return undefined;
		return {
			model: model.choice,
			thinking: thinking?.type === "choice" && thinking.choice in THINKING ? (thinking.choice as Level) : "low",
			by: "classifier",
		};
	}

	/** The classifier's pick, or the fallback's when the classifier is missing, slow or failing. */
	async function choose(
		ctx: ExtensionContext,
		messages: readonly AgentMessage[],
		pool: Model<any>[],
		failures: TaskFailure[],
		current: string | undefined,
		reason: string,
		signal?: AbortSignal,
	): Promise<Pick> {
		const config = readConfig();
		const decided = await classify(ctx, messages, pool, failures, current, reason, config, Date.now(), signal).catch(
			() => undefined,
		);
		return decided ?? { model: fallback(pool, current, failures), thinking: "low", by: "fallback" };
	}

	/** How long to wait before retrying `picked`, whose provider failed transiently on this task. */
	function waitFor(picked: string, failures: TaskFailure[], now: number): { ms: number; reported: boolean } {
		// A rate limit or a lost connection belongs to the provider, so every model of it waits.
		const own = failures.filter((f) => f.transient && providerOf(f.ref) === providerOf(picked));
		const last = own.at(-1);
		if (!last) return { ms: 0, reported: false };
		const diagnostic = latestDiagnostics(now - HEALTH_WINDOW_MS).find((row) => row.provider === providerOf(picked));
		const reset = diagnostic ? reportedResetMs(safeJson(diagnostic.diagnostics), now) : undefined;
		const backoff = last.atMs + Math.min(MAX_BACKOFF_MS, BACKOFF_MS * 2 ** (own.length - 1));
		const until = reset !== undefined ? reset + RESET_MARGIN_MS : backoff;
		return { ms: Math.max(0, until - now), reported: reset !== undefined };
	}

	function trace(record: Record<string, unknown>) {
		if (process.env.PI_ROUTER_TRACE) appendFileSync(process.env.PI_ROUTER_TRACE, `${JSON.stringify(record)}\n`);
	}

	function register(profile: Profile) {
		pi.registerVirtualModel<RouterState>({
			provider: ROUTER_PROVIDER,
			id: profile.id,
			name: profile.name,
			thinkingLevels: ["low", "medium", "high", "xhigh"],
			contextWindow: 1_000_000,
			maxTokens: 128_000,
			async route(request: ModelRouteRequest<RouterState>, ctx: ExtensionContext) {
				const now = Date.now();
				const offered = candidates(ctx, profile, readConfig());
				if (offered.length === 0) throw new RouterStop(`${STOP_MARK} router/${profile.id} has no models with credentials.`);
				const direct = request.reason === "direct";
				const failures = direct
					? []
					: taskFailures(
							request.messages,
							ctx.sessionManager.getSessionId(),
							request.failed ? { ref: ref(request.failed.model), message: request.failed.message } : undefined,
						);
				const hard = failures.filter((f) => !f.transient);
				if (hard.length >= MAX_TASK_FAILURES) {
					throw new RouterStop(
						`${STOP_MARK} ${hard.length} attempts on this task failed. Send a message to continue; /router-status shows recent health.`,
						hard.at(-1)?.error,
					);
				}

				const current = request.state?.model ?? (request.previous ? ref(request.previous.model) : undefined);
				const pool = fitting(offered, ctx.getContextUsage()?.tokens ?? 0);
				// A stop, not a pick: when every offered provider already failed hard on this task there is
				// nothing left for the classifier to try.
				const hardProviders = new Set(hard.map((f) => providerOf(f.ref)));
				if (!direct && hard.length > 0 && pool.every((m) => hardProviders.has(m.provider))) {
					throw new RouterStop(
						`${STOP_MARK} every provider failed on this task. Send a message to continue; /router-status shows recent health.`,
						hard.at(-1)?.error,
					);
				}
				const pick = await choose(ctx, request.messages, pool, failures, current, request.reason, request.signal);

				if (!direct) {
					const wait = waitFor(pick.model, failures, now);
					const firstTransient = failures.find((f) => f.transient)?.atMs ?? now;
					const cap = wait.reported ? MAX_RESET_WAIT_MS : MAX_BLIND_WAIT_MS;
					if (wait.ms > 0 && now + wait.ms - firstTransient > cap) {
						const minutes = Math.max(1, Math.ceil((now - firstTransient) / 60_000));
						const until = new Date(now + wait.ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
						throw new RouterStop(
							wait.reported
								? `${STOP_MARK} every model is busy until about ${until}. Send a message after that to continue.`
								: `${STOP_MARK} every model is still busy after ${minutes} min and no provider said when it frees up. Send a message to continue.`,
						);
					}
					if (wait.ms > 0) {
						ctx.ui?.setStatus?.("router", `router: ${pick.model} is busy, waiting ${Math.ceil(wait.ms / 1000)} s`);
						try {
							await sleep(wait.ms, request.signal);
						} finally {
							ctx.ui?.setStatus?.("router", undefined);
						}
					}
				}

				const model = ctx.modelRegistry.find(providerOf(pick.model), pick.model.slice(pick.model.indexOf("/") + 1));
				if (!model) throw new RouterStop(`${STOP_MARK} ${pick.model} is not in the model catalog.`);
				const thinking = atLeast(pick.thinking, request.thinkingLevel);
				trace({
					reason: request.reason,
					by: pick.by,
					picked: pick.model,
					thinking,
					failures: failures.map((f) => `${f.ref}:${f.transient ? "transient" : "hard"}`),
					offered: pool.map(ref),
				});
				return { model, thinkingLevel: thinking, state: { model: pick.model, thinking } } satisfies ModelRoute<RouterState>;
			},
		} as any);
		profiles.set(profile.id, profile);
	}

	function registerProvider(provider: string, name: string) {
		if (!profiles.has(provider)) register({ id: provider, name: `${name} only`, provider });
		for (const [alias, target] of Object.entries(readConfig().aliases)) {
			if (target === provider && !profiles.has(alias)) register({ id: alias, name: `${name} only`, provider });
		}
	}

	/**
	 * Registers `router/<provider>` for each provider with credentials, and remembers the list. pi
	 * resolves `--model` and a resumed session's model before session_start, so the next process
	 * registers the remembered providers at load time.
	 */
	function syncProfiles(ctx: ExtensionContext) {
		const config = readConfig();
		const seen = new Map<string, string>();
		for (const m of ctx.modelRegistry.getAvailable()) {
			if (isChat(m) && !config.exclude.includes(m.provider)) seen.set(m.provider, ctx.modelRegistry.getProviderDisplayName(m.provider));
		}
		for (const [provider, name] of seen) registerProvider(provider, name);
		setMeta("providers", JSON.stringify(Object.fromEntries(seen)));
	}

	register({ id: "auto", name: "Auto (all providers)" });
	try {
		const known = JSON.parse(getMeta("providers") ?? "{}") as Record<string, string>;
		for (const [provider, name] of Object.entries(known)) {
			if (!readConfig().exclude.includes(provider)) registerProvider(provider, name);
		}
	} catch {}

	pi.on("session_start", async (_event, ctx) => syncProfiles(ctx));

	// Every response the agent loop finishes is recorded, whichever model answered it.
	pi.on("message_end", async (event, ctx) => {
		if (event.message.role !== "assistant") return;
		const message = event.message as AssistantMessage;
		// A routing failure names the virtual model; it says nothing about a provider.
		if (!message.provider || !message.model || message.api === VIRTUAL_API) return;
		const diagnostics: Record<string, unknown> = {};
		for (const item of message.diagnostics ?? []) {
			const json = JSON.stringify(item.details ?? null);
			// Large diagnostics (transcript replays and the like) are not health data.
			if (json.length <= 4_000) diagnostics[item.type] = item.details;
		}
		const attempt: Attempt = {
			key: `${ctx.sessionManager.getSessionId()}:${message.timestamp}:${message.provider}/${message.model}`,
			atMs: message.timestamp ?? Date.now(),
			session: ctx.sessionManager.getSessionId(),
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

	/**
	 * A failed turn on a router model is not over: the failed response is taken out of the model's
	 * context and the turn continues, so the next request reads the failure from router.db, not
	 * from a line in the conversation. Sessions pinned to one model are left to pi.
	 */
	pi.on("agent_before_settle", async (event, ctx) => {
		if (event.outcome !== "error") return;
		if (ctx.model?.provider !== ROUTER_PROVIDER || !profiles.has(ctx.model.id)) return;
		const branch = ctx.sessionManager.getBranch();
		const last = [...branch].reverse().find((e) => e.type === "message" && e.message.role === "assistant");
		if (!last || last.type !== "message" || last.message.role !== "assistant") return;
		const message = last.message as AssistantMessage;
		if (!message.errorMessage || message.api === VIRTUAL_API || message.errorMessage.startsWith(STOP_MARK)) return;
		if (isContextOverflow(message, 0)) return;
		const messages = branch.flatMap((e) => (e.type === "message" ? [e.message] : []));
		const failures = taskFailures(messages, ctx.sessionManager.getSessionId());
		if (failures.filter((f) => !f.transient).length >= MAX_TASK_FAILURES) return;
		return {
			entries: [...event.entries, { type: "context_edit", targetId: last.id, replacement: null }],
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
			ctx.ui.notify(`${remove ? "Included" : "Excluded"} ${provider}. /reload to update the router models.`, "info");
		},
	});

	pi.registerCommand("router-status", {
		description: "Show the provider health, usage and notes the router sees",
		handler: async (_args, ctx) => {
			const now = Date.now();
			const lines = health(now - HEALTH_WINDOW_MS, "model").map((row) => healthText(row.key, row, now) ?? row.key);
			const notes = notesSince(now - USAGE_WINDOW_MS).map((n) => `note ${minutesAgo(n.atMs, now)} min ago: ${n.about ?? ""} ${n.text}`);
			ctx.ui.notify([...lines, ...notes].join("\n") || "No router data yet.", "info");
		},
	});

	pi.on("session_shutdown", async () => closeStore());
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(new Error("aborted"));
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				reject(new Error("aborted"));
			},
			{ once: true },
		);
	});
}
