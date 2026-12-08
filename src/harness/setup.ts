// `shopa setup`: provision or update the Cloudflare store. Idempotent; run it again any time.
//   D1 database + migrations, R2 bucket, Worker deploy, secrets from .env,
//   Stripe webhook endpoint, Printful webhooks, and SHOPA_* written back to .env.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Printful } from "../lib/printful.ts";
import { Stripe } from "../lib/stripe.ts";
import type { Loaded } from "./config.ts";

const wr = (root: string, args: string[], input?: string) =>
  execFileSync("npx", ["wrangler", ...args], { cwd: root, encoding: "utf8", input, stdio: input ? ["pipe", "pipe", "inherit"] : ["inherit", "pipe", "inherit"] });

function setEnv(root: string, key: string, value: string) {
  const p = join(root, ".env");
  const text = existsSync(p) ? readFileSync(p, "utf8") : "";
  const re = new RegExp(`^${key}=.*$`, "m");
  writeFileSync(p, re.test(text) ? text.replace(re, `${key}=${value}`) : `${text}${text && !text.endsWith("\n") ? "\n" : ""}${key}=${value}\n`);
  process.env[key] = value;
}

const random = () => [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function setup(loaded: Loaded, args: string[]) {
  const { root, config } = loaded;
  const env = process.env;
  const step = (s: string) => console.log(`\n▸ ${s}`);

  step("Cloudflare account");
  console.log(wr(root, ["whoami"]).split("\n").filter((l) => /logged in|account/i.test(l)).join("\n") || "(run `npx wrangler login` if this fails)");

  step("D1 database");
  const toml = readFileSync(join(root, "wrangler.toml"), "utf8");
  const dbs = JSON.parse(wr(root, ["d1", "list", "--json"]));
  let db = dbs.find((d: any) => d.name === "shopa");
  if (!db) {
    wr(root, ["d1", "create", "shopa"]);
    db = JSON.parse(wr(root, ["d1", "list", "--json"])).find((d: any) => d.name === "shopa");
  }
  writeFileSync(join(root, "wrangler.toml"), toml.replace(/database_id = "[^"]*"/, `database_id = "${db.uuid}"`));
  console.log(`shopa (${db.uuid})`);
  wr(root, ["d1", "migrations", "apply", "shopa", "--remote"], "y\n");

  step("R2 bucket");
  try {
    wr(root, ["r2", "bucket", "create", "shopa-media"]);
  } catch {
    console.log("shopa-media already exists");
  }

  step("Secrets");
  if (!env.SHOPA_ADMIN_TOKEN) setEnv(root, "SHOPA_ADMIN_TOKEN", random());
  if (!env.PRINTFUL_WEBHOOK_SECRET) setEnv(root, "PRINTFUL_WEBHOOK_SECRET", random());
  if (!env.MEDIA_SIGNING_KEY) setEnv(root, "MEDIA_SIGNING_KEY", random());
  if (!env.SHOPA_AGENT_TOKEN) setEnv(root, "SHOPA_AGENT_TOKEN", random());
  const secrets: Record<string, string> = { ADMIN_TOKEN: env.SHOPA_ADMIN_TOKEN!, AGENT_TOKEN: env.SHOPA_AGENT_TOKEN!, PRINTFUL_WEBHOOK_SECRET: env.PRINTFUL_WEBHOOK_SECRET!, MEDIA_SIGNING_KEY: env.MEDIA_SIGNING_KEY! };
  for (const k of ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "PRINTFUL_TOKEN", "PRINTFUL_STORE_ID", "RESEND_API_KEY"]) if (env[k]) secrets[k] = env[k]!;

  step("Deploy Worker");
  const deployOut = wr(root, ["deploy"]);
  const workersUrl = /https:\/\/[\w.-]+\.workers\.dev/.exec(deployOut)?.[0];
  const publicUrl = env.PUBLIC_URL ?? workersUrl ?? config.storeUrl;
  console.log(`live at ${publicUrl}`);
  const file = join(tmpdir(), `shopa-secrets-${Date.now()}.json`);
  writeFileSync(file, JSON.stringify(secrets), { mode: 0o600 });
  try {
    wr(root, ["secret", "bulk", file]);
  } finally {
    unlinkSync(file);
  }
  setEnv(root, "SHOPA_STORE_URL", publicUrl);

  if (env.STRIPE_SECRET_KEY && !env.STRIPE_WEBHOOK_SECRET && !args.includes("--skip-stripe")) {
    step("Stripe webhook");
    const s = new Stripe(env.STRIPE_SECRET_KEY);
    const ep = await s.request("POST", "/webhook_endpoints", {
      url: `${publicUrl}/webhooks/stripe`,
      enabled_events: ["checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.async_payment_failed", "checkout.session.expired", "charge.refunded", "charge.dispute.created"],
      description: "shopa store",
    });
    setEnv(root, "STRIPE_WEBHOOK_SECRET", ep.secret);
    wr(root, ["secret", "put", "STRIPE_WEBHOOK_SECRET"], `${ep.secret}\n`);
    console.log(`endpoint ${ep.id}`);
  }

  if (env.PRINTFUL_TOKEN && env.PRINTFUL_STORE_ID && !args.includes("--skip-printful")) {
    step("Printful webhooks");
    await new Printful(env.PRINTFUL_TOKEN, env.PRINTFUL_STORE_ID).setWebhooks(`${publicUrl}/webhooks/printful/${env.PRINTFUL_WEBHOOK_SECRET}`, [
      "package_shipped",
      "order_failed",
      "order_canceled",
      "order_put_hold",
      "order_remove_hold",
      "order_updated",
    ]);
    console.log("ok");
  }

  step("Done");
  console.log(`Store:  ${publicUrl}\nAdmin:  ${publicUrl}/admin  (owner token is SHOPA_ADMIN_TOKEN in .env; the agent uses SHOPA_AGENT_TOKEN)\nNext:   shopa status`);
  appendFileSync(join(root, ".shopa-setup.log"), `${new Date().toISOString()} setup ok ${publicUrl}\n`);
}
