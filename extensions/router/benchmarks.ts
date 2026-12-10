/**
 * Public benchmark scores from Epoch AI's benchmarking hub, downloaded at most once a day per
 * machine and kept in router.db. Models are matched to pi's catalog by id or display name, so a
 * model from a new provider gets scores as soon as Epoch publishes them, and one Epoch does not
 * cover simply has none.
 */

import { inflateRawSync } from "node:zlib";
import type { Model } from "@earendil-works/pi-ai";
import { type BenchmarkRow, type BenchmarkSnapshot, claim, loadBenchmarks, replaceBenchmarks, setMeta } from "./store";

const SOURCE = "https://epoch.ai/data/benchmark_data.zip";
const SYNC_EVERY_MS = 20 * 3_600_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
/** Benchmarks sent to the classifier, chosen by how many of the offered models they cover. */
const MAX_BENCHMARKS = 14;

/** Entries of a zip archive by name. Handles stored and deflated entries, which is what Epoch ships. */
function unzip(buffer: Buffer): Map<string, Buffer> {
	const files = new Map<string, Buffer>();
	let end = buffer.length - 22;
	while (end >= 0 && buffer.readUInt32LE(end) !== 0x06054b50) end--;
	if (end < 0) throw new Error("not a zip archive");
	const count = buffer.readUInt16LE(end + 10);
	let at = buffer.readUInt32LE(end + 16);
	for (let index = 0; index < count; index++) {
		if (buffer.readUInt32LE(at) !== 0x02014b50) break;
		const method = buffer.readUInt16LE(at + 10);
		const compressedSize = buffer.readUInt32LE(at + 20);
		const nameLength = buffer.readUInt16LE(at + 28);
		const extraLength = buffer.readUInt16LE(at + 30);
		const commentLength = buffer.readUInt16LE(at + 32);
		const localHeader = buffer.readUInt32LE(at + 42);
		const name = buffer.toString("utf8", at + 46, at + 46 + nameLength);
		const dataStart = localHeader + 30 + buffer.readUInt16LE(localHeader + 26) + buffer.readUInt16LE(localHeader + 28);
		const data = buffer.subarray(dataStart, dataStart + compressedSize);
		if (method === 0) files.set(name, Buffer.from(data));
		else if (method === 8) files.set(name, inflateRawSync(data));
		at += 46 + nameLength + extraLength + commentLength;
	}
	return files;
}

/** RFC 4180 CSV: quoted fields may hold commas, quotes and newlines. */
function parseCsv(text: string): Array<Record<string, string>> {
	const rows: string[][] = [];
	let row: string[] = [];
	let field = "";
	let quoted = false;
	for (let index = 0; index < text.length; index++) {
		const char = text[index];
		if (quoted) {
			if (char === '"') {
				if (text[index + 1] === '"') {
					field += '"';
					index++;
				} else quoted = false;
			} else field += char;
		} else if (char === '"') quoted = true;
		else if (char === ",") {
			row.push(field);
			field = "";
		} else if (char === "\n" || char === "\r") {
			if (char === "\r" && text[index + 1] === "\n") index++;
			row.push(field);
			rows.push(row);
			row = [];
			field = "";
		} else field += char;
	}
	if (field || row.length) {
		row.push(field);
		rows.push(row);
	}
	const [header, ...body] = rows;
	if (!header) return [];
	return body
		.filter((cells) => cells.some((cell) => cell.trim()))
		.map((cells) => Object.fromEntries(header.map((name, column) => [name.trim(), (cells[column] ?? "").trim()])));
}

/** Epoch names a scored run `<model>_<effort>`, for example `claude-opus-5-5_high`. */
function splitVersion(version: string): { key: string; effort: string } {
	const cut = version.lastIndexOf("_");
	return cut > 0 ? { key: version.slice(0, cut), effort: version.slice(cut + 1) } : { key: version, effort: "unknown" };
}

export function normalize(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");
}

