# Migrating unprompted.clothing off Shopify

What we know about the current store (from its public `products.json`, 7 Dec 2026): products are tagged `printful`, so every item is Printful print-on-demand; designs are numbered (`design-001`, `design-002`, `design-866`); prices look like AUD. Shopa keeps the same handles, so `/products/<handle>` and `/collections/<handle>` URLs carry over unchanged.

The plan keeps Shopify selling until the new store has taken a real order end to end. Nothing below touches the live Shopify store or the domain until step 6.

## 1. Accounts and keys (owner, ~30 min)

| Need | Where | Into `.env` |
|---|---|---|
| Cloudflare account | dash.cloudflare.com, then `npx wrangler login` | – |
| Stripe account (test mode first) | dashboard.stripe.com → Developers → API keys | `STRIPE_SECRET_KEY=sk_test_…` |
| Printful private token | Printful → Settings → API → token with orders, products, webhooks, file library | `PRINTFUL_TOKEN` |
| New Printful store for API orders | Printful → Stores → Add store → "Manual order platform / API" | `PRINTFUL_STORE_ID` (its id) |
| Old Shopify-linked Printful store id | Printful → Stores (id in the URL) | `PRINTFUL_SHOPIFY_STORE_ID` |
| Shopify Admin access (read-only) | Shopify admin → Settings → Apps → Develop apps → build an app in the Dev Dashboard with scopes `read_products, read_content, read_online_store_navigation, read_customers, read_legal_policies`, release it, then **install it on the store**. Copy the client id and secret. | `SHOPIFY_STORE` (xxx.myshopify.com), `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET` (or a legacy `SHOPIFY_ADMIN_TOKEN`) |
| Resend + verified sending domain | resend.com → Domains → add `unprompted.clothing` (DNS records) | `RESEND_API_KEY`, `EMAIL_FROM` |
| A model | `npx shopa login anthropic` (or openai-codex / API keys) | – |
| Product shots (optional) | Google AI Studio key | `GEMINI_API_KEY` |

Set `OWNER_EMAIL` and `EMAIL_FROM` in `wrangler.toml` `[vars]`. Leave `POD_AUTO_CONFIRM = "false"` for now: paid orders become Printful drafts you confirm.

## 2. Stand up staging, then production, on workers.dev URLs

Staging is a separate Worker, database and bucket (`shopa-staging`) for test-mode checkouts. Give it a Stripe **test** key and its **own** Printful "Manual order / API" store in `.env.staging` (it reads `.env` for anything it doesn't set). Setup refuses a live Stripe key on staging and warns if staging shares production's Printful store.

```bash
npm install
npx shopa setup --env staging   # shopa-staging: D1, R2, deploy, secrets, Stripe + Printful webhooks
npx shopa --env staging status
npx shopa setup                 # production (top-level wrangler.toml, .env)
npx shopa status
```

Test-mode payments are recorded with `livemode = 0`: they run through fulfilment (so you can check Printful drafts) but never count as revenue or customers, and a test event that reaches a live store (or the reverse) is ignored.

## 3. Copy the catalog

```bash
npx shopa import shopify unprompted.clothing   # products, variants, images, collections (+ pages, blog, redirects, opted-in customers)
npx shopa import printful                      # Printful variant ids + print files, copied into R2
```

Both are safe to re-run. `import printful` prints any variant it couldn't match; fix those with `shopa run "map the unmatched variants to Printful"` or by hand.

Then let the agent finish the job and check it:

```bash
npx shopa run "Follow the migrate-from-shopify skill for unprompted.clothing and give me the go-live checklist."
```

It recreates missing pages, matches theme colours and shipping rates to the old store, checks every product has images and a print mapping, and compares prices with the live site.

## 4. Test with Stripe test mode (on staging)

1. Open the staging workers.dev URL, buy something with card `4242 4242 4242 4242`.
2. Check `/admin`: the order is `fulfilling` with a Printful **draft**. Check the draft in Printful looks right (design, placement, size, address). Delete the draft.
3. Refund from the Stripe dashboard and check the order shows `refunded`.

## 5. Go live on payments

1. In `.env` (production), swap `STRIPE_SECRET_KEY` to `sk_live_…`, clear `STRIPE_WEBHOOK_SECRET`, run `npx shopa setup` again (creates the live-mode webhook; test and live endpoints are separate in Stripe).
2. Place one real order for yourself and let it go all the way to delivery. Confirm the Printful draft from `/admin` (or `shopa run "confirm the print order for #1001"`).
3. When happy, set `POD_AUTO_CONFIRM = "true"` in `wrangler.toml` and `npx wrangler deploy` so paid orders go straight to production.

## 6. Switch the domain (owner decision)

1. In Shopify: pause Printful's Shopify order sync (Printful → Stores → the Shopify store → settings) so no order can be fulfilled twice, and put the Shopify store in password mode once DNS has moved.
2. Move `unprompted.clothing` DNS to Cloudflare (or add it as a zone), then uncomment the `[[routes]]` custom domain in `wrangler.toml`, set `PUBLIC_URL = "https://unprompted.clothing"` (in `wrangler.toml` `[vars]` and in `.env`), and `npx shopa setup`. It re-points the existing Stripe endpoint and the Printful webhook to the new domain (same signing secret), and print files resolve against the new domain from the next order.
3. Resubmit `https://unprompted.clothing/sitemap.xml` in Google Search Console. Point Google Merchant Center / Meta catalog at `/feeds/products.xml`.
4. Keep Shopify for 2 weeks for order history and returns, export orders (Shopify admin → Orders → Export) for your records, then cancel.

## 7. Turn on the operator

```bash
npx shopa autopilot       # or enable .github/workflows/autopilot.yml (repo variable SHOPA_AUTOPILOT=on + secrets)
```

Start in `assist` mode (default). Approvals show up at `/admin`. Move to `auto` with tight budgets once you trust it.

## What doesn't come across

- Shopify order history (export it; it isn't needed for the new store to work).
- Customer accounts/passwords (Shopa has guest checkout only).
- Gift cards and Shopify discount codes (recreate codes in Stripe: `create_discount_code`).
- Shopify apps (reviews, etc.).
