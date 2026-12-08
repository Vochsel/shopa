// shopa.json (non-secret settings, committed) + .env (secrets, never committed).
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export type Autonomy = "observe" | "assist" | "auto";
export type Risk = "read" | "write" | "publish" | "spend";

export interface Routine {
  name: string;
  /** "30m", "1h", "6h", "1d", "7d" */
  every: string;
  /** What to do; usually "Follow the <skill> skill." */
  prompt: string;
}

export interface McpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /** Risk applied to every tool of this server. Default "publish" (needs approval in assist mode). */
  risk?: Risk;
}

export interface ShopaConfig {
  shop: string;
  storeUrl: string;
  /** "provider/model" in order of preference; the first one with working auth is used. */
  models: string[];
  thinking: "off" | "minimal" | "low" | "medium" | "high";
  /** "provider/model" for product shots. Leave empty to auto-pick. */
  imageModel?: string;
  autonomy: Autonomy;
  /** Spend caps in minor units of the shop currency (cents). Only used when autonomy is "auto". */
  budget: { maxPerAction: number; maxPerDay: number };
  /** Tools listed here always need approval, whatever their risk. */
  alwaysAsk: string[];
  routines: Routine[];
  skillDirs: string[];
  mcpServers: Record<string, McpServerConfig>;
  /** Business brief loaded into every run: brand, voice, audience, goals, rules. */
  brief: string;
}

export const DEFAULT_CONFIG: ShopaConfig = {
  shop: "My Shop",
  storeUrl: "http://localhost:8787",
  models: ["anthropic/claude-sonnet-5-5", "openai-codex/gpt-6.2-sol", "openai/gpt-6.2-sol", "google/gemini-pro-latest", "openrouter/anthropic/claude-sonnet-5.5"],
  thinking: "medium",
  autonomy: "assist",
  budget: { maxPerAction: 5000, maxPerDay: 10000 },
  alwaysAsk: [],
  routines: [
    { name: "ops", every: "1h", prompt: "Follow the daily-ops skill. Keep it short if nothing needs doing." },
    { name: "growth", every: "1d", prompt: "Follow the growth-loop skill." },
    { name: "review", every: "7d", prompt: "Follow the weekly-review skill." },
  ],
  skillDirs: [],
  mcpServers: {},
  brief: "BUSINESS.md",
};

export interface Loaded {
  root: string;
  config: ShopaConfig;
  brief: string;
  env: NodeJS.ProcessEnv;
  /** "production" (default) or e.g. "staging": picks `.env.<name>` and `[env.<name>]` in wrangler.toml. */
  envName?: string;
}

export function loadConfig(root = process.cwd(), envName = process.env.SHOPA_ENV): Loaded {
  // First file to set a variable wins: the environment's own file, then local overrides, then .env.
  const named = envName && envName !== "production" ? [`.env.${envName}`] : [];
  for (const f of [...named, ".env.local", ".env"]) {
    const p = resolve(root, f);
    if (existsSync(p)) process.loadEnvFile(p);
  }
  const path = resolve(root, "shopa.json");
  const file = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const config: ShopaConfig = { ...DEFAULT_CONFIG, ...file, budget: { ...DEFAULT_CONFIG.budget, ...(file.budget ?? {}) } };
  if (process.env.SHOPA_STORE_URL) config.storeUrl = process.env.SHOPA_STORE_URL;
  if (process.env.SHOPA_AUTONOMY) config.autonomy = process.env.SHOPA_AUTONOMY as Autonomy;
  const briefPath = resolve(root, config.brief);
  const brief = existsSync(briefPath) ? readFileSync(briefPath, "utf8") : "";
  return { root, config, brief, env: process.env, envName: envName || "production" };
}

export function everyToMs(every: string): number {
  const m = /^(\d+)\s*(m|h|d)$/.exec(every.trim());
  if (!m) throw new Error(`bad interval "${every}" (use 30m, 1h, 1d)`);
  return Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "m" | "h" | "d"];
}
