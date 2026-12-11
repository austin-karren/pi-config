/**
 * router.db: what every pi process on this machine has learned about models, shared through one
 * SQLite file. Writes are single statements or short transactions, so concurrent lanes never lose
 * each other's rows. Every function degrades to "nothing known" when the database is unavailable
 * or busy: the store informs routing and must never hold it up.
 */

import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const DB_PATH = process.env.PI_ROUTER_DB ?? join(getAgentDir(), "router.db");

/** Short, so a lane holding a write lock delays routing by a fraction of a second, not seconds. */
const BUSY_MS = 100;
/** After a busy database, skip it for this long, so one route pays for the lock at most once. */
const SKIP_AFTER_BUSY_MS = 2_000;
/** After the database fails to open, wait this long before trying again, so routing stays fast. */
const REOPEN_AFTER_MS = 30_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS attempts (
	key TEXT PRIMARY KEY,
	at_ms INTEGER NOT NULL,
	session TEXT,
	profile TEXT,
	reason TEXT,
	provider TEXT NOT NULL,
	model TEXT NOT NULL,
	thinking TEXT,
	outcome TEXT NOT NULL,
	error TEXT,
	input_tokens INTEGER,
	output_tokens INTEGER,
	cache_read INTEGER,
	cache_write INTEGER,
	cost REAL,
	diagnostics TEXT
);
CREATE INDEX IF NOT EXISTS attempts_at ON attempts (at_ms);
CREATE INDEX IF NOT EXISTS attempts_model ON attempts (provider, model, at_ms);
CREATE INDEX IF NOT EXISTS attempts_session ON attempts (session, at_ms);
CREATE TABLE IF NOT EXISTS notes (
	id INTEGER PRIMARY KEY,
	at_ms INTEGER NOT NULL,
	about TEXT,
	text TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
	key TEXT PRIMARY KEY,
	value TEXT
);
DROP TABLE IF EXISTS benchmarks;
DROP TABLE IF EXISTS benchmark_info;
DROP TABLE IF EXISTS benchmark_models;
`;

export interface Attempt {
	key: string;
	atMs: number;
	session?: string;
	profile?: string;
	reason?: string;
	provider: string;
	model: string;
	thinking?: string;
	/** The response's stop reason, as pi reports it. */
	outcome: string;
	error?: string;
	inputTokens?: number;
	outputTokens?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: number;
	/** Small diagnostics the provider attached to the response, keyed by type. */
	diagnostics?: Record<string, unknown>;
}

export interface FailureRow {
	provider: string;
	model: string;
	reason: string | null;
	error: string | null;
	at_ms: number;
}

/** One model's or one provider's record over a window. */
export interface HealthRow {
	key: string;
	requests: number;
	failures: number;
	/** Failed responses since the last successful one. */
	streak: number;
	last_ok: number | null;
	last_err: number | null;
	last_error: string | null;
}

export interface DiagnosticRow {
	provider: string;
	at_ms: number;
	diagnostics: string;
}

export interface UsageRow {
	provider: string;
	requests: number;
	input_tokens: number;
	output_tokens: number;
	cost: number;
}

export interface Note {
	atMs: number;
	about: string | null;
	text: string;
}

let db: DatabaseSync | undefined;
let failedAt = 0;
let busyUntil = 0;

function pause(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function restrict(): void {
	for (const path of [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`]) {
		try {
			chmodSync(path, 0o600);
		} catch {}
	}
}

function database(): DatabaseSync | undefined {
	if (db) return db;
	if (Date.now() - failedAt < REOPEN_AFTER_MS) return undefined;
	for (let attempt = 1; attempt <= 3; attempt++) {
		let next: DatabaseSync | undefined;
		try {
			mkdirSync(dirname(DB_PATH), { recursive: true });
			next = new DatabaseSync(DB_PATH);
			next.exec(`PRAGMA busy_timeout = ${BUSY_MS}`);
			// Persistent once set; a process that loses the race to set it sees it set by the winner.
			try {
				next.exec("PRAGMA journal_mode = WAL");
			} catch {}
			next.exec(SCHEMA);
			restrict();
			db = next;
			return db;
		} catch {
			try {
				next?.close();
			} catch {}
			pause(20 * attempt);
		}
	}
	failedAt = Date.now();
	return undefined;
}

function safe<T>(fallback: T, use: (db: DatabaseSync) => T): T {
	if (Date.now() < busyUntil) return fallback;
	const handle = database();
	if (!handle) return fallback;
	try {
		return use(handle);
	} catch (error) {
		if (/busy|locked/i.test(String((error as Error)?.message))) busyUntil = Date.now() + SKIP_AFTER_BUSY_MS;
		return fallback;
	}
}

export function closeStore(): void {
	try {
		db?.close();
	} catch {}
	db = undefined;
}

