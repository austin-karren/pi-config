/**
 * router.db: what every pi process on this machine has learned about models, shared through one
 * SQLite file. Writes are single statements or short transactions, so concurrent lanes never lose
 * each other's rows. Every function degrades to "nothing known" when the database is unavailable:
 * the store informs routing and must never block it.
 */

import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const DB_PATH = process.env.PI_ROUTER_DB ?? join(getAgentDir(), "router.db");

const BUSY_MS = 2_000;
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
CREATE TABLE IF NOT EXISTS notes (
	id INTEGER PRIMARY KEY,
	at_ms INTEGER NOT NULL,
	about TEXT,
	text TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS benchmarks (
	model_key TEXT NOT NULL,
	benchmark TEXT NOT NULL,
	effort TEXT NOT NULL,
	score REAL NOT NULL,
	PRIMARY KEY (model_key, benchmark, effort)
);
CREATE TABLE IF NOT EXISTS benchmark_info (
	name TEXT PRIMARY KEY,
	released TEXT,
	superseded_by TEXT
);
CREATE TABLE IF NOT EXISTS benchmark_models (
	model_key TEXT PRIMARY KEY,
	display_name TEXT,
	organization TEXT,
	released TEXT
);
CREATE TABLE IF NOT EXISTS meta (
	key TEXT PRIMARY KEY,
	value TEXT
);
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

export interface AttemptRow {
	provider: string;
	model: string;
	outcome: string;
	error: string | null;
	at_ms: number;
	diagnostics: string | null;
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

export interface BenchmarkRow {
	model_key: string;
	benchmark: string;
	effort: string;
	score: number;
}

let db: DatabaseSync | undefined;
let failedAt = 0;

function pause(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function database(): DatabaseSync | undefined {
	if (db) return db;
	if (Date.now() - failedAt < REOPEN_AFTER_MS) return undefined;
	for (let attempt = 1; attempt <= 5; attempt++) {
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
			db = next;
			return db;
		} catch {
			try {
				next?.close();
			} catch {}
			pause(50 * attempt);
		}
	}
	failedAt = Date.now();
	return undefined;
}

function safe<T>(fallback: T, use: (db: DatabaseSync) => T): T {
	const handle = database();
	if (!handle) return fallback;
	try {
		return use(handle);
	} catch {
		return fallback;
	}
}

export function closeStore(): void {
	try {
		db?.close();
	} catch {}
	db = undefined;
}

/** Inserts one response; a response already recorded (same key) is left as it is. */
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

export function attemptsSince(sinceMs: number): AttemptRow[] {
	return safe([], (handle) =>
		handle
			.prepare(
				"SELECT provider, model, outcome, error, at_ms, diagnostics FROM attempts WHERE at_ms > ? ORDER BY at_ms",
			)
			.all(sinceMs) as unknown as AttemptRow[],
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

/**
 * Takes a job for this process unless another process took it less than `staleMs` ago, so a
 * machine-wide job such as the benchmark download runs once, not once per lane.
 */
export function claim(key: string, staleMs: number): boolean {
	return safe(false, (handle) => {
		handle.exec("BEGIN IMMEDIATE");
		try {
			const row = handle.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
			const now = Date.now();
			if (row && now - Number(row.value) < staleMs) {
				handle.exec("COMMIT");
				return false;
			}
			handle.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, String(now));
			handle.exec("COMMIT");
			return true;
		} catch (error) {
			handle.exec("ROLLBACK");
			throw error;
		}
	});
}

export interface BenchmarkSnapshot {
	scores: BenchmarkRow[];
	info: Array<{ name: string; released: string | null; superseded_by: string | null }>;
	models: Array<{ model_key: string; display_name: string | null; organization: string | null; released: string | null }>;
}

/** Replaces all benchmark data in one transaction, so readers see the old set or the new one. */
export function replaceBenchmarks(snapshot: BenchmarkSnapshot): void {
	safe(undefined, (handle) => {
		handle.exec("BEGIN IMMEDIATE");
		try {
			handle.exec("DELETE FROM benchmarks; DELETE FROM benchmark_info; DELETE FROM benchmark_models;");
			const score = handle.prepare("INSERT OR REPLACE INTO benchmarks (model_key, benchmark, effort, score) VALUES (?, ?, ?, ?)");
			for (const row of snapshot.scores) score.run(row.model_key, row.benchmark, row.effort, row.score);
			const info = handle.prepare("INSERT OR REPLACE INTO benchmark_info (name, released, superseded_by) VALUES (?, ?, ?)");
			for (const row of snapshot.info) info.run(row.name, row.released, row.superseded_by);
			const model = handle.prepare(
				"INSERT OR REPLACE INTO benchmark_models (model_key, display_name, organization, released) VALUES (?, ?, ?, ?)",
			);
			for (const row of snapshot.models) model.run(row.model_key, row.display_name, row.organization, row.released);
			handle.exec("COMMIT");
		} catch (error) {
			handle.exec("ROLLBACK");
			throw error;
		}
	});
}

export function loadBenchmarks(): BenchmarkSnapshot {
	return safe({ scores: [], info: [], models: [] }, (handle) => ({
		scores: handle.prepare("SELECT model_key, benchmark, effort, score FROM benchmarks").all() as unknown as BenchmarkRow[],
		info: handle.prepare("SELECT name, released, superseded_by FROM benchmark_info").all() as unknown as BenchmarkSnapshot["info"],
		models: handle
			.prepare("SELECT model_key, display_name, organization, released FROM benchmark_models")
			.all() as unknown as BenchmarkSnapshot["models"],
	}));
}

export function failuresSince(session: string, sinceMs: number): AttemptRow[] {
	return safe([], (handle) =>
		handle
			.prepare(
				"SELECT provider, model, outcome, error, at_ms, diagnostics FROM attempts WHERE session = ? AND at_ms >= ? AND outcome = 'error' ORDER BY at_ms",
			)
			.all(session, sinceMs) as unknown as AttemptRow[],
	);
}
