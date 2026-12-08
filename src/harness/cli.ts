#!/usr/bin/env node
// shopa: the command line for the harness.
import { nodeResolve } from "./net.ts";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { Printful } from "../lib/printful.ts";
import { shopTools } from "../tools/index.ts";
import { runAgent, type RunOptions } from "./agent.ts";
import { autopilot, tick } from "./autopilot.ts";
import { loadConfig } from "./config.ts";
import { importShopify, mapPrintful, shopifyAdmin } from "./importer.ts";
import { connectMcp } from "./mcp.ts";
import { createShopaModels, FileCredentialStore, pickModel } from "./models.ts";
import { runApproved } from "./policy.ts";
import { setup } from "./setup.ts";
import { StoreClient } from "./store-client.ts";

const HELP = `shopa: an AI that runs your online shop

  shopa login [provider]        sign in with a subscription or API key (anthropic, openai-codex, openai, google, openrouter...)
  shopa status                  model, logins, store health and what's waiting for you
  shopa run "<task>"            do one thing now, e.g. shopa run "write a size guide page"
  shopa chat                    talk to the operator
  shopa tick [routine]          run whatever routines are due (for cron / GitHub Actions)
  shopa autopilot               keep running: routines on schedule + approved actions
  shopa approvals               list what's waiting for you (approve at <store>/admin)
  shopa import shopify <domain> copy products, images, collections (+ pages, blog, policies, customers with Shopify Admin access)
  shopa import printful         copy Printful mapping + print files from the Shopify-linked Printful store
  shopa setup [--env staging]   create/update the Cloudflare store (D1, R2, Worker, secrets, Stripe + Printful webhooks)
                                any command takes --env <name> to use .env.<name> and [env.<name>]

Flags: --model provider/id   --autonomy observe|assist|auto   --quiet`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}

