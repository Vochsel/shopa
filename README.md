# Shopa

A minimal AI harness that runs a small online shop on its own: storefront, checkout, print-on-demand fulfilment, product shots, content, email and ads. Built to move a Shopify + Printful store (first up: unprompted.clothing) onto infrastructure you own.

```
                 ┌──────────────── Cloudflare Worker (src/store) ────────────────┐
 customers ───▶  │ storefront (SSR) · cart · /api/checkout ──▶ Stripe Checkout   │
                 │ /webhooks/stripe ──▶ paid order ──▶ Printful order ──▶ ships  │
                 │ /webhooks/printful ──▶ tracking + emails · cron retries       │
                 │ D1 (catalog, orders, journal, memory, approvals) · R2 (media) │
                 │ /admin (owner dashboard) · /api/admin (for the agent)         │
                 └───────────────────────────────▲───────────────────────────────┘
                                                 │ admin API
                 ┌──────────── harness (src/harness, Node) ──────────────────────┐
  owner ───────▶ │ pi-agent-core loop · pi-ai models (Claude / GPT / Gemini …)   │
  shopa chat     │ tools (src/tools) · skills (skills/*/SKILL.md) · MCP servers  │
  shopa autopilot│ policy gate: observe | assist | auto + spend caps + approvals │
                 └───────────────────────────────────────────────────────────────┘
```

**The money path has no AI in it.** Checkout, payment, fulfilment, tracking and customer emails are plain code that runs inside the Worker, so a sale never waits on a model and a model can never break one. The agent works around it: catalog, photos, copy, SEO, marketing, problem orders and reporting.

## What's in the box

