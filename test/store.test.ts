import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { signStripePayload } from "../src/lib/stripe.ts";
import type { Env } from "../src/store/env.ts";
import { cron } from "../src/store/commerce.ts";
import { admin, fakeInternet, makeEnv, seedTee, STORE } from "./helpers.ts";

let env: Env;
let net: ReturnType<typeof fakeInternet>;
beforeEach(() => {
  env = makeEnv();
  net = fakeInternet(env);
});
afterEach(() => net.restore());

async function checkout(items: any[], country = "AU") {
  const res = await fetch(`${STORE}/api/checkout`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ items, country }) });
  return { status: res.status, body: (await res.json()) as any };
}

async function stripeEvent(type: string, object: any) {
  const payload = JSON.stringify({ id: `evt_${Math.random()}`, type, data: { object } });
  return fetch(`${STORE}/webhooks/stripe`, { method: "POST", headers: { "stripe-signature": await signStripePayload(payload, "whsec_test") }, body: payload });
}

const paidSession = (orderId: string, sessionId: string) => ({
  id: sessionId,
  payment_status: "paid",
  metadata: { order_id: orderId },
  amount_total: 10800,
  total_details: { amount_shipping: 1000, amount_tax: 0, amount_discount: 0 },
  payment_intent: "pi_123",
  customer_details: { email: "buyer@example.com", name: "Ada Buyer", phone: "+61400000000" },
  collected_information: { shipping_details: { name: "Ada Buyer", address: { line1: "1 George St", city: "Sydney", state: "NSW", country: "AU", postal_code: "2000" } } },
  consent: { promotions: "opt_in" },
});

test("admin API needs the token", async () => {
  const res = await fetch(`${STORE}/api/admin/summary`);
  assert.equal(res.status, 401);
  const bad = await fetch(`${STORE}/api/admin/summary`, { headers: { Authorization: "Bearer nope" } });
  assert.equal(bad.status, 401);
});

test("storefront renders products with Shopify-style URLs, SEO and sanitised HTML", async () => {
  const p = await seedTee();
  assert.equal(p.variants.length, 3);
  const page = await (await fetch(`${STORE}/products/human-in-the-loop-tee`)).text();
  assert.match(page, /Human in the Loop Tee/);
  assert.match(page, /"@type":"Product"/);
  assert.doesNotMatch(page, /alert\(1\)/, "scripts in descriptions are stripped");
  assert.match(page, /From \$49\.00/);
  const old = await fetch(`${STORE}/collections/tees/products/human-in-the-loop-tee`, { redirect: "manual" });
  assert.equal(old.status, 301);
  assert.equal(old.headers.get("location"), `${STORE}/products/human-in-the-loop-tee`);
  assert.match(await (await fetch(`${STORE}/collections/all`)).text(), /human-in-the-loop-tee/);
  assert.match(await (await fetch(`${STORE}/sitemap.xml`)).text(), /\/products\/human-in-the-loop-tee/);
  const feed = await (await fetch(`${STORE}/feeds/products.xml`)).text();
  assert.match(feed, /<g:price>49\.00 AUD<\/g:price>/);
  assert.match(feed, /<g:size>M<\/g:size>/);
  const pj: any = await (await fetch(`${STORE}/products.json`)).json();
  assert.equal(pj.products[0].variants[0].price, "49.00");
  assert.equal((await fetch(`${STORE}/products/nope`)).status, 404);
});

test("drafts are hidden; renaming a handle leaves a redirect", async () => {
  const p = await seedTee();
  await admin("PATCH", `/products/${p.id}`, { status: "draft" });
  assert.equal((await fetch(`${STORE}/products/human-in-the-loop-tee`)).status, 404);
  await admin("PATCH", `/products/${p.id}`, { status: "active", handle: "hitl-tee" });
  const r = await fetch(`${STORE}/products/human-in-the-loop-tee`, { redirect: "manual" });
  assert.equal(r.status, 301);
  assert.equal(r.headers.get("location"), `${STORE}/products/hitl-tee`);
});

test("cart prices come from the database, not the client; sold-out variants are dropped", async () => {
  const p = await seedTee();
  const [m, , white] = p.variants;
  const res: any = await (await fetch(`${STORE}/api/cart`, { method: "POST", body: JSON.stringify({ items: [{ variant_id: m.id, quantity: 2, price: 1 }, { variant_id: white.id, quantity: 1 }] }) })).json();
  assert.equal(res.lines.length, 1);
  assert.equal(res.subtotal, 9800);
});

