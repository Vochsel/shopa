// Order state machine: concurrency, refunds, Printful events and guarded manual changes.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { signStripePayload } from "../src/lib/stripe.ts";
import type { Env } from "../src/store/env.ts";
import { cron, fulfilOrder } from "../src/store/commerce.ts";
import { admin, fakeInternet, makeEnv, seedTee, STORE } from "./helpers.ts";

let env: Env;
let net: ReturnType<typeof fakeInternet>;
beforeEach(() => {
  env = makeEnv();
  net = fakeInternet(env);
});
afterEach(() => net.restore());

async function stripeEvent(type: string, object: any, eventId = `evt_${Math.random()}`) {
  const payload = JSON.stringify({ id: eventId, type, data: { object } });
  return fetch(`${STORE}/webhooks/stripe`, { method: "POST", headers: { "stripe-signature": await signStripePayload(payload, "whsec_test") }, body: payload });
}
const printful = (body: any) => fetch(`${STORE}/webhooks/printful/pfhook`, { method: "POST", body: JSON.stringify(body) });

async function pendingOrder(variantIndex = 0, qty = 1) {
  const p = await seedTee();
  const res: any = await (
    await fetch(`${STORE}/api/checkout`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ items: [{ variant_id: p.variants[variantIndex].id, quantity: qty }], country: "AU" }) })
  ).json();
  const order = await admin("GET", `/orders/${res.order_id}`);
  return { product: p, order, session: paidSession(order.id, order.stripe_session_id) };
}
const paidSession = (orderId: string, sessionId: string) => ({
  id: sessionId,
  payment_status: "paid",
  metadata: { order_id: orderId },
  amount_total: 5900,
  total_details: { amount_shipping: 1000, amount_tax: 0, amount_discount: 0 },
  payment_intent: `pi_${orderId}`,
  customer_details: { email: "buyer@example.com", name: "Ada Buyer" },
  collected_information: { shipping_details: { name: "Ada Buyer", address: { line1: "1 George St", city: "Sydney", state: "NSW", country: "AU", postal_code: "2000" } } },
});
const pfCreates = () => net.calls.filter((x) => x.url.startsWith("https://api.printful.com/orders?"));
const emailsTo = (to: string, re: RegExp) => net.calls.filter((x) => x.url === "https://api.resend.com/emails" && x.body.to === to && re.test(x.body.subject));

test("concurrent paid webhooks: one Printful order, one email, one customer count", async () => {
  const { order, session } = await pendingOrder();
  const results = await Promise.all([1, 2, 3, 4].map(() => stripeEvent("checkout.session.completed", session)));
  assert.ok(results.every((r) => r.status === 200));
  assert.equal(pfCreates().length, 1);
  assert.equal(emailsTo("buyer@example.com", /confirmed/).length, 1);
  const [c] = await admin("GET", "/customers");
  assert.equal(c.orders_count, 1);
  assert.equal(c.total_spent, 5900);
  assert.equal((await admin("GET", `/orders/${order.id}`)).status, "fulfilling");
});

test("the same Stripe event id is processed once", async () => {
  const { session } = await pendingOrder();
  const [a, b] = await Promise.all([stripeEvent("checkout.session.completed", session, "evt_same"), stripeEvent("checkout.session.completed", session, "evt_same")]);
  const bodies = [await a.json(), await b.json()] as any[];
  assert.equal(bodies.filter((x) => x.duplicate).length, 1);
  assert.equal(pfCreates().length, 1);
});

test("concurrent fulfilment attempts create one Printful order", async () => {
  env.PRINTFUL_TOKEN = undefined; // paid, not yet sent
  const { order, session } = await pendingOrder();
  await stripeEvent("checkout.session.completed", session);
  env.PRINTFUL_TOKEN = "pf_test";
  const out = await Promise.all([fulfilOrder(env, order.id), fulfilOrder(env, order.id), fulfilOrder(env, order.id)]);
  assert.equal(out.filter((o) => o.ok).length, 1);
  assert.equal(pfCreates().length, 1);
});

