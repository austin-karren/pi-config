/**
 * Router - virtual models that let the Jev classifier pick the models and thinking level per task.
 * Grew out of pi's examples/extensions/jev-router.ts.
 *
 * Registers three models under the `router` provider, one routing core with different providers:
 *
 * - `router/auto`: Claude (claude-code) and xAI (Grok).
 * - `router/claude`: Claude only. For work that must not leave Anthropic, such as money paths
 *   and security audits.
 * - `router/xai`: Grok only.
 *
 * On each message the user writes, Jev sees the prompt, the recent turns, the current model, the
 * phase, the context size, what each subscription has left, and PREFERENCES, and picks the lead
 * model, the implementer, and the thinking level. The router does not second-guess those picks.
 * The only rules are facts it cannot route around:
 *
 * - the profile's providers, and models the catalog has credentials for;
 * - a model only when the conversation fits its context window;
 * - in router/auto, a retry after a rate limit or overload moves to the other provider.
 *
 * After the lead's first successful `edit` or `write` of a task, the session moves to the
 * implementer Jev chose and stays there until the next user message. Every switch costs one
 * prompt-cache miss, so tool follow-ups stay on the turn's model, and Jev is told the cost.
 * Requests outside the agent loop, such as compaction summaries, go to the default implementer.
 *
 * A provider that answers 402 (out of credits, or no subscription) is left out of every pick for
 * EXHAUSTED_COOLDOWN_MS, then tried again. Pi does not retry a 402, so the router reads it from the
 * failed assistant message on the next request. Jev is not offered that provider's models and the
 * defaults move to the other provider. In a one-provider profile the error simply surfaces.
 *
 * The thinking level selected in /model is a floor; choose `low` to let Jev decide.
 *
 * Usage sources:
 * - Claude: ~/.agents/skills/workflow/bin/plan-usage.sh, the newest claude-code rate-limit record
 *   (combined 5-hour and 7-day windows; Claude Code reports no per-model quota).
 * - xAI: the catalog-price cost of this month's xai responses in ~/.pi/agent/sessions. SuperGrok
 *   is a flat subscription, so this is an API-price-equivalent meter, not a bill.
 *
 * Without TypeSafe credentials the router keeps the session's model, or Sonnet (Grok in
 * router/xai) for a new session, implements on Sonnet (Grok 4.3), and thinks at the selected level.
 */

import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";

const CLAUDE = "claude-code";
const XAI = "xai";

const FABLE = `${CLAUDE}/claude-fable-5-2`;
const OPUS = `${CLAUDE}/claude-opus-5-5`;
const SONNET = `${CLAUDE}/claude-sonnet-5-5`;
const HAIKU = `${CLAUDE}/claude-haiku-5-5`;
const GROK = `${XAI}/grok-4.7`;
const GROK_LIGHT = `${XAI}/grok-4.3`;

/** Standing preferences Jev follows unless the prompt says otherwise. Edit freely. */
const PREFERENCES = [
	"Grok for security audits and adversarial review",
	"Opus or Fable for hard design and hard debugging",
	"Sonnet for ordinary work",
	"Any model the user names or asks for in `prompt` wins over budget and cache",
];

const BUDGET = {
	claude: { plan: "Claude, about $400/month (two enterprise seats); rolling 5-hour and 7-day windows" },
	xai: { usdPerMonth: 30, plan: "xAI SuperGrok, $30/month" },
};

interface Candidate {
	ref: string;
	criteria: string;
}

/** Models Jev chooses the lead from, with what each is for. */
const LEADS: Record<string, Candidate> = {
	sonnet: { ref: SONNET, criteria: "Claude Sonnet 5.5 (Claude plan): routine and ordinary work" },
	opus: { ref: OPUS, criteria: "Claude Opus 5.5 (Claude plan): hard design, cross-cutting changes, hard debugging" },
	fable: {
		ref: FABLE,
		criteria: "Claude Fable 5.2 (Claude plan): the hardest, longest-running work; the most expensive Claude model",
	},
	grok: { ref: GROK, criteria: "Grok 4.7 (xAI): a capable lead on the small xAI plan" },
};

