// LLM access through pi-ai: one interface over Anthropic, OpenAI, Google and ~30 others,
// with subscription logins (Claude Pro/Max, ChatGPT Plus/Pro) and automatic token refresh.
import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Credential, CredentialInfo, CredentialStore, Model } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";

/** auth.json-compatible file store (same shape pi uses), one credential per provider. */
export class FileCredentialStore implements CredentialStore {
  private chain = Promise.resolve();
  path: string;
  constructor(path = join(process.env.SHOPA_HOME ?? join(homedir(), ".shopa"), "auth.json")) {
    this.path = path;
  }
  private load(): Record<string, Credential> {
    return existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : {};
  }
  private save(all: Record<string, Credential>) {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
    renameSync(tmp, this.path);
  }
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
  async read(id: string) {
    return this.load()[id];
  }
  async list(): Promise<CredentialInfo[]> {
    return Object.entries(this.load()).map(([providerId, c]) => ({ providerId, type: c.type }));
  }
  modify(id: string, fn: (c: Credential | undefined) => Promise<Credential | undefined>) {
    return this.serial(async () => {
      const all = this.load();
      const next = await fn(all[id]);
      if (next) {
        all[id] = next;
        this.save(all);
      }
      return all[id];
    });
  }
  delete(id: string) {
    return this.serial(async () => {
      const all = this.load();
      delete all[id];
      this.save(all);
    });
  }
}

export type Models = ReturnType<typeof builtinModels>;

export function createShopaModels(store: CredentialStore = new FileCredentialStore()): Models {
  return builtinModels({
    credentials: store,
    identity: { attribution: { name: "shopa", url: "https://github.com/Vochsel/shopa" } },
  } as any);
}

export function splitSpec(spec: string): [string, string] {
  const i = spec.indexOf("/");
  if (i < 0) throw new Error(`model "${spec}" should look like provider/model-id`);
  return [spec.slice(0, i), spec.slice(i + 1)];
}

/** First model in the preference list whose provider has working auth. */
export async function pickModel(models: Models, prefs: string[]): Promise<Model<any>> {
  const tried: string[] = [];
  for (const spec of prefs) {
    const [provider, id] = splitSpec(spec);
    const model = models.getModel(provider, id);
    if (!model) {
      tried.push(`${spec} (unknown model)`);
      continue;
    }
    try {
      if (await models.getAuth(provider)) return model;
      tried.push(`${spec} (not logged in)`);
    } catch (e: any) {
      tried.push(`${spec} (${e.message})`);
    }
  }
  throw new Error(`No usable model. Run \`shopa login\` or set an API key.\nTried: ${tried.join(", ")}`);
}