test("a full refund before production cancels the Printful draft and can't be undone by a replay", async () => {
  env.POD_AUTO_CONFIRM = "false";
  const { order, session } = await pendingOrder();
  await stripeEvent("checkout.session.completed", session);
  const sent = await admin("GET", `/orders/${order.id}`);
  assert.equal(sent.pod_status, "draft");
  await stripeEvent("charge.refunded", { payment_intent: session.payment_intent, amount: 5900, amount_refunded: 5900, currency: "aud" });
  const after = await admin("GET", `/orders/${order.id}`);
  assert.equal(after.status, "refunded");
  assert.equal(after.refunded_total, 5900);
  assert.ok(net.calls.some((x) => x.method === "DELETE" && x.url === `https://api.printful.com/orders/${sent.pod_order_id}`));
  await stripeEvent("checkout.session.completed", session);
  assert.equal((await admin("GET", `/orders/${order.id}`)).status, "refunded");
  assert.equal(pfCreates().length, 1);
  assert.equal((await admin("GET", "/summary")).sales_30d.revenue, 0);
});

test("a partial refund keeps the order going and nets out of revenue", async () => {
  const { order, session } = await pendingOrder();
  await stripeEvent("checkout.session.completed", session);
  await stripeEvent("charge.refunded", { payment_intent: session.payment_intent, amount: 5900, amount_refunded: 1000, currency: "aud" });
  await stripeEvent("charge.refunded", { payment_intent: session.payment_intent, amount: 5900, amount_refunded: 1000, currency: "aud" }); // replay
  const after = await admin("GET", `/orders/${order.id}`);
  assert.equal(after.status, "fulfilling");
  assert.equal(after.refunded_total, 1000);
  assert.equal((await admin("GET", "/summary")).sales_30d.revenue, 4900);
});

test("refund endpoint checks the amount and sends an idempotency key", async () => {
  const { order, session } = await pendingOrder();
  await stripeEvent("checkout.session.completed", session);
  const tooMuch = await admin("POST", `/orders/${order.id}/refund`, { amount: 999999 });
  assert.match(tooMuch.error, /amount must be between/);
  await admin("POST", `/orders/${order.id}/refund`, { amount: 500 });
  await admin("POST", `/orders/${order.id}/refund`, { amount: 500 });
  const refunds = net.calls.filter((x) => x.url === "https://api.stripe.com/v1/refunds");
  assert.equal(refunds.length, 2);
  assert.ok(refunds[0].headers["idempotency-key"]);
  assert.equal(refunds[0].headers["idempotency-key"], refunds[1].headers["idempotency-key"], "same request twice = same key, Stripe refunds once");
});

test("status can't be set to arbitrary values by hand", async () => {
  const { order, session } = await pendingOrder();
  const r = await fetch(`${STORE}/api/admin/orders/${order.id}`, { method: "PATCH", headers: { Authorization: "Bearer test-admin-token" }, body: JSON.stringify({ status: "paid" }) });
  assert.equal(r.status, 400);
  assert.equal((await admin("GET", `/orders/${order.id}`)).status, "pending");
  await stripeEvent("checkout.session.completed", session);
  const early = await fetch(`${STORE}/api/admin/orders/${order.id}`, { method: "PATCH", headers: { Authorization: "Bearer test-admin-token" }, body: JSON.stringify({ status: "delivered" }) });
  assert.equal(early.status, 409);
  await printful({ type: "package_shipped", created: 1, data: { order: { external_id: order.id, status: "fulfilled" }, shipment: { id: 1, carrier: "AUSPOST", tracking_number: "T1" } } });
  assert.deepEqual(await admin("PATCH", `/orders/${order.id}`, { status: "delivered", notes: "left at door" }), { ok: true });
  const after = await admin("GET", `/orders/${order.id}`);
  assert.equal(after.status, "delivered");
  assert.equal(after.notes, "left at door");
});

test("failed async payments are never fulfilled", async () => {
  const { order, session } = await pendingOrder();
  await stripeEvent("checkout.session.async_payment_failed", { id: session.id });
  assert.equal((await admin("GET", `/orders/${order.id}`)).status, "payment_failed");
  assert.match((await fulfilOrder(env, order.id)).message, /payment_failed/);
  assert.equal(pfCreates().length, 0);
});