/** Models Jev chooses the implementer from. */
const IMPLEMENTERS: Record<string, Candidate> = {
	haiku: {
		ref: HAIKU,
		criteria: "Claude Haiku 5.5 (Claude plan): cheapest; fine for mechanical edits that follow a clear plan",
	},
	sonnet: { ref: SONNET, criteria: "Claude Sonnet 5.5 (Claude plan): ordinary implementation" },
	opus: { ref: OPUS, criteria: "Claude Opus 5.5 (Claude plan): implementation that still needs judgment" },
	grokLight: { ref: GROK_LIGHT, criteria: "Grok 4.3 (xAI): cheap implementation on the xAI plan; 1M context" },
};

const THINKING = {
	low: "quick or ordinary work",
	medium: "hard work that benefits from deliberate reasoning",
	high: "the hardest design or debugging; rare",
} as const;

/** Bigger models to try, in order, when a model's context window is too small. */
const STEP_UP: Record<string, string[]> = {
	[HAIKU]: [SONNET, OPUS],
	[SONNET]: [OPUS],
	[OPUS]: [FABLE],
	[FABLE]: [OPUS],
	[GROK]: [GROK_LIGHT, OPUS],
	[GROK_LIGHT]: [OPUS],
};

/**
 * Classifier models, tried in order until one has credentials.
 * Austin's self-hosted Inkling mini 2 goes here once it is registered as a classifier.
 */
const CLASSIFIERS: Array<[provider: string, id: string]> = [["typesafe", "jev-latest"]];

/** How long a provider that ran out of credits is left out before the router tries it again. */
const EXHAUSTED_COOLDOWN_MS = 15 * 60_000;
/** Errors that mean the account, not the request, is the problem: the same provider cannot work. */
const OUT_OF_CREDITS = /\b402\b|payment required|out of credits|insufficient (credits|funds|balance)|need a .{0,20}subscription/i;
/** Providers that answered with an out-of-credits error, and when to try them again. */
const exhaustedUntil = new Map<string, number>();

function isExhausted(providerId: string): boolean {
	return (exhaustedUntil.get(providerId) ?? 0) > Date.now();
}

/** Reads out-of-credits errors off assistant messages, so one from before a reload still counts. */
function noteExhausted(messages: readonly Message[]): void {
	for (const message of messages) {
		if (message.role !== "assistant" || message.stopReason !== "error") continue;
		if (!OUT_OF_CREDITS.test(message.errorMessage ?? "")) continue;
		const until = (message.timestamp ?? Date.now()) + EXHAUSTED_COOLDOWN_MS;
		if (until > (exhaustedUntil.get(message.provider) ?? 0)) exhaustedUntil.set(message.provider, until);
	}
}

/** Tools whose successful result means implementation has started. */
const EDIT_TOOLS = new Set(["edit", "write"]);

const PLAN_USAGE = join(homedir(), ".agents/skills/workflow/bin/plan-usage.sh");
const SESSIONS_DIR = process.env.PI_SESSIONS_DIR ?? join(homedir(), ".pi/agent/sessions");
const USAGE_TTL_MS = 2 * 60_000;

const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
type Level = (typeof LEVELS)[number];

interface RouterState {
	phase: "planning" | "implementation";
	/** `provider/id` of the model for this phase. */
	model: string;
	/** Jev's picks for the current task. */
	lead: string;
	implementer: string;
	thinking: Level;
}

type RouterRequest = ModelRouteRequest<RouterState>;

interface Verdict {
	lead: string;
	implementer: string;
	thinking: Level;
}

interface Usage {
	claude?: { fiveHour: number; sevenDay: number; allowed: boolean };
	xai: { spentUsd: number };
}

interface Profile {
	id: string;
	name: string;
	providers: ReadonlySet<string>;
	contextWindow: number;
	maxTokens: number;
}