/** Inserts responses; one already recorded (same key) is left as it is. */
export function recordAttempts(attempts: readonly Attempt[]): void {
	if (attempts.length === 0) return;
	safe(undefined, (handle) => {
		const insert = handle.prepare(
			`INSERT OR IGNORE INTO attempts (key, at_ms, session, profile, reason, provider, model, thinking, outcome, error,
				input_tokens, output_tokens, cache_read, cache_write, cost, diagnostics)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		);
		handle.exec("BEGIN");
		try {
			for (const a of attempts) {
				insert.run(
					a.key,
					a.atMs,
					a.session ?? null,
					a.profile ?? null,
					a.reason ?? null,
					a.provider,
					a.model,
					a.thinking ?? null,
					a.outcome,
					a.error ?? null,
					a.inputTokens ?? null,
					a.outputTokens ?? null,
					a.cacheRead ?? null,
					a.cacheWrite ?? null,
					a.cost ?? null,
					a.diagnostics && Object.keys(a.diagnostics).length > 0 ? JSON.stringify(a.diagnostics) : null,
				);
			}
			handle.exec("COMMIT");
		} catch (error) {
			handle.exec("ROLLBACK");
			throw error;
		}
	});
}

/** Failed responses of one session since `sinceMs`, including ones pi dropped from the transcript to retry. */
export function failuresSince(session: string, sinceMs: number): FailureRow[] {
	return safe([], (handle) =>
		handle
			.prepare(
				"SELECT provider, model, reason, error, at_ms FROM attempts WHERE session = ? AND at_ms >= ? AND outcome = 'error' ORDER BY at_ms",
			)
			.all(session, sinceMs) as unknown as FailureRow[],
	);
}

const MODEL_HEALTH = `
WITH h AS (
	SELECT provider, model, COUNT(*) AS requests, SUM(outcome = 'error') AS failures,
		MAX(CASE WHEN outcome = 'stop' THEN at_ms END) AS last_ok,
		MAX(CASE WHEN outcome = 'error' THEN at_ms END) AS last_err
	FROM attempts WHERE at_ms > ?1 GROUP BY provider, model
)
SELECT provider || '/' || model AS key, requests, failures, last_ok, last_err,
	(SELECT COUNT(*) FROM attempts e WHERE e.provider = h.provider AND e.model = h.model
		AND e.outcome = 'error' AND e.at_ms > COALESCE(h.last_ok, ?1)) AS streak,
	(SELECT substr(e.error, 1, 300) FROM attempts e WHERE e.provider = h.provider AND e.model = h.model
		AND e.at_ms = h.last_err LIMIT 1) AS last_error
FROM h`;

const PROVIDER_HEALTH = `
WITH h AS (
	SELECT provider, COUNT(*) AS requests, SUM(outcome = 'error') AS failures,
		MAX(CASE WHEN outcome = 'stop' THEN at_ms END) AS last_ok,
		MAX(CASE WHEN outcome = 'error' THEN at_ms END) AS last_err
	FROM attempts WHERE at_ms > ?1 GROUP BY provider
)
SELECT provider AS key, requests, failures, last_ok, last_err,
	(SELECT COUNT(*) FROM attempts e WHERE e.provider = h.provider
		AND e.outcome = 'error' AND e.at_ms > COALESCE(h.last_ok, ?1)) AS streak,
	(SELECT substr(e.error, 1, 300) FROM attempts e WHERE e.provider = h.provider
		AND e.at_ms = h.last_err LIMIT 1) AS last_error
FROM h`;

/** Each model's (`provider/model`) or each provider's record since `sinceMs`, aggregated in SQL. */
export function health(sinceMs: number, by: "model" | "provider"): HealthRow[] {
	return safe([], (handle) => handle.prepare(by === "model" ? MODEL_HEALTH : PROVIDER_HEALTH).all(sinceMs) as unknown as HealthRow[]);
}

/** The newest diagnostics each provider attached to a response since `sinceMs`. */
export function latestDiagnostics(sinceMs: number): DiagnosticRow[] {
	return safe([], (handle) =>
		handle
			.prepare(
				`SELECT a.provider, a.at_ms, a.diagnostics FROM attempts a
				WHERE a.diagnostics IS NOT NULL AND a.at_ms > ?1 AND a.at_ms = (
					SELECT MAX(b.at_ms) FROM attempts b WHERE b.provider = a.provider AND b.diagnostics IS NOT NULL AND b.at_ms > ?1
				)`,
			)
			.all(sinceMs) as unknown as DiagnosticRow[],
	);
}

export function usageSince(sinceMs: number): UsageRow[] {
	return safe([], (handle) =>
		handle
			.prepare(
				`SELECT provider, COUNT(*) AS requests, COALESCE(SUM(input_tokens), 0) AS input_tokens,
					COALESCE(SUM(output_tokens), 0) AS output_tokens, COALESCE(SUM(cost), 0) AS cost
				FROM attempts WHERE at_ms > ? GROUP BY provider`,
			)
			.all(sinceMs) as unknown as UsageRow[],
	);
}

export function addNote(about: string | null, text: string): boolean {
	return safe(false, (handle) => {
		handle.prepare("INSERT INTO notes (at_ms, about, text) VALUES (?, ?, ?)").run(Date.now(), about, text);
		return true;
	});
}

export function clearNotes(): boolean {
	return safe(false, (handle) => {
		handle.exec("DELETE FROM notes");
		return true;
	});
}

export function notesSince(sinceMs: number): Note[] {
	return safe([], (handle) =>
		(
			handle.prepare("SELECT at_ms, about, text FROM notes WHERE at_ms > ? ORDER BY at_ms").all(sinceMs) as unknown as Array<{
				at_ms: number;
				about: string | null;
				text: string;
			}>
		).map((row) => ({ atMs: row.at_ms, about: row.about, text: row.text })),
	);
}

export function getMeta(key: string): string | undefined {
	return safe(undefined, (handle) => {
		const row = handle.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
		return row?.value;
	});
}

export function setMeta(key: string, value: string): void {
	safe(undefined, (handle) => {
		handle.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
	});
}
