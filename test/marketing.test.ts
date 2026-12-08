// Email consent and conversion tracking on the storefront.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { signStripePayload } from "../src/lib/stripe.ts";
import type { Env } from "../src/store/env.ts";
import { admin, fakeInternet, makeEnv, seedTee, STORE } from "./helpers.ts";

let env: Env;
let net: ReturnType<typeof fakeInternet>;
beforeEach(() => {
  env = makeEnv();
  net = fakeInternet(env);
});
afterEach(() => net.restore());

const customer = async (email: string) => (await admin("GET", "/customers")).find((c: any) => c.email === email);

test("one-click unsubscribe (RFC 8058) works; a plain GET only asks, so link scanners can't unsubscribe anyone", async () => {
  await admin("POST", "/customers", [{ email: "fan@example.com", accepts_marketing: true }]);
  const c = await customer("fan@example.com");
  const link = `${STORE}/unsubscribe?e=fan%40example.com&t=${c.unsubscribe_token}`;

  const get = await fetch(link);
  assert.equal(get.status, 200);
  assert.match(await get.text(), /<form method="post"/);
  assert.equal((await customer("fan@example.com")).accepts_marketing, 1, "GET changed nothing");

  const one = await fetch(link, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" });
  assert.equal(one.status, 200);
  assert.equal((await customer("fan@example.com")).accepts_marketing, 0);

  const bad = await fetch(`${STORE}/unsubscribe?e=fan%40example.com&t=wrong`, { method: "POST", body: "List-Unsubscribe=One-Click" });
  assert.equal(bad.status, 400);
});

test("re-importing customers never re-subscribes someone who unsubscribed", async () => {
  await admin("POST", "/customers", [{ email: "fan@example.com", accepts_marketing: true }]);
  const c = await customer("fan@example.com");
  await fetch(`${STORE}/unsubscribe?e=fan%40example.com&t=${c.unsubscribe_token}`, { method: "POST", body: "List-Unsubscribe=One-Click" });
  await admin("POST", "/customers", [{ email: "fan@example.com", accepts_marketing: true, source: "shopify" }]);
  assert.equal((await customer("fan@example.com")).accepts_marketing, 0);
});

test("newsletter signup is double opt-in and sends at most one confirmation a day", async () => {
  const sub = (email: string) => fetch(`${STORE}/api/subscribe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email }) }).then((r) => r.json() as any);
  assert.match((await sub("not-an-email")).error, /doesn't look right/);
  assert.match((await sub("New@Example.com")).message, /confirm/);
  await sub("new@example.com");
  const mails = net.calls.filter((x) => x.url === "https://api.resend.com/emails" && x.body.to === "new@example.com");
  assert.equal(mails.length, 1, "one confirmation email");
  assert.equal((await customer("new@example.com")).accepts_marketing, 0, "not subscribed until confirmed");

  const link = /href="([^"]+)"/.exec(mails[0].body.html)![1].replace(/&amp;/g, "&");
  assert.match(await (await fetch(link)).text(), /<form method="post"/);
  await fetch(link, { method: "POST" });
  assert.equal((await customer("new@example.com")).accepts_marketing, 1);
});

test("Meta pixel and Google tag render from settings; Purchase fires on the success page with the order id", async () => {
  await admin("PUT", "/settings/shop", { value: { analytics: { metaPixelId: "123456789", googleTagId: "G-ABC123" } } });
  const home = await (await fetch(`${STORE}/`)).text();
  assert.match(home, /fbq\('init',"123456789"\)/);
  assert.match(home, /gtag\/js\?id=G-ABC123/);
  assert.doesNotMatch(home, /Purchase/);

  const p = await seedTee();
  const c: any = await (await fetch(`${STORE}/api/checkout`, { method: "POST", body: JSON.stringify({ items: [{ variant_id: p.variants[0].id, quantity: 1 }], country: "AU" }) })).json();
  const o = await admin("GET", `/orders/${c.order_id}`);
  const session = { id: o.stripe_session_id, payment_status: "paid", metadata: { order_id: o.id }, amount_total: 5900, payment_intent: "pi_1", customer_details: { email: "a@b.test" }, collected_information: { shipping_details: { name: "A", address: { line1: "1", city: "Sydney", country: "AU", postal_code: "2000" } } } };
  const payload = JSON.stringify({ id: "evt_p", type: "checkout.session.completed", data: { object: session } });
  await fetch(`${STORE}/webhooks/stripe`, { method: "POST", headers: { "stripe-signature": await signStripePayload(payload, "whsec_test") }, body: payload });
  const done = await (await fetch(`${STORE}/checkout/success?session_id=${o.stripe_session_id}`)).text();
  assert.match(done, new RegExp(`fbq\\('track','Purchase',\\{value:59\\.00,currency:"AUD"\\},\\{eventID:"${o.id}"\\}\\)`));
  assert.match(done, new RegExp(`transaction_id:"${o.id}"`));

  // Bad IDs never reach a script.
  await admin("PUT", "/settings/shop", { value: { analytics: { metaPixelId: "1');alert(1)//", googleTagId: "G-1\"><script>" } } });
  const page = await (await fetch(`${STORE}/`)).text();
  assert.doesNotMatch(page, /alert\(1\)|fbq\('init'|googletagmanager/);
});