test("checkout -> paid -> Printful -> shipped, idempotent on webhook replays", async () => {
  const p = await seedTee();
  const v = p.variants[0];
  const c = await checkout([{ variant_id: v.id, quantity: 2 }]);
  assert.equal(c.status, 200, JSON.stringify(c.body));
  assert.match(c.body.url, /checkout\.stripe\.com/);
  const stripeCall = net.calls.find((x) => x.url.endsWith("/v1/checkout/sessions"))!;
  assert.equal(stripeCall.body["line_items[0][price_data][unit_amount]"], "4900");
  assert.equal(stripeCall.body["line_items[0][quantity]"], "2");
  assert.equal(stripeCall.body["shipping_address_collection[allowed_countries][0]"], "AU");
  assert.equal(stripeCall.body["metadata[order_id]"], c.body.order_id);

  const order0 = await admin("GET", `/orders/${c.body.order_id}`);
  assert.equal(order0.status, "pending");
  assert.equal(order0.number, 1001);

  const session = paidSession(c.body.order_id, order0.stripe_session_id);
  assert.equal((await stripeEvent("checkout.session.completed", session)).status, 200);
  assert.equal((await stripeEvent("checkout.session.completed", session)).status, 200); // replay

  const pfCreates = net.calls.filter((x) => x.url.startsWith("https://api.printful.com/orders?"));
  assert.equal(pfCreates.length, 1, "exactly one Printful order");
  const pf = pfCreates[0].body;
  assert.equal(pf.external_id, c.body.order_id);
  assert.equal(pf.recipient.country_code, "AU");
  assert.equal(pf.recipient.state_code, "NSW");
  assert.equal(pf.items[0].variant_id, 4017);
  assert.equal(pf.items[0].quantity, 2);
  assert.deepEqual(pf.items[0].files, [{ type: "front", url: "https://img.test/design.png" }]);
  assert.match(pfCreates[0].url, /confirm=true/);

  const order = await admin("GET", `/orders/${c.body.order_id}`);
  assert.equal(order.status, "fulfilling");
  assert.equal(order.total, 10800);
  assert.equal(order.pod_cost, 2140);
  const emails = net.calls.filter((x) => x.url === "https://api.resend.com/emails");
  assert.ok(emails.some((e) => e.body.to === "buyer@example.com" && /confirmed/.test(e.body.subject)));

  const customers = await admin("GET", "/customers?marketing=1");
  assert.equal(customers[0].email, "buyer@example.com");

  // Printful ships it
  const ship = await fetch(`${STORE}/webhooks/printful/pfhook`, {
    method: "POST",
    body: JSON.stringify({ type: "package_shipped", data: { order: { external_id: c.body.order_id, status: "fulfilled" }, shipment: { carrier: "AUSPOST", tracking_number: "TRK1", tracking_url: "https://track.test/TRK1" } } }),
  });
  assert.equal(ship.status, 200);
  const shipped = await admin("GET", `/orders/${c.body.order_id}`);
  assert.equal(shipped.status, "shipped");
  assert.equal(JSON.parse(shipped.tracking)[0].number, "TRK1");
  assert.ok(net.calls.some((x) => x.url === "https://api.resend.com/emails" && /shipped/.test(x.body.subject)));

  // wrong secret is ignored
  assert.equal((await fetch(`${STORE}/webhooks/printful/wrong`, { method: "POST", body: "{}" })).status, 404);
});

test("bad Stripe signatures are rejected", async () => {
  const payload = JSON.stringify({ type: "checkout.session.completed", data: { object: {} } });
  const res = await fetch(`${STORE}/webhooks/stripe`, { method: "POST", headers: { "stripe-signature": await signStripePayload(payload, "wrong") }, body: payload });
  assert.equal(res.status, 400);
});

