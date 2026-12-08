// Checkout pricing (issue #9): countries, discount codes vs free shipping, Printful-based rates.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { isShippableCountry } from "../src/lib/countries.ts";
import type { Env } from "../src/store/env.ts";
import { healthChecks } from "../src/store/health.ts";
import { admin, fakeInternet, makeEnv, seedTee, STORE } from "./helpers.ts";

let env: Env;
let net: ReturnType<typeof fakeInternet>;
beforeEach(() => {
  env = makeEnv();
  net = fakeInternet(env, (url) => {
    if (url.host === "api.stripe.com" && url.pathname === "/v1/promotion_codes") {
      const code = url.searchParams.get("code");
      if (code === "HALF") return Response.json({ data: [{ id: "promo_half", code: "HALF", coupon: { id: "c1", percent_off: 50, valid: true } }] });
      if (code === "FIVE") return Response.json({ data: [{ id: "promo_five", code: "FIVE", promotion: { coupon: "c5" } }] });
      return Response.json({ data: [] });
    }
    if (url.host === "api.stripe.com" && url.pathname === "/v1/coupons/c5") return Response.json({ id: "c5", amount_off: 500, currency: "aud", valid: true });
    if (url.host === "api.printful.com" && url.pathname === "/shipping/rates") {
      return Response.json({ code: 200, result: [{ id: "STANDARD", name: "Flat Rate", rate: "8.49", currency: "AUD" }, { id: "EXPRESS", rate: "30.00", currency: "AUD" }] });
    }
    return undefined;
  });
});
afterEach(() => net.restore());

async function checkout(extra: Record<string, unknown> = {}, quantity = 1) {
  const p = await seedTee(); // 4900 per tee
  const variant = p.variants[0].id;
  const r: any = await (await fetch(`${STORE}/api/checkout`, { method: "POST", body: JSON.stringify({ items: [{ variant_id: variant, quantity }], country: "AU", ...extra }) })).json();
  const session = net.calls.filter((c) => c.url === "https://api.stripe.com/v1/checkout/sessions").at(-1)?.body ?? {};
  return { r, session };
}
const shipAmount = (s: any) => Number(s["shipping_options[0][shipping_rate_data][fixed_amount][amount]"]);

test("only real, shippable countries reach Stripe", async () => {
  assert.ok(isShippableCountry("NZ") && isShippableCountry("au"));
  for (const c of ["XX", "KP", "RU", "UK", "ZZ"]) assert.ok(!isShippableCountry(c), c);
  assert.match((await checkout({ country: "KP" })).r.error, /can't ship to KP/);
  assert.match(await (await fetch(`${STORE}/cart`)).text(), /<option value="NZ">New Zealand<\/option>/);
});

test("free shipping is judged after the discount code; Stripe-side codes are off when free shipping is in play", async () => {
  await admin("PUT", "/settings/shop", { value: { shipping: [{ id: "std", name: "Standard", amount: 1000, countries: ["*"], free_over: 9000 }] } });

  const plain = await checkout({}, 2); // 9800 ≥ 9000
  assert.equal(shipAmount(plain.session), 0);
  assert.equal(plain.session.allow_promotion_codes, undefined, "a Stripe-side code could otherwise drop it under the threshold");

  const half = await checkout({ code: "HALF" }, 2); // 9800 - 4900 = 4900 < 9000
  assert.equal(shipAmount(half.session), 1000);
  assert.equal(half.session["discounts[0][promotion_code]"], "promo_half");

  const five = await checkout({ code: "FIVE" }, 2); // 9800 - 500 = 9300 ≥ 9000 (newer API shape: promotion.coupon)
  assert.equal(shipAmount(five.session), 0);

  assert.match((await checkout({ code: "NOPE" })).r.error, /isn't a valid discount code/);

  const small = await checkout({}, 1); // no free shipping possible, so Stripe's own code box stays
  assert.equal(small.session.allow_promotion_codes, "true");
});

test("shipping can follow Printful's rate with a markup, and falls back to the flat amount", async () => {
  await admin("PUT", "/settings/shop", { value: { shipping: [{ id: "std", name: "Standard", amount: 1200, countries: ["*"], from_printful: { markup_pct: 10, round_to: 50 } }] } });
  const { session } = await checkout();
  assert.equal(shipAmount(session), 950, "8.49 + 10% = 9.34, rounded up to 9.50");
  const q = net.calls.find((c) => c.url === "https://api.printful.com/shipping/rates");
  assert.equal(q?.body.recipient.country_code, "AU");

  env.PRINTFUL_TOKEN = undefined;
  assert.equal(shipAmount((await checkout()).session), 1200);
});

test("a live store with no tax decision gets a warning; deciding clears it", async () => {
  assert.ok(!(await healthChecks(env)).some((p) => p.key === "tax"), "test-mode stores aren't nagged");
  env.STRIPE_SECRET_KEY = "sk_live_x";
  assert.ok((await healthChecks(env)).some((p) => p.key === "tax"));
  await admin("PUT", "/settings/shop", { value: { taxExempt: true } });
  assert.ok(!(await healthChecks(env)).some((p) => p.key === "tax"));
});