const PROFILES: Profile[] = [
	{ id: "auto", name: "Auto (Claude + Grok)", providers: new Set([CLAUDE, XAI]), contextWindow: 1_000_000, maxTokens: 128_000 },
	{ id: "claude", name: "Claude", providers: new Set([CLAUDE]), contextWindow: 1_000_000, maxTokens: 128_000 },
	{ id: "xai", name: "xAI (Grok)", providers: new Set([XAI]), contextWindow: 500_000, maxTokens: 128_000 },
];

export default function (pi: ExtensionAPI) {
	// Shared by all three models; usage does not depend on which one asks.
	let usageCache: { at: number; value: Usage } | undefined;

	async function claudeUsage(signal?: AbortSignal): Promise<Usage["claude"]> {
		try {
			// Not pi.exec: route() outlives the captured `pi`, which throws once a reload makes it stale.
			// Exit code 2 means a window is RED; the JSON line is still printed first, so read stdout
			// whatever the exit code.
			const stdout = await new Promise<string>((resolve) =>
				execFile(PLAN_USAGE, ["--json"], { signal, timeout: 5000 }, (_error, out) => resolve(String(out ?? ""))),
			);
			const details = JSON.parse(stdout.split("\n")[0] ?? "")?.details;
			const windows = details?.unifiedWindows ?? {};
			if (typeof windows.five_hour?.utilization !== "number") return undefined;
			return {
				fiveHour: windows.five_hour.utilization,
				sevenDay: windows.seven_day?.utilization ?? 0,
				allowed: details.status === "allowed",
			};
		} catch {
			return undefined;
		}
	}

	/** Catalog-price cost of this month's xai responses across all sessions. */
	async function xaiSpend(): Promise<number> {
		const now = new Date();
		const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
		let total = 0;
		const dirs = await readdir(SESSIONS_DIR).catch(() => [] as string[]);
		for (const dir of dirs) {
			const files = await readdir(join(SESSIONS_DIR, dir)).catch(() => [] as string[]);
			for (const file of files) {
				if (!file.endsWith(".jsonl")) continue;
				const path = join(SESSIONS_DIR, dir, file);
				const info = await stat(path).catch(() => undefined);
				if (!info || info.mtimeMs < monthStart) continue;
				const text = await readFile(path, "utf8").catch(() => "");
				if (!text.includes(`"provider":"${XAI}"`)) continue;
				for (const line of text.split("\n")) {
					if (!line.includes(`"provider":"${XAI}"`) || !line.includes('"role":"assistant"')) continue;
					try {
						const entry = JSON.parse(line);
						if (entry.message?.provider !== XAI || Date.parse(entry.timestamp) < monthStart) continue;
						total += entry.message.usage?.cost?.total ?? 0;
					} catch {
						// A partly written last line.
					}
				}
			}
		}
		return total;
	}

	async function usage(signal?: AbortSignal): Promise<Usage> {
		if (usageCache && Date.now() - usageCache.at < USAGE_TTL_MS) return usageCache.value;
		const [claude, spentUsd] = await Promise.all([claudeUsage(signal), xaiSpend().catch(() => 0)]);
		const value = { claude, xai: { spentUsd } };
		usageCache = { at: Date.now(), value };
		return value;
	}

	for (const profile of PROFILES) registerProfile(profile);

	function registerProfile(profile: Profile) {
		const allows = (ref: string) => profile.providers.has(provider(ref));
		const mixed = profile.providers.size > 1;
		const allLeads = Object.fromEntries(Object.entries(LEADS).filter(([, c]) => allows(c.ref)));
		const allImplementers = Object.fromEntries(Object.entries(IMPLEMENTERS).filter(([, c]) => allows(c.ref)));
		// Claude unless this profile has no Claude, or Claude is out and Grok is not. Functions, because
		// which provider is out changes while the session runs.
		const claudeFirst = () => allows(SONNET) && (!isExhausted(CLAUDE) || !allows(GROK) || isExhausted(XAI));
		const defaultLead = () => (claudeFirst() ? SONNET : GROK);
		const defaultImplementer = () => (claudeFirst() ? SONNET : GROK_LIGHT);

		/** What each plan has left, as plain numbers for Jev to weigh. */
		function budget(u: Usage): Record<string, unknown> {
			const now = new Date();
			const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
			const daysLeft = daysInMonth - now.getDate() + 1;
			const out: Record<string, unknown> = {};
			if (allows(SONNET) && !isExhausted(CLAUDE)) {
				out.claude = {
					plan: BUDGET.claude.plan,
					fiveHourWindowUsed: u.claude?.fiveHour ?? null,
					sevenDayWindowUsed: u.claude?.sevenDay ?? null,
					allowed: u.claude?.allowed ?? null,
				};
			}
			if (allows(GROK) && !isExhausted(XAI)) {
				const spent = Math.round(u.xai.spentUsd * 100) / 100;
				const remaining = Math.max(0, Math.round((BUDGET.xai.usdPerMonth - spent) * 100) / 100);
				out.xai = {
					plan: BUDGET.xai.plan,
					spentThisMonthUsd: spent,
					remainingThisMonthUsd: remaining,
					daysLeftInMonth: daysLeft,
					remainingPerDayUsd: Math.round((remaining / daysLeft) * 100) / 100,
					note: "catalog-price meter on a flat plan; a typical lead turn costs $0.05 to $0.30",
				};
			}
			return out;
		}

		/** Jev's picks for the task in the latest user message, or undefined when no classifier answers. */
		async function classify(
			request: RouterRequest,
			ctx: ExtensionContext,
			u: Usage,
			currentModel: string | undefined,
			phase: RouterState["phase"] | undefined,
		): Promise<Verdict | undefined> {
			const classifier = CLASSIFIERS.map(([p, i]) => ctx.modelRegistry.findOfType("classifier", p, i)).find(
				(model) => model !== undefined,
			);
			if (!classifier) return undefined;

			// Models whose provider is out of credits are not offered, so Jev cannot pick them.
			const leads = Object.fromEntries(Object.entries(allLeads).filter(([, c]) => !isExhausted(provider(c.ref))));
			const implementers = Object.fromEntries(
				Object.entries(allImplementers).filter(([, c]) => !isExhausted(provider(c.ref))),
			);
			const questions: Record<string, any> = {
				thinking: {
					type: "choice",
					instructions:
						"How much reasoning effort should the lead model spend on `prompt`? Most work needs low; medium for hard work; high only for the hardest design or debugging.",
					criteria: THINKING,
				},
			};
			if (Object.keys(leads).length > 1) {
				questions.lead = {
					type: "choice",
					instructions:
						"Which model should plan and lead the work in `prompt`? Pick the model that fits the work. `budget` says what each plan has left; avoid a plan that would run out before its month or window ends. Switching away from `currentModel` costs a prompt-cache miss, so keep it unless the work clearly needs a different model. If `prompt` names a model or asks for a better or stronger one, that wins over budget and cache. `userPreferences` are standing preferences; follow them unless `prompt` says otherwise.",
					criteria: Object.fromEntries(Object.entries(leads).map(([key, c]) => [key, c.criteria])),
				};
			}
			if (Object.keys(implementers).length > 1) {
				questions.implementer = {
					type: "choice",
					instructions:
						"Once the lead has made its first edit, which model should carry out the rest of the edits for `prompt`? Cheaper is better when the work is mechanical; keep a stronger model when the edits still need judgment. Respect `budget` and `userPreferences`.",
					criteria: Object.fromEntries(Object.entries(implementers).map(([key, c]) => [key, c.criteria])),
				};
			}

			const result = await ctx.modelRegistry.classify(
				classifier,
				{
					state: {
						prompt: lastUserText(request.messages).slice(0, 16_000),
						recentTurns: recentTurns(request.messages),
						currentModel: currentModel ? nameOf(currentModel) : null,
						phase: phase ?? "new session",
						contextTokens: ctx.getContextUsage()?.tokens ?? null,
						budget: budget(u),
						userPreferences: PREFERENCES,
					},
					questions,
				},
				{ signal: request.signal },
			);
			if (result.stopReason !== "stop") return undefined;

			const choice = (key: string): string | undefined => {
				const answer = result.answers[key];
				return answer?.type === "choice" ? answer.choice : undefined;
			};
			const thinking = choice("thinking");
			return {
				lead: leads[choice("lead") ?? ""]?.ref ?? single(leads) ?? defaultLead(),
				implementer: implementers[choice("implementer") ?? ""]?.ref ?? single(implementers) ?? defaultImplementer(),
				thinking: thinking && thinking in THINKING ? (thinking as Level) : "low",
			};
		}

		/** The facts: a model this profile allows, with credentials, whose context window fits. */
		function limit(ctx: ExtensionContext, ref: string, fallback: string): string {
			const model = allows(ref) && !isExhausted(provider(ref)) && available(ctx, ref) ? ref : fallback;
			return fitting(ctx, model);
		}

		function available(ctx: ExtensionContext, ref: string): boolean {
			return ctx.modelRegistry.getAvailable().some((model) => model.provider === provider(ref) && model.id === id(ref));
		}

		/** The model itself, or the first bigger allowed one whose context window fits the conversation. */
		function fitting(ctx: ExtensionContext, ref: string): string {
			const tokens = ctx.getContextUsage()?.tokens;
			if (tokens == null) return ref;
			for (const candidate of [ref, ...(STEP_UP[ref] ?? []).filter((c) => allows(c) && !isExhausted(provider(c)))]) {
				const model = ctx.modelRegistry.find(provider(candidate), id(candidate));
				if (model && model.contextWindow >= tokens * 1.1) return candidate;
			}
			return ref;
		}

		function routeTo(
			request: RouterRequest,
			ctx: ExtensionContext,
			ref: string,
			thinking: Level,
			state?: RouterState,
		): ModelRoute<RouterState> {
			const model = ctx.modelRegistry.find(provider(ref), id(ref));
			if (!model) throw new Error(`Model ${ref} is not in the catalog`);
			return { model, thinkingLevel: atLeast(thinking, request.thinkingLevel), state };
		}

		pi.registerVirtualModel<RouterState>({
			provider: "router",
			id: profile.id,
			name: profile.name,
			thinkingLevels: ["low", "medium", "high", "xhigh"],
			contextWindow: profile.contextWindow,
			maxTokens: profile.maxTokens,
			async route(request, ctx) {
				// The failed message of a retry is not in `messages`, so read both.
				noteExhausted(request.messages);
				if (request.failed) noteExhausted([request.failed.message]);

				if (request.reason === "direct") {
					return routeTo(request, ctx, limit(ctx, defaultImplementer(), defaultImplementer()), "low");
				}

				const state = request.state;
				// A state from another router model, or from an older router, may name a model this one
				// may not use; treat it as no state so the next request picks again.
				const stateModel = state ? normalize(state.model) : undefined;
				// A model whose provider is out of credits is no longer current, so the request is picked again.
				const current =
					stateModel && allows(stateModel) && !isExhausted(provider(stateModel)) ? stateModel : undefined;
				const thinking = state?.thinking ?? "low";

				// router/auto: a retry after a rate limit or overload moves to the other provider.
				if (mixed && request.reason === "retry" && state && current && request.failed) {
					const error = request.failed.message.errorMessage ?? "";
					if (/rate.?limit|429|quota|overloaded|usage limit|529/i.test(error)) {
						const implementing = state.phase === "implementation";
						const other =
							provider(current) === XAI ? (implementing ? SONNET : OPUS) : implementing ? GROK_LIGHT : GROK;
						if (available(ctx, other) && !isExhausted(provider(other))) {
							const next = fitting(ctx, other);
							return routeTo(request, ctx, next, thinking, { ...state, model: next });
						}
					}
				}

				// Tool follow-ups and retries: keep the turn's model, except the lead's first successful
				// edit, which hands the rest of the task to the implementer Jev chose.
				if (request.reason !== "user" && state && current) {
					if (state.phase === "planning" && editedThisTurn(request.messages)) {
						const next = limit(ctx, normalize(state.implementer ?? defaultImplementer()), defaultImplementer());
						return routeTo(request, ctx, next, thinking, { ...state, phase: "implementation", model: next });
					}
					return routeTo(request, ctx, fitting(ctx, current), thinking);
				}

				// A message the user wrote, or no usable state on this branch: let Jev pick.
				const previous = request.previous?.model;
				const previousRef = previous ? `${previous.provider}/${previous.id}` : undefined;
				const currentRef =
					current ?? (previousRef && allows(previousRef) && !isExhausted(provider(previousRef)) ? previousRef : undefined);
				const u = await usage(request.signal);
				const verdict = (await classify(request, ctx, u, currentRef, current ? state?.phase : undefined).catch(
					() => undefined,
				)) ?? { lead: currentRef ?? defaultLead(), implementer: defaultImplementer(), thinking: "low" as Level };

				const lead = limit(ctx, verdict.lead, defaultLead());
				const implementer = limit(ctx, verdict.implementer, defaultImplementer());
				// Staying on the model that is already implementing continues that work; anything else
				// starts a task the lead plans first.
				const phase: RouterState["phase"] = state && lead === current ? state.phase : "planning";
				const next: RouterState = { phase, model: lead, lead, implementer, thinking: verdict.thinking };
				const changed =
					!state ||
					!current ||
					next.phase !== state.phase ||
					next.model !== current ||
					next.lead !== normalize(state.lead ?? "") ||
					next.implementer !== normalize(state.implementer ?? "") ||
					next.thinking !== state.thinking;
				return routeTo(request, ctx, lead, verdict.thinking, changed ? next : undefined);
			},
		});
	}
}

