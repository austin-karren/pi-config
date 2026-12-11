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
	/** Extra names for `router/<provider>` models, such as an old name a lane still selects. */
	aliases: Record<string, string>;
}

/**
 * Written once when router.json does not exist. Nothing personal here: the user's exclusions and
 * preferences go in router.json, which is never published.
 */
const SEED: RouterConfig = {
	exclude: [],
	preferences: [],
	aliases: {},
};

function strings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function aliases(value: unknown): Record<string, string> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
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
		return { exclude: strings(parsed.exclude), preferences: strings(parsed.preferences), aliases: aliases(parsed.aliases) };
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