test("Printful events: duplicates ignored, refunded orders not resurrected, shipped email once per parcel", async () => {
  const { order, session } = await pendingOrder();
  await stripeEvent("checkout.session.completed", session);
  const hold = { type: "order_put_hold", created: 10, data: { order: { external_id: order.id, status: "onhold" }, reason: "artwork" } };
  await printful(hold);
  await printful(hold);
  assert.equal((await admin("GET", `/orders/${order.id}`)).status, "on_hold");
  assert.equal(emailsTo("owner@shop.test", /on hold/).length, 1);
  await printful({ type: "order_remove_hold", created: 11, data: { order: { external_id: order.id, status: "pending" } } });
  assert.equal((await admin("GET", `/orders/${order.id}`)).status, "fulfilling");

  const ship = (n: number, tn: string) => printful({ type: "package_shipped", created: n, data: { order: { external_id: order.id, status: "partial" }, shipment: { id: n, carrier: "AUSPOST", tracking_number: tn } } });
  await ship(20, "T1");
  await ship(20, "T1");
  await ship(21, "T2"); // second parcel
  assert.equal(emailsTo("buyer@example.com", /shipped/).length, 2);
  const shipped = await admin("GET", `/orders/${order.id}`);
  assert.equal(shipped.status, "shipped");
  assert.equal(JSON.parse(shipped.tracking).length, 2);

  // A Printful cancel after shipping doesn't change the status.
  await printful({ type: "order_canceled", created: 30, data: { order: { external_id: order.id, status: "canceled" } } });
  assert.equal((await admin("GET", `/orders/${order.id}`)).status, "shipped");
});

test("on_hold for unmapped items: map the variant, retry picks up the new mapping", async () => {
  const p = await admin("POST", "/products", { title: "Sticker", status: "active", variants: [{ price: 500 }] });
  const res: any = await (await fetch(`${STORE}/api/checkout`, { method: "POST", body: JSON.stringify({ items: [{ variant_id: p.variants[0].id, quantity: 1 }], country: "AU" }) })).json();
  const o = await admin("GET", `/orders/${res.order_id}`);
  await stripeEvent("checkout.session.completed", paidSession(o.id, o.stripe_session_id));
  assert.equal((await admin("GET", `/orders/${o.id}`)).status, "on_hold");
  await admin("POST", "/products", { id: p.id, variants: [{ id: p.variants[0].id, price: 500, pod_provider: "printful", pod_variant_id: "777", pod_files: [{ url: "https://img.test/s.png" }] }] });
  const r = await admin("POST", `/orders/${o.id}/fulfil`);
  assert.equal(r.ok, true, r.message);
  assert.equal(pfCreates()[0].body.items[0].variant_id, 777);
});

test("cron: hands back stuck submissions, and emails tracking when it finds a shipment", async () => {
  const { order, session } = await pendingOrder();
  await stripeEvent("checkout.session.completed", session);
  const sent = await admin("GET", `/orders/${order.id}`);
  net.restore();
  net = fakeInternet(env, (url) =>
    url.host === "api.printful.com" && url.pathname === `/orders/${sent.pod_order_id}`
      ? Response.json({ code: 200, result: { id: sent.pod_order_id, status: "fulfilled", shipments: [{ carrier: "AUSPOST", tracking_number: "CRON1", tracking_url: "https://t/CRON1" }] } })
      : undefined,
  );
  await cron(env);
  const after = await admin("GET", `/orders/${order.id}`);
  assert.equal(after.status, "shipped");
  assert.equal(emailsTo("buyer@example.com", /shipped/).length, 1);

  // A submission that crashed half way goes back to paid and gets retried.
  const second = await pendingOrder(1);
  env.PRINTFUL_TOKEN = undefined;
  await stripeEvent("checkout.session.completed", second.session);
  env.PRINTFUL_TOKEN = "pf_test";
  await env.DB.prepare("UPDATE orders SET status = 'submitting', updated_at = '2000-01-01T00:00:00Z' WHERE id = ?").bind(second.order.id).run();
  await cron(env);
  assert.equal((await admin("GET", `/orders/${second.order.id}`)).status, "paid");
});
