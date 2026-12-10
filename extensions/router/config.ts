/**
 * router.json: the user's own routing settings, kept beside auth.json and never published.
 * `exclude` lists provider ids the router never offers. `preferences` is plain text the
 * classifier reads; it decides nothing by itself.
 */

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const CONFIG_PATH = process.env.PI_ROUTER_CONFIG ?? join(getAgentDir(), "router.json");

export interface RouterConfig {
	exclude: string[];
	preferences: string[];
}

/**
 * Written once when router.json does not exist. Nothing personal here: the user's exclusions and
 * preferences go in router.json, which is never published.
 */
const SEED: RouterConfig = {
	exclude: [],
	preferences: [],
};

function strings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export function readConfig(): RouterConfig {
	let text: string;
	try {
		text = readFileSync(CONFIG_PATH, "utf8");
	} catch {
		writeConfig(SEED);
		return structuredClone(SEED);
	}
	try {
		const parsed = JSON.parse(text) as Partial<RouterConfig>;
		return { exclude: strings(parsed.exclude), preferences: strings(parsed.preferences) };
	} catch {
		// A hand edit that broke the JSON must not stop routing.
		return structuredClone(SEED);
	}
}

export function writeConfig(config: RouterConfig): void {
	try {
		const temp = `${CONFIG_PATH}.${process.pid}.tmp`;
		writeFileSync(temp, `${JSON.stringify(config, null, "\t")}\n`, { mode: 0o600 });
		renameSync(temp, CONFIG_PATH);
	} catch {}
}