function parseArchive(archive: Buffer): BenchmarkSnapshot {
	const files = unzip(archive);
	const text = (name: string) => files.get(name)?.toString("utf8") ?? "";
	const scores: BenchmarkRow[] = [];
	const info: BenchmarkSnapshot["info"] = [];

	for (const bench of parseCsv(text("benchmark_metadata.csv"))) {
		const name = bench.benchmark;
		const file = bench.source_file;
		const column = bench.score_column;
		if (!name || !file || !column) continue;
		info.push({ name, released: bench.release_date || null, superseded_by: bench.superseded_by || null });
		const scale = Number(bench.scale) || 1;
		for (const row of parseCsv(text(file))) {
			const version = row["Model version"];
			const score = Number(row[column]);
			if (!version || !Number.isFinite(score) || row[column] === "") continue;
			const { key, effort } = splitVersion(version);
			scores.push({ model_key: key, benchmark: name, effort, score: score * scale });
		}
	}

	const models: BenchmarkSnapshot["models"] = [];
	const groups = new Map<string, string[]>();
	for (const row of parseCsv(text("model_metadata.csv"))) {
		if (!row.model_version) continue;
		const { key } = splitVersion(row.model_version);
		if (!models.some((model) => model.model_key === key)) {
			models.push({
				model_key: key,
				display_name: row.model_group || row.display_name || null,
				organization: row.organization || null,
				released: row.date || null,
			});
		}
		if (row.model_group) groups.set(row.model_group, [...(groups.get(row.model_group) ?? []), key]);
	}

	// The capabilities index scores a model, not a run; spread it to every key of that model.
	const eciFile = [...files.keys()].find((name) => name.endsWith("eci_scores.csv"));
	if (eciFile) {
		info.push({ name: "Epoch Capabilities Index", released: null, superseded_by: null });
		for (const row of parseCsv(text(eciFile))) {
			const eci = Number(row.eci);
			if (!Number.isFinite(eci)) continue;
			const keys = new Set([...(groups.get(row.Model) ?? []), normalize(row.Model)]);
			for (const key of keys) scores.push({ model_key: key, benchmark: "Epoch Capabilities Index", effort: "all", score: eci });
		}
	}
	return { scores, info, models };
}

/** Downloads and stores the benchmark data unless another pi process did so recently. */
export async function syncBenchmarks(signal?: AbortSignal): Promise<void> {
	if (!claim("benchmarks.sync", SYNC_EVERY_MS)) return;
	const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
	const response = await fetch(SOURCE, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
	if (!response.ok) throw new Error(`benchmark download failed: HTTP ${response.status}`);
	const snapshot = parseArchive(Buffer.from(await response.arrayBuffer()));
	if (snapshot.scores.length === 0) throw new Error("benchmark archive had no scores");
	replaceBenchmarks(snapshot);
	setMeta("benchmarks.syncedAt", String(Date.now()));
}

export interface ModelBenchmarks {
	/** Epoch's name for the model, when matched. */
	matched?: string;
	/** Best score across reasoning efforts, by benchmark. */
	scores: Record<string, number>;
}

/** Benchmark scores for each offered model, limited to the benchmarks that cover the most of them. */
export function benchmarksFor(models: readonly Model<any>[]): Map<string, ModelBenchmarks> {
	const snapshot = loadBenchmarks();
	const result = new Map<string, ModelBenchmarks>();
	if (snapshot.scores.length === 0) return result;

	const superseded = new Set(snapshot.info.filter((row) => row.superseded_by).map((row) => row.name));
	const keys = new Set(snapshot.scores.map((row) => row.model_key));
	const byName = new Map(
		snapshot.models.filter((model) => model.display_name).map((model) => [normalize(model.display_name!), model.model_key]),
	);
	const match = (model: Model<any>): string | undefined => {
		const id = normalize(model.id);
		if (keys.has(id)) return id;
		const named = byName.get(normalize(model.name));
		if (named) return named;
		// Dated ids such as `claude-haiku-4-5-20251001` extend Epoch's key.
		let best: string | undefined;
		for (const key of keys) {
			if (id.startsWith(`${key}-`) && (!best || key.length > best.length)) best = key;
		}
		return best;
	};

	const matched = new Map<string, string>();
	for (const model of models) {
		const key = match(model);
		if (key) matched.set(`${model.provider}/${model.id}`, key);
	}
	const wanted = new Set(matched.values());
	const best = new Map<string, Map<string, number>>();
	for (const row of snapshot.scores) {
		if (!wanted.has(row.model_key) || superseded.has(row.benchmark)) continue;
		const scores = best.get(row.model_key) ?? new Map<string, number>();
		scores.set(row.benchmark, Math.max(scores.get(row.benchmark) ?? -Infinity, row.score));
		best.set(row.model_key, scores);
	}
	const coverage = new Map<string, number>();
	for (const scores of best.values()) for (const name of scores.keys()) coverage.set(name, (coverage.get(name) ?? 0) + 1);
	const chosen = new Set(
		[...coverage]
			.filter(([, count]) => count >= Math.min(2, wanted.size))
			.sort((a, b) => b[1] - a[1])
			.slice(0, MAX_BENCHMARKS)
			.map(([name]) => name),
	);

	for (const model of models) {
		const ref = `${model.provider}/${model.id}`;
		const key = matched.get(ref);
		const scores: Record<string, number> = {};
		for (const [name, score] of best.get(key ?? "") ?? []) {
			if (chosen.has(name)) scores[name] = Math.round(score * 100) / 100;
		}
		result.set(ref, { matched: key, scores });
	}
	return result;
}