/** The single candidate's ref when there is exactly one, so Jev is not asked to choose. */
function single(table: Record<string, Candidate>): string | undefined {
	const refs = Object.values(table);
	return refs.length === 1 ? refs[0].ref : undefined;
}

function provider(ref: string): string {
	return ref.slice(0, ref.indexOf("/"));
}
function id(ref: string): string {
	return ref.slice(ref.indexOf("/") + 1);
}
/** States written by the old claude-code/auto router hold a bare claude-code model ID. */
function normalize(ref: string): string {
	return ref.includes("/") ? ref : `${CLAUDE}/${ref}`;
}
/** The key Jev knows a model by, so `currentModel` matches the choices it is offered. */
function nameOf(ref: string): string {
	for (const table of [LEADS, IMPLEMENTERS]) {
		for (const [key, c] of Object.entries(table)) if (c.ref === ref) return key;
	}
	return id(ref);
}

/** The higher of two thinking levels; `floor` is the level selected in /model. */
function atLeast(level: Level, floor: string | undefined): Level {
	const floorIndex = LEVELS.indexOf(floor as Level);
	return floorIndex > LEVELS.indexOf(level) ? (floor as Level) : level;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((block) => (block && typeof block === "object" && block.type === "text" ? [String(block.text)] : []))
		.join("\n");
}

function lastUserText(messages: readonly Message[]): string {
	return textOf(messages.filter((message) => message.role === "user").at(-1)?.content);
}

/** The last few user and assistant turns before the latest user message, trimmed. */
function recentTurns(messages: readonly Message[], count = 6): Array<{ role: string; text: string }> {
	const lastUser = messages.findLastIndex((message) => message.role === "user");
	const turns: Array<{ role: string; text: string }> = [];
	for (let i = lastUser - 1; i >= 0 && turns.length < count; i--) {
		const message = messages[i];
		if (message.role !== "user" && message.role !== "assistant") continue;
		const text = textOf(message.content).trim();
		if (!text) continue;
		turns.unshift({ role: message.role, text: text.slice(0, 1_500) });
	}
	return turns;
}

/** Whether a tool call since the last user message edited a file successfully. */
function editedThisTurn(messages: readonly Message[]): boolean {
	const lastUser = messages.findLastIndex((message) => message.role === "user");
	return messages
		.slice(lastUser + 1)
		.some((message) => message.role === "toolResult" && EDIT_TOOLS.has(message.toolName) && !message.isError);
}
