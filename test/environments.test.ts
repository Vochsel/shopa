// Staging vs production: separate settings files, Stripe endpoints that follow the domain,
// and test-mode payments that never count as real ones.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { loadConfig } from "../src/harness/config.ts";
import { ensureStripeWebhook, envFile, resourceNames, STRIPE_EVENTS } from "../src/harness/setup.ts";
import { signStripePayload, Stripe } from "../src/lib/stripe.ts";
import type { Env } from "../src/store/env.ts";
import { admin, fakeInternet, makeEnv, seedTee, STORE } from "./helpers.ts";

let env: Env;
let net: ReturnType<typeof fakeInternet>;
let endpoints: Map<string, any>;
beforeEach(() => {
  env = makeEnv();
  endpoints = new Map();
  let n = 0;
  net = fakeInternet(env, (url, init) => {
    if (url.host !== "api.stripe.com" || !url.pathname.startsWith("/v1/webhook_endpoints")) return undefined;
    const id = url.pathname.split("/")[3];
    const method = init?.method ?? "GET";
    const form = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")));
    const events = Object.entries(form).filter(([k]) => k.startsWith("enabled_events")).map(([, v]) => v);
    if (method === "GET") return Response.json({ data: [...endpoints.values()] });
    if (method === "DELETE") return endpoints.delete(id), Response.json({ id, deleted: true });
    if (id) {
      const e = endpoints.get(id);
      Object.assign(e, { url: form.url ?? e.url, enabled_events: events.length ? events : e.enabled_events });
      return Response.json(e);
    }
    const e = { id: `we_${++n}`, url: form.url, enabled_events: events, description: form.description, metadata: { shopa_env: form["metadata[shopa_env]"] }, secret: `whsec_${n}` };
    endpoints.set(e.id, e);
    return Response.json(e);
  });
});
afterEach(() => net.restore());

test("Stripe endpoint: created once, kept, re-pointed when the domain moves, replaced if we lost its secret", async () => {
  const stripe = new Stripe("sk_test_x");
  const a = await ensureStripeWebhook(stripe, "https://shopa.workers.dev/webhooks/stripe", "production", false);
  assert.equal(a.action, "created");
  assert.equal(a.secret, "whsec_1");
  assert.deepEqual(endpoints.get(a.id).enabled_events, STRIPE_EVENTS);

  assert.equal((await ensureStripeWebhook(stripe, "https://shopa.workers.dev/webhooks/stripe", "production", true)).action, "kept");

  const moved = await ensureStripeWebhook(stripe, "https://unprompted.clothing/webhooks/stripe", "production", true);
  assert.equal(moved.action, "updated");
  assert.equal(moved.secret, undefined, "secret is unchanged on update");
  assert.equal(endpoints.get(a.id).url, "https://unprompted.clothing/webhooks/stripe");

  const staging = await ensureStripeWebhook(stripe, "https://shopa-staging.workers.dev/webhooks/stripe", "staging", false);
  assert.equal(staging.action, "created");
  assert.equal(endpoints.size, 2, "staging has its own endpoint; production's is untouched");

  const lost = await ensureStripeWebhook(stripe, "https://unprompted.clothing/webhooks/stripe", "production", false);
  assert.equal(lost.action, "created");
  assert.ok(lost.secret);
  assert.equal(endpoints.size, 2, "the old production endpoint was replaced, not duplicated");
});

test("environment names and settings files", () => {
  assert.deepEqual(resourceNames(), { worker: "shopa", db: "shopa", bucket: "shopa-media" });
  assert.deepEqual(resourceNames("staging"), { worker: "shopa-staging", db: "shopa-staging", bucket: "shopa-media-staging" });
  assert.equal(envFile("production"), ".env");
  assert.equal(envFile("staging"), ".env.staging");

  const root = mkdtempSync(join(tmpdir(), "shopa-env-"));
  writeFileSync(join(root, ".env"), "SHOPA_TEST_A=prod\nSHOPA_TEST_B=prod\n");
  writeFileSync(join(root, ".env.staging"), "SHOPA_TEST_A=staging\n");
  const loaded = loadConfig(root, "staging");
  assert.equal(loaded.envName, "staging");
  assert.equal(process.env.SHOPA_TEST_A, "staging", ".env.staging wins");
  assert.equal(process.env.SHOPA_TEST_B, "prod", "falls back to .env");
  delete process.env.SHOPA_TEST_A;
  delete process.env.SHOPA_TEST_B;
});

async function pay(livemode: boolean | undefined) {
  const p = await seedTee();
  const c: any = await (await fetch(`${STORE}/api/checkout`, { method: "POST", body: JSON.stringify({ items: [{ variant_id: p.variants[0].id, quantity: 1 }], country: "AU" }) })).json();
  const o = await admin("GET", `/orders/${c.order_id}`);
  const session = { id: o.stripe_session_id, payment_status: "paid", livemode, metadata: { order_id: o.id }, amount_total: 5900, payment_intent: "pi_1", customer_details: { email: "tester@example.com" }, consent: { promotions: "opt_in" }, collected_information: { shipping_details: { name: "T", address: { line1: "1 St", city: "Sydney", country: "AU", postal_code: "2000" } } } };
  const payload = JSON.stringify({ id: `evt_${Math.random()}`, livemode, type: "checkout.session.completed", data: { object: session } });
  const res = await fetch(`${STORE}/webhooks/stripe`, { method: "POST", headers: { "stripe-signature": await signStripePayload(payload, "whsec_test") }, body: payload });
  return { order: await admin("GET", `/orders/${o.id}`), body: (await res.json()) as any };
}

test("a live event on a test-mode store is ignored", async () => {
  env.STRIPE_SECRET_KEY = "sk_test_x";
  const { order, body } = await pay(true);
  assert.equal(body.ignored, "mode mismatch");
  assert.equal(order.status, "pending");
});

test("test-mode payments are fulfilled (to check the flow) but not counted as revenue or customers", async () => {
  env.STRIPE_SECRET_KEY = "sk_test_x";
  const { order } = await pay(false);
  assert.equal(order.status, "fulfilling");
  assert.equal(order.livemode, 0);
  assert.equal((await admin("GET", "/summary")).sales_30d.orders, 0);
  assert.equal((await admin("GET", "/customers")).length, 0);
});

test("test mode never prints: Printful drafts only, confirm refused, storefront says so", async () => {
  env.STRIPE_SECRET_KEY = "sk_test_x";
  env.POD_AUTO_CONFIRM = "true";
  const { order } = await pay(false);
  const create = net.calls.find((c) => c.url.startsWith("https://api.printful.com/orders?"));
  assert.ok(create?.url.endsWith("confirm=false"), "auto-confirm is ignored for test payments");
  assert.equal(order.pod_status, "draft");
  const r = await fetch(`${STORE}/api/admin/orders/${order.id}/confirm-pod`, { method: "POST", headers: { Authorization: "Bearer test-admin-token" } });
  assert.equal(r.status, 400);
  assert.match(((await r.json()) as any).error, /test-mode payment/);
  assert.match(await (await fetch(`${STORE}/`)).text(), /Test mode: nothing is charged or printed/);

  env.STRIPE_SECRET_KEY = "sk_live_x";
  assert.doesNotMatch(await (await fetch(`${STORE}/`)).text(), /Test mode/);
});
