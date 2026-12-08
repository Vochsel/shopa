import type { Loaded } from "../harness/config.ts";
import type { Models } from "../harness/models.ts";
import type { StoreClient } from "../harness/store-client.ts";

export interface ToolContext {
  store: StoreClient;
  env: NodeJS.ProcessEnv;
  loaded: Loaded;
  models: Models;
  fetch: typeof fetch;
  /** DNS lookup for safeFetch (Node). Omitted in tests. */
  resolve?: (host: string) => Promise<string[]>;
}

export function need(env: NodeJS.ProcessEnv, ...names: string[]): string[] {
  const missing = names.filter((n) => !env[n]);
  if (missing.length) throw new Error(`Not configured: set ${missing.join(", ")} in .env`);
  return names.map((n) => env[n]!);
}
