// Checkout pricing that Stripe can't work out for us (issue #9):
// - discount codes are checked here, so free_over compares the subtotal AFTER the discount
// - shipping can follow Printful's own rate for the cart (with a markup) instead of one flat fee
import { Printful } from "../lib/printful.ts";
import { Stripe } from "../lib/stripe.ts";
import { toMinor } from "../lib/util.ts";
import type { CartLine } from "./commerce.ts";
import type { ShippingRate } from "./db.ts";
import type { Env } from "./env.ts";

export interface Promotion {
  id: string;
  code: string;
  discount: number; // minor units off the subtotal
}

/** Look up a Stripe promotion code and work out what it takes off this subtotal. */
export async function resolvePromotion(stripe: Stripe, code: string, subtotal: number, currency: string): Promise<Promotion | { error: string }> {
  const clean = String(code ?? "").trim();
  if (!/^[\w-]{1,64}$/.test(clean)) return { error: "That discount code doesn't look right." };
  const list: any = await stripe.request("GET", "/promotion_codes", { code: clean, active: true, limit: 1 });
  const pc = list?.data?.[0];
  if (!pc) return { error: `${clean} isn't a valid discount code.` };
  // Older API versions put the coupon on the promotion code, newer ones under promotion.coupon.
  let coupon = pc.coupon ?? pc.promotion?.coupon;
  if (typeof coupon === "string") coupon = await stripe.request("GET", `/coupons/${coupon}`);
  if (!coupon || coupon.valid === false) return { error: `${clean} has expired.` };
  const min = pc.restrictions?.minimum_amount;
  if (min && subtotal < min && (pc.restrictions?.minimum_amount_currency ?? currency).toUpperCase() === currency.toUpperCase()) {
    return { error: `${clean} needs a bigger order.` };
  }
  let discount = 0;
  if (coupon.percent_off) discount = Math.round((subtotal * coupon.percent_off) / 100);
  else if (coupon.amount_off) {
    const amt = coupon.currency?.toUpperCase() === currency.toUpperCase() ? coupon.amount_off : coupon.currency_options?.[currency.toLowerCase()]?.amount_off;
    if (amt == null) return { error: `${clean} can't be used in ${currency}.` };
    discount = amt;
  }
  return { id: pc.id, code: pc.code ?? clean, discount: Math.min(subtotal, Math.max(0, discount)) };
}

// Printful's rate API wants a state for these; the real address comes later, at Stripe.
const DEFAULT_STATE: Record<string, string> = { US: "CA", CA: "ON", AU: "NSW" };

/** Price of one shipping option for this cart. Falls back to the flat amount if Printful can't quote. */
export async function shippingAmount(env: Env, rate: ShippingRate, lines: CartLine[], country: string, currency: string): Promise<number> {
  const rule = rate.from_printful;
  if (!rule || !env.PRINTFUL_TOKEN || lines.some((l) => !l.pod_variant_id)) return rate.amount;
  try {
    const pf = new Printful(env.PRINTFUL_TOKEN, env.PRINTFUL_STORE_ID);
    const quotes: any[] = await pf.shippingRates(
      { country_code: country, state_code: DEFAULT_STATE[country] },
      lines.map((l) => ({ variant_id: l.pod_variant_id!, quantity: l.quantity })),
      currency,
    );
    const q = quotes.find((x) => x.id === "STANDARD") ?? quotes.sort((a, b) => Number(a.rate) - Number(b.rate))[0];
    if (!q || String(q.currency ?? currency).toUpperCase() !== currency.toUpperCase()) return rate.amount;
    const cost = toMinor(q.rate, currency);
    const raw = cost * (1 + (rule.markup_pct ?? 0) / 100) + (rule.add ?? 0);
    const step = Math.max(1, rule.round_to ?? 1);
    return Math.ceil(raw / step) * step;
  } catch (e: any) {
    console.error("printful shipping quote", e?.message);
    return rate.amount;
  }
}
