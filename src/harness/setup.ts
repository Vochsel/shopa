// `shopa setup [--env staging]`: provision or update the Cloudflare store. Idempotent; run it again any time.
//   D1 database + migrations, R2 bucket, Worker deploy, secrets, Stripe webhook endpoint
//   (created, or re-pointed when the store URL changes), Printful webhooks, and SHOPA_* written back.
//
// Environments: production uses the top-level wrangler.toml config and `.env`; any other
// environment (e.g. staging) uses `[env.<name>]` in wrangler.toml, its own D1/R2/Worker
// (`shopa-<name>`, `shopa-media-<name>`), and `.env.<name>`, which is read before `.env`.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Printful } from "../lib/printful.ts";
import { Stripe } from "../lib/stripe.ts";
import type { Loaded } from "./config.ts";

export const STRIPE_EVENTS = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
  "charge.refunded",
  "charge.dispute.created",
];
export const PRINTFUL_EVENTS = ["package_shipped", "order_failed", "order_canceled", "order_put_hold", "order_remove_hold", "order_updated"];

const random = () => [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");

export function envFile(envName?: string) {
  return envName && envName !== "production" ? `.env.${envName}` : ".env";
}

export function resourceNames(envName?: string) {
  const sfx = envName && envName !== "production" ? `-${envName}` : "";
  return { worker: `shopa${sfx}`, db: `shopa${sfx}`, bucket: `shopa-media${sfx}` };
}

function setEnv(root: string, file: string, key: string, value: string) {
  const p = join(root, file);
  const text = existsSync(p) ? readFileSync(p, "utf8") : "";
  const re = new RegExp(`^${key}=.*$`, "m");
  writeFileSync(p, re.test(text) ? text.replace(re, `${key}=${value}`) : `${text}${text && !text.endsWith("\n") ? "\n" : ""}${key}=${value}\n`, { mode: 0o600 });
  process.env[key] = value;
}

/**
 * Make sure exactly one Stripe endpoint for this shop environment points at `url`.
 * - same URL and we have its secret: leave it (events are kept up to date)
 * - different URL (e.g. the domain moved) and we have its secret: re-point it; the secret stays
 * - we don't have its secret: replace it, so the new secret can be stored
 * Returns the signing secret when a new endpoint was created.
 */
export async function ensureStripeWebhook(stripe: Stripe, url: string, envName: string, haveSecret: boolean): Promise<{ id: string; action: "kept" | "updated" | "created"; secret?: string }> {
  const list: any = await stripe.request("GET", "/webhook_endpoints", { limit: 100 });
  const mine = (list.data ?? []).filter((e: any) => e.metadata?.shopa_env === envName || (!e.metadata?.shopa_env && envName === "production" && e.description === "shopa store"));
  const [keep, ...extra] = mine;
  for (const e of extra) await stripe.request("DELETE", `/webhook_endpoints/${e.id}`);
  if (keep && haveSecret) {
    const events = new Set(keep.enabled_events ?? []);
    if (keep.url === url && STRIPE_EVENTS.every((e) => events.has(e))) return { id: keep.id, action: "kept" };
    await stripe.request("POST", `/webhook_endpoints/${keep.id}`, { url, enabled_events: STRIPE_EVENTS, metadata: { shopa_env: envName } });
    return { id: keep.id, action: "updated" };
  }
  if (keep) await stripe.request("DELETE", `/webhook_endpoints/${keep.id}`);
  const ep: any = await stripe.request("POST", "/webhook_endpoints", { url, enabled_events: STRIPE_EVENTS, description: `shopa store (${envName})`, metadata: { shopa_env: envName } });
  return { id: ep.id, action: "created", secret: ep.secret };
}

export async function setup(loaded: Loaded, args: string[]) {
  const { root, config } = loaded;
  const envName = loaded.envName ?? "production";
  const isProd = envName === "production";
  const file = envFile(envName);
  const names = resourceNames(envName);
  const envArgs = isProd ? [] : ["--env", envName];
  const env = process.env;
  const step = (s: string) => console.log(`\n▸ ${s}`);
  const wr = (a: string[], input?: string) =>
    execFileSync("npx", ["wrangler", ...a], { cwd: root, encoding: "utf8", input, stdio: input ? ["pipe", "pipe", "inherit"] : ["inherit", "pipe", "inherit"] });

  console.log(`Environment: ${envName} (worker ${names.worker}, settings in ${file})`);
  const toml = readFileSync(join(root, "wrangler.toml"), "utf8");
  if (!isProd && !toml.includes(`[env.${envName}]`)) throw new Error(`wrangler.toml has no [env.${envName}] section. Copy [env.staging] and rename it.`);

  // Guard rails: staging never takes real money or prints on the production Printful store.
  const live = /^(sk|rk)_live_/.test(env.STRIPE_SECRET_KEY ?? "");
  if (!isProd && live) throw new Error(`${envName} must use a Stripe test key (sk_test_…), not a live one.`);
  if (isProd && env.STRIPE_SECRET_KEY && !live) console.log("note: production is using a Stripe TEST key. Swap to sk_live_… and re-run setup to take real payments.");
  if (!isProd && env.PRINTFUL_STORE_ID && existsSync(join(root, ".env"))) {
    const prodStore = /^PRINTFUL_STORE_ID=(.*)$/m.exec(readFileSync(join(root, ".env"), "utf8"))?.[1]?.trim();
    if (prodStore && prodStore === env.PRINTFUL_STORE_ID) {
      console.log(`⚠ ${envName} uses the same Printful store as production (${prodStore}). Make a separate "Manual order / API" store for ${envName}, or test orders can be printed for real.`);
    }
  }

  step("Cloudflare account");
  console.log(wr(["whoami"]).split("\n").filter((l) => /logged in|account/i.test(l)).join("\n") || "(run `npx wrangler login` if this fails)");

  step("D1 database");
  const dbs = JSON.parse(wr(["d1", "list", "--json"]));
  let db = dbs.find((d: any) => d.name === names.db);
  if (!db) {
    wr(["d1", "create", names.db]);
    db = JSON.parse(wr(["d1", "list", "--json"])).find((d: any) => d.name === names.db);
  }
  const idLine = new RegExp(`(database_name = "${names.db}"\\s*\\ndatabase_id = )"[^"]*"`);
  if (!idLine.test(toml)) throw new Error(`wrangler.toml: expected database_name = "${names.db}" followed by database_id`);
  writeFileSync(join(root, "wrangler.toml"), toml.replace(idLine, `$1"${db.uuid}"`));
  console.log(`${names.db} (${db.uuid})`);
  wr(["d1", "migrations", "apply", names.db, "--remote", ...envArgs], "y\n");

  step("R2 bucket");
  try {
    wr(["r2", "bucket", "create", names.bucket]);
  } catch {
    console.log(`${names.bucket} already exists`);
  }

  step("Secrets");
  for (const k of ["SHOPA_ADMIN_TOKEN", "SHOPA_AGENT_TOKEN", "PRINTFUL_WEBHOOK_SECRET", "MEDIA_SIGNING_KEY"]) if (!env[k]) setEnv(root, file, k, random());
  const secrets: Record<string, string> = { ADMIN_TOKEN: env.SHOPA_ADMIN_TOKEN!, AGENT_TOKEN: env.SHOPA_AGENT_TOKEN!, PRINTFUL_WEBHOOK_SECRET: env.PRINTFUL_WEBHOOK_SECRET!, MEDIA_SIGNING_KEY: env.MEDIA_SIGNING_KEY! };
  for (const k of ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "PRINTFUL_TOKEN", "PRINTFUL_STORE_ID", "RESEND_API_KEY"]) if (env[k]) secrets[k] = env[k]!;

  step("Deploy Worker");
  const deployOut = wr(["deploy", ...envArgs]);
  const workersUrl = /https:\/\/[\w.-]+\.workers\.dev/.exec(deployOut)?.[0];
  const publicUrl = (env.PUBLIC_URL ?? workersUrl ?? config.storeUrl).replace(/\/$/, "");
  console.log(`live at ${publicUrl}`);
  const tmp = join(tmpdir(), `shopa-secrets-${Date.now()}.json`);
  writeFileSync(tmp, JSON.stringify(secrets), { mode: 0o600 });
  try {
    wr(["secret", "bulk", tmp, ...envArgs]);
  } finally {
    unlinkSync(tmp);
  }
  setEnv(root, file, "SHOPA_STORE_URL", publicUrl);

  if (env.STRIPE_SECRET_KEY && !args.includes("--skip-stripe")) {
    step("Stripe webhook");
    const r = await ensureStripeWebhook(new Stripe(env.STRIPE_SECRET_KEY), `${publicUrl}/webhooks/stripe`, envName, !!env.STRIPE_WEBHOOK_SECRET);
    if (r.secret) {
      setEnv(root, file, "STRIPE_WEBHOOK_SECRET", r.secret);
      wr(["secret", "put", "STRIPE_WEBHOOK_SECRET", ...envArgs], `${r.secret}\n`);
    }
    console.log(`${r.action} ${r.id} → ${publicUrl}/webhooks/stripe`);
  }

  if (env.PRINTFUL_TOKEN && env.PRINTFUL_STORE_ID && !args.includes("--skip-printful")) {
    step("Printful webhooks");
    // Printful has one webhook URL per store; setting it re-points it.
    await new Printful(env.PRINTFUL_TOKEN, env.PRINTFUL_STORE_ID).setWebhooks(`${publicUrl}/webhooks/printful/${env.PRINTFUL_WEBHOOK_SECRET}`, PRINTFUL_EVENTS);
    console.log(`ok → ${publicUrl}/webhooks/printful/…`);
  }

  step("Done");
  console.log(`Store:  ${publicUrl}\nAdmin:  ${publicUrl}/admin  (owner token is SHOPA_ADMIN_TOKEN in ${file}; the agent uses SHOPA_AGENT_TOKEN)\nNext:   shopa${isProd ? "" : ` --env ${envName}`} status`);
  appendFileSync(join(root, ".shopa-setup.log"), `${new Date().toISOString()} setup ok ${envName} ${publicUrl}\n`);
}