async function main() {
  const args = process.argv.slice(2);
  const model = flag(args, "model");
  const autonomy = flag(args, "autonomy");
  const envName = flag(args, "env");
  if (envName) process.env.SHOPA_ENV = envName;
  const quiet = args.includes("--quiet") ? (args.splice(args.indexOf("--quiet"), 1), true) : false;
  const [cmd, ...rest] = args;
  if (!cmd || cmd === "help" || cmd === "--help") return console.log(HELP);

  const loaded = loadConfig();
  if (autonomy) loaded.config.autonomy = autonomy as any;
  const creds = new FileCredentialStore();
  const models = createShopaModels(creds);
  const out = quiet ? () => {} : (s: string) => stdout.write(s);

  if (cmd === "login") {
    const rl = createInterface({ input: stdin, output: stdout });
    const oauth = models.getProviders().filter((p: any) => p.auth?.oauth);
    let provider = rest[0];
    if (!provider) {
      console.log("Subscriptions (OAuth):", oauth.map((p: any) => p.id).join(", "));
      console.log("Or any API-key provider, e.g. anthropic, openai, google, openrouter, cloudflare-workers-ai");
      provider = (await rl.question("provider: ")).trim();
    }
    const p: any = models.getProvider(provider);
    if (!p) throw new Error(`unknown provider ${provider}`);
    const type = p.auth?.oauth && (rest[1] ?? (await rl.question("use subscription login? [Y/n] "))).toLowerCase() !== "n" ? "oauth" : "api_key";
    await models.login(provider, type as any, {
      prompt: async (q: any) => {
        if (q.type === "select") {
          q.options.forEach((o: any, i: number) => console.log(`  ${i + 1}. ${o.label}${o.description ? ` (${o.description})` : ""}`));
          const a = (await rl.question(`${q.message} `)).trim();
          return q.options[Number(a) - 1]?.id ?? a;
        }
        return (await rl.question(`${q.message}${q.placeholder ? ` (${q.placeholder})` : ""} `)).trim();
      },
      notify: (e: any) => {
        if (e.type === "auth_url") console.log(`\nOpen this URL to sign in:\n${e.url}\n${e.instructions ?? ""}`);
        else if (e.type === "device_code") console.log(`\nGo to ${e.verificationUri} and enter ${e.userCode}`);
        else console.log(e.message ?? "");
      },
    });
    rl.close();
    console.log(`✓ logged in to ${provider} (saved in ${creds.path})`);
    return;
  }

  if (cmd === "setup") return setup(loaded, rest);

  // The agent uses its own token: the store won't let it approve its own requests or move money
  // without the owner. SHOPA_ADMIN_TOKEN still works, but gives the agent the owner's powers.
  const token = process.env.SHOPA_AGENT_TOKEN || process.env.SHOPA_ADMIN_TOKEN;
  if (!token) throw new Error("Set SHOPA_AGENT_TOKEN (and SHOPA_STORE_URL) in .env. `shopa setup` does this for you.");
  if (!process.env.SHOPA_AGENT_TOKEN) out("⚠ No SHOPA_AGENT_TOKEN: the agent is using the owner token, so approvals aren't enforced by the store. Run `shopa setup`.\n");
  const store = new StoreClient(loaded.config.storeUrl, token);
  const ctx = { store, env: process.env, loaded, models, fetch, resolve: nodeResolve };
  const mcp = await connectMcp(loaded.config.mcpServers, (s) => out(`${s}\n`));
  const o: RunOptions = { loaded, models, store, tools: [...shopTools(ctx), ...mcp.tools], model, onOutput: out };

  try {
    switch (cmd) {
      case "status": {
        const m = await pickModel(models, model ? [model] : loaded.config.models).then((x) => `${x.provider}/${x.id}`, (e) => `none (${e.message.split("\n")[0]})`);
        console.log(`model: ${m}\nlogins: ${(await creds.list()).map((c) => `${c.providerId} (${c.type})`).join(", ") || "none (env API keys only)"}\nautonomy: ${loaded.config.autonomy}\nstore: ${store.baseUrl}`);
        const summary: any = await store.get("/summary");
        console.log(JSON.stringify(summary, null, 2));
        for (const p of summary.health ?? []) console.log(`${p.severity === "urgent" ? "✗" : "⚠"} ${p.message}`);
        break;
      }
      case "run": {
        const task = rest.join(" ").trim();
        if (!task) throw new Error('usage: shopa run "<task>"');
        const r = await runAgent(task, { ...o, label: "run" });
        if (quiet) console.log(r.text);
        console.log(`\n--- ${r.turns} turns · ${r.toolCalls.length} tools · $${r.usage.cost.toFixed(3)} · ${r.model}`);
        break;
      }
      case "chat": {
        const rl = createInterface({ input: stdin, output: stdout });
        let history: any[] | undefined;
        console.log(`Talking to ${loaded.config.shop}'s operator. Ctrl+D to leave.`);
        for (;;) {
          const line = await rl.question("\n› ").catch(() => null);
          if (line == null) break;
          if (!line.trim()) continue;
          const r = await runAgent(line, { ...o, history, label: "chat", onOutput: out });
          history = r.messages;
          console.log();
        }
        rl.close();
        break;
      }
      case "tick":
        await tick(o, rest[0]);
        break;
      case "autopilot":
        await autopilot(o);
        break;
      case "approvals": {
        await runApproved(o.tools, store, console.log);
        const pending: any[] = await store.get("/approvals?status=pending");
        if (!pending.length) console.log("Nothing waiting.");
        for (const a of pending) console.log(`- ${a.id}  ${a.summary}${a.cost ? ` (est. ${a.cost})` : ""}`);
        if (pending.length) console.log(`\nApprove or reject at ${store.baseUrl}/admin`);
        break;
      }
      case "import": {
        if (rest[0] === "shopify") {
          const domain = rest[1];
          if (!domain) throw new Error("usage: shopa import shopify <domain>");
          const summary: any = await store.get("/summary");
          const shopifyAuth = await shopifyAdmin(process.env, domain);
          if (shopifyAuth) console.log(`Shopify Admin API: ${shopifyAuth.shop}${shopifyAuth.scopes ? ` (scopes: ${shopifyAuth.scopes.join(", ")})` : ""}`);
          const r = await importShopify(store, { domain, currency: summary.shop.currency, admin: shopifyAuth, log: console.log, status: rest.includes("--draft") ? "draft" : "active" });
          console.log(JSON.stringify(r, null, 2));
        } else if (rest[0] === "printful") {
          const pfToken = process.env.PRINTFUL_TOKEN;
          if (!pfToken) throw new Error("Set PRINTFUL_TOKEN (and PRINTFUL_SHOPIFY_STORE_ID) in .env");
          const r = await mapPrintful(store, new Printful(pfToken, process.env.PRINTFUL_SHOPIFY_STORE_ID ?? process.env.PRINTFUL_STORE_ID), { log: console.log });
          console.log(`mapped ${r.mapped} variants`);
          if (r.unmatched.length) console.log(`unmatched:\n  ${r.unmatched.join("\n  ")}`);
        } else throw new Error("usage: shopa import shopify <domain> | shopa import printful");
        break;
      }
      default:
        console.log(HELP);
    }
  } finally {
    await mcp.close();
  }
}

main().catch((e) => {
  console.error(`✗ ${e.message}`);
  process.exit(1);
});