test("auto-confirm off leaves a Printful draft and alerts the owner; failures retry from cron", async () => {
  env.POD_AUTO_CONFIRM = "false";
  const p = await seedTee();
  const c = await checkout([{ variant_id: p.variants[1].id, quantity: 1 }]);
  const o = await admin("GET", `/orders/${c.body.order_id}`);
  await stripeEvent("checkout.session.completed", paidSession(c.body.order_id, o.stripe_session_id));
  const created = net.calls.find((x) => x.url.startsWith("https://api.printful.com/orders?"))!;
  assert.match(created.url, /confirm=false/);
  assert.ok(net.calls.some((x) => x.body?.to === "owner@shop.test" && /draft/.test(x.body.subject)));
  const summary = await admin("GET", "/summary");
  assert.equal(summary.needs_attention.length, 1);

  // A Printful outage: order stays paid with an error, cron retries it later.
  net.restore();
  let down = true;
  net = fakeInternet(env, (url) => (down && url.host === "api.printful.com" ? Response.json({ code: 500, error: { message: "boom" } }, { status: 500 }) : undefined));
  const c2 = await checkout([{ variant_id: p.variants[0].id, quantity: 1 }]);
  const o2 = await admin("GET", `/orders/${c2.body.order_id}`);
  await stripeEvent("checkout.session.completed", paidSession(c2.body.order_id, o2.stripe_session_id));
  let after = await admin("GET", `/orders/${c2.body.order_id}`);
  assert.equal(after.status, "paid");
  assert.equal(after.fulfil_attempts, 1);
  down = false;
  await env.DB.prepare("UPDATE orders SET updated_at = '2000-01-01T00:00:00Z' WHERE id = ?").bind(c2.body.order_id).run();
  await cron(env);
  after = await admin("GET", `/orders/${c2.body.order_id}`);
  assert.equal(after.status, "fulfilling");
});

test("unmapped items go on hold instead of failing silently", async () => {
  const p = await admin("POST", "/products", { title: "Sticker", status: "active", variants: [{ price: 500 }] });
  const c = await checkout([{ variant_id: p.variants[0].id, quantity: 1 }]);
  const o = await admin("GET", `/orders/${c.body.order_id}`);
  await stripeEvent("checkout.session.completed", paidSession(c.body.order_id, o.stripe_session_id));
  assert.equal((await admin("GET", `/orders/${c.body.order_id}`)).status, "on_hold");
});

test("shipping rates are picked per country; unknown countries are refused", async () => {
  await admin("PUT", "/settings/shop", { value: { shipping: [{ id: "au", name: "AU Post", amount: 900, countries: ["AU"] }, { id: "nz", name: "NZ", amount: 1500, countries: ["NZ"], free_over: 10000 }] } });
  const p = await seedTee();
  const nz = await checkout([{ variant_id: p.variants[0].id, quantity: 3 }], "NZ");
  assert.equal(nz.status, 200);
  const call = net.calls.filter((x) => x.url.endsWith("/v1/checkout/sessions")).at(-1)!;
  assert.equal(call.body["shipping_options[0][shipping_rate_data][fixed_amount][amount]"], "0", "free over threshold");
  const us = await checkout([{ variant_id: p.variants[0].id, quantity: 1 }], "US");
  assert.equal(us.status, 400);
  assert.match(us.body.error, /don't ship to US/);
});

test("read-only SQL endpoint refuses writes", async () => {
  const bad = await admin("POST", "/query", { sql: "DELETE FROM products" });
  assert.match(bad.error, /read-only/);
  const bad2 = await admin("POST", "/query", { sql: "SELECT 1; DROP TABLE orders" });
  assert.match(bad2.error, /read-only/);
  const good = await admin("POST", "/query", { sql: "SELECT COUNT(*) AS n FROM products" });
  assert.equal(good[0].n, 0);
});

test("media upload and serving", async () => {
  const up = await fetch(`${STORE}/api/admin/media/test/a.png`, { method: "PUT", headers: { Authorization: "Bearer test-admin-token", "content-type": "image/png" }, body: new Uint8Array([1, 2, 3]) });
  assert.equal(up.status, 200);
  const res = await fetch(`${STORE}/media/test/a.png`);
  assert.equal(res.headers.get("content-type"), "image/png");
  assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [1, 2, 3]);
});

test("owner dashboard login and approvals", async () => {
  const login = await fetch(`${STORE}/admin`);
  assert.match(await login.text(), /Admin token/);
  await admin("POST", "/approvals", { tool: "send_email_campaign", args: { subject: "Hi" }, summary: "Email everyone" });
  const page = await (await fetch(`${STORE}/admin`, { headers: { cookie: "shopa_admin=test-admin-token" } })).text();
  assert.match(page, /Email everyone/);
  const [a] = await admin("GET", "/approvals?status=pending");
  const form = new FormData();
  form.set("decision", "approve");
  const r = await fetch(`${STORE}/admin/approvals/${a.id}`, { method: "POST", headers: { cookie: "shopa_admin=test-admin-token" }, body: form, redirect: "manual" });
  assert.equal(r.status, 303);
  assert.equal((await admin("GET", "/approvals?status=approved")).length, 1);
});