| | |
|---|---|
| **Storefront** | Server-rendered, fast, no framework. Shopify-compatible URLs (`/products/x`, `/collections/x`, `/collections/x/products/y`, `/pages/x`, `/blogs/news/x`) so links and rankings survive a migration. Variant picker, cart, per-country shipping, JSON-LD, sitemap, Google/Meta product feed at `/feeds/products.xml`, `/products.json`, redirects table. Theme, hero, nav and announcement bar come from settings the agent can edit. |
| **Payments** | Stripe Checkout (cards, Apple/Google Pay, promo codes, optional Stripe Tax, marketing consent). Signed webhooks, idempotent order handling, refunds, dispute alerts. |
| **Fulfilment** | Printful: paid orders become Printful orders automatically (draft or auto-confirmed), retried by cron, tracked by webhook, shipping emails via Resend. Items with no print mapping go `on_hold` and alert you rather than fail silently. |
| **Agent** | One loop on [pi](https://pi.dev)'s `pi-agent-core` + `pi-ai`. Works with Claude Pro/Max and ChatGPT Plus/Pro subscriptions (`shopa login`) or API keys for Anthropic, OpenAI, Google Gemini, OpenRouter, Workers AI and ~30 more. |
| **Tools** | catalog, collections, pages/blog, settings, orders, refunds, read-only SQL analytics, memory, journal, Printful catalog/costs/mockups, Stripe balance/discount codes, image generation (product shots, artwork), email campaigns, Meta ads, web fetch/search, Shopify + Printful migration. Plus any MCP server you configure. |
| **Skills** | Markdown playbooks in `skills/`: daily-ops, launch-product, product-shots, pricing, seo-content, email-marketing, paid-ads, go-to-market, growth-loop, customer-care, store-design, weekly-review, migrate-from-shopify. Add your own in `skills/` or override a built-in by name. |
| **Guardrails** | Every tool has a risk (`read`, `write`, `publish`, `spend`). `assist` mode (default): writes go through; emails, discounts, MCP actions and any spend wait for you at `/admin`. `auto` mode: spend allowed within per-action and per-day caps. Approved actions run on the next tick exactly as asked, once. |

## Quick start (local)

```bash
npm install
npm test                                   # store + harness, all mocked, ~3s
cp .env.example .env                       # fill in what you have
npx wrangler d1 migrations apply shopa --local
echo "ADMIN_TOKEN=devtoken" > .dev.vars
npm run dev                                # store at http://localhost:8787
# in another terminal:
echo "SHOPA_ADMIN_TOKEN=devtoken" >> .env
npx shopa login anthropic                  # or openai-codex, openai, google, openrouter…
npx shopa status
npx shopa chat
```

## Going live

`npx shopa setup` does the Cloudflare side end to end and is safe to re-run: creates the D1 database and R2 bucket, applies migrations, deploys the Worker, uploads secrets from `.env`, registers (or re-points) the Stripe webhook and the Printful webhooks, and writes `SHOPA_STORE_URL`, `SHOPA_ADMIN_TOKEN` (owner) and `SHOPA_AGENT_TOKEN` (agent) back into `.env`. `npx shopa setup --env staging` does the same for a separate test-mode staging store (`.env.staging`, `[env.staging]`); `.github/workflows/deploy.yml` deploys staging on every push and production on demand. Then run the agent somewhere that stays on:

- `npx shopa autopilot` on any always-on machine (routines on schedule + approved actions), or
- `npx shopa tick` from cron / the included GitHub Action (`.github/workflows/autopilot.yml`, use API keys there).

Routines live in `shopa.json` (`ops` hourly, `growth` daily, `review` weekly by default).

Migrating unprompted.clothing: see [docs/MIGRATE-UNPROMPTED.md](docs/MIGRATE-UNPROMPTED.md).

## Commands

```
shopa login [provider]        subscription or API-key login (stored in ~/.shopa/auth.json)
shopa status                  model, logins, store health, what's waiting
shopa run "<task>"            one task now
shopa chat                    talk to the operator
shopa tick [routine]          run due routines once (cron / CI)
shopa autopilot               run forever
shopa approvals               what's waiting for you
shopa import shopify <domain> products, images, collections (+ pages, blog, redirects, customers with SHOPIFY_ADMIN_TOKEN)
shopa import printful         copy Printful variant mapping + print files from the Shopify-linked Printful store
shopa setup [--env staging]   provision / update Cloudflare + webhooks
```

## Configuration

- `shopa.json`: shop name, store URL, model preference list, thinking level, image model, autonomy, budget caps, `alwaysAsk` tools, routines, extra skill dirs, MCP servers.
- `BUSINESS.md`: the owner's brief (brand, voice, audience, rules). Loaded into every run. The most important file to get right.
- `.env`: secrets (see `.env.example`).
- `wrangler.toml`: Worker vars (`SHOP_NAME`, `CURRENCY`, `PUBLIC_URL`, `POD_AUTO_CONFIRM`, `EMAIL_FROM`, `OWNER_EMAIL`).

## Extending

- **A tool**: write a `tool({ name, risk, description, parameters, execute })` in `src/tools/` and add it to `src/tools/index.ts`.
- **A skill**: `skills/<name>/SKILL.md` with `name` and `description` front matter. The agent sees the description and reads the body when it needs it.
- **An MCP server** (social posting, analytics, design tools…): add it under `mcpServers` in `shopa.json` with a `risk`.
- **Another print provider**: `src/lib/printful.ts` is the shape to copy; `fulfilOrder` in `src/store/commerce.ts` is the one place orders are sent.

## Why pi

We compared minimal harnesses before building. [pi](https://github.com/earendil-works/pi) (`pi-ai`, `pi-agent-core`, `pi-mcp`) won because it is small, model-agnostic, has subscription logins for Claude and ChatGPT built in, handles token refresh, supports image generation, ships a fake provider for tests, and leaves the agent loop to us. Alternatives we looked at: the Claude Agent SDK and OpenAI Agents SDK (strong, but tied to one vendor), Vercel AI SDK and Mastra (good TypeScript toolkits, heavier, no subscription auth), smolagents (Python, code-as-action), OpenCode/Codex/Gemini CLI (coding agents rather than embeddable libraries). Shopa keeps pi's philosophy: a small loop, few concepts, tools and skills as plain files.

A note on subscriptions: check each provider's terms for automated use of a consumer subscription. For unattended runs (CI, servers) API keys are the safe choice.

## Layout

```
src/lib/        runtime-agnostic API clients: stripe, printful, email (Resend), meta-ads, util
src/store/      Cloudflare Worker: index (routes), render (HTML), commerce (checkout/webhooks/fulfilment), admin, db
src/harness/    agent loop, models + login, policy gate, skills, autopilot, importer, setup, CLI
src/tools/      the agent's tools
skills/         built-in playbooks
migrations/     D1 schema
test/           node:test suites (D1 on node:sqlite, R2 in memory, faked Stripe/Printful/Resend/Shopify, pi's faux model)
```

Monitoring, alerts, backups and restore: [docs/OPERATIONS.md](docs/OPERATIONS.md).
