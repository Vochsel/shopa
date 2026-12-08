// Money path: cart -> Stripe Checkout -> paid order -> print-on-demand -> shipped.
// Deterministic code, no AI in the loop, so a sale never waits on a model.
import { Stripe, timingSafeEqual as timingSafe, verifyStripeWebhook } from "../lib/stripe.ts";
import { Printful, PrintfulError, type PodItem } from "../lib/printful.ts";
import { sendEmail } from "../lib/email.ts";
import { esc, formatMoney, fromMinor, id, parseJson } from "../lib/util.ts";
import { all, first, logEvent, ratesForCountry, run, shopSettings, type ShopSettings } from "./db.ts";
import type { Env } from "./env.ts";
import { claimWebhook, forgetWebhook, FULFILLABLE, transition } from "./orders.ts";
import { healthAlert, healthChecks } from "./health.ts";
import { resolvePodFiles } from "./podfiles.ts";
import { resolvePromotion, shippingAmount, type Promotion } from "./shipping.ts";
import { isShippableCountry } from "../lib/countries.ts";
import { mediaUrl } from "./render.ts";

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

export interface CartLine {
  variant_id: string;
  product_id: string;
  handle: string;
  title: string;
  variant_title: string;
  quantity: number;
  price: number;
  image?: string;
  pod_provider: string | null;
  pod_variant_id: string | null;
  pod_files: { type?: string; url: string }[];
  pod_options: { id: string; value: unknown }[];
  sku: string | null;
  ship_countries?: string[] | null;
}

export function baseUrl(env: Env, req?: Request): string {
  if (env.PUBLIC_URL) return env.PUBLIC_URL.replace(/\/$/, "");
  return req ? new URL(req.url).origin : "http://localhost:8787";
}

export async function priceCart(env: Env, items: { variant_id: string; quantity: number }[]): Promise<CartLine[]> {
  const clean = (Array.isArray(items) ? items : [])
    .filter((i) => i && typeof i.variant_id === "string")
    .slice(0, 50)
    .map((i) => ({ variant_id: i.variant_id, quantity: Math.max(1, Math.min(20, Math.floor(Number(i.quantity) || 1))) }));
  if (!clean.length) return [];
  const marks = clean.map(() => "?").join(",");
  const rows = await all(
    env.DB,
    `SELECT v.*, p.handle, p.title AS product_title,
       (SELECT r2_key FROM images i WHERE i.id = v.image_id) AS v_image,
       (SELECT r2_key FROM images i WHERE i.product_id = p.id ORDER BY position LIMIT 1) AS p_image
     FROM variants v JOIN products p ON p.id = v.product_id
     WHERE v.id IN (${marks}) AND p.status = 'active' AND v.available = 1`,
    ...clean.map((c) => c.variant_id),
  );
  return clean.flatMap((c) => {
    const v = rows.find((r) => r.id === c.variant_id);
    if (!v) return [];
    const key = v.v_image ?? v.p_image;
    return [
      {
        variant_id: v.id,
        product_id: v.product_id,
        handle: v.handle,
        title: v.product_title,
        variant_title: v.title,
        quantity: c.quantity,
        price: v.price,
        image: key ? mediaUrl(key) : undefined,
        pod_provider: v.pod_provider,
        pod_variant_id: v.pod_variant_id,
        pod_files: parseJson(v.pod_files, []),
        pod_options: parseJson(v.pod_options, []),
        sku: v.sku,
        ship_countries: v.ship_countries ? parseJson<string[] | null>(v.ship_countries, null) : null,
      },
    ];
  });
}

export async function cartQuote(env: Env, body: any) {
  const shop = await shopSettings(env);
  const lines = await priceCart(env, body?.items);
  const subtotal = lines.reduce((s, l) => s + l.price * l.quantity, 0);
  return {
    currency: shop.currency,
    lines: lines.map((l) => ({
      variant_id: l.variant_id,
      handle: l.handle,
      title: l.title,
      variant_title: l.variant_title,
      quantity: l.quantity,
      price: l.price,
      image: l.image,
      line_total_formatted: formatMoney(l.price * l.quantity, shop.currency, shop.locale),
    })),
    subtotal,
    subtotal_formatted: formatMoney(subtotal, shop.currency, shop.locale),
  };
}

export async function createCheckout(env: Env, req: Request, body: any): Promise<{ url?: string; error?: string; order_id?: string }> {
  if (!env.STRIPE_SECRET_KEY) return { error: "Checkout is not set up yet." };
  const shop = await shopSettings(env);
  const lines = await priceCart(env, body?.items);
  if (!lines.length) return { error: "Your cart is empty." };
  const country = String(body?.country ?? "").toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) return { error: "Choose where we're shipping to." };
  if (!isShippableCountry(country)) return { error: `Sorry, we can't ship to ${country}.` };
  const rates = ratesForCountry(shop.shipping, country);
  if (!rates.length) return { error: `Sorry, we don't ship to ${country} yet.` };
  // Some blanks only print in one region (e.g. an AU-only classic tee).
  const stuck = lines.find((l) => l.ship_countries && !l.ship_countries.includes(country));
  if (stuck) return { error: `${stuck.title} (${stuck.variant_title}) only ships to ${stuck.ship_countries!.join(", ")}. Pick another option or remove it.` };
  const subtotal = lines.reduce((s, l) => s + l.price * l.quantity, 0);
  const base = baseUrl(env, req);
  const stripe = new Stripe(env.STRIPE_SECRET_KEY);

  // Discount codes are applied here, so free shipping is judged on what the customer actually pays.
  let promo: Promotion | undefined;
  if (body?.code) {
    const p = await resolvePromotion(stripe, body.code, subtotal, shop.currency).catch(() => ({ error: "Couldn't check that code. Try again?" }));
    if ("error" in p) return { error: p.error };
    promo = p;
  }
  const payable = subtotal - (promo?.discount ?? 0);
  const options = await Promise.all(
    rates.slice(0, 5).map(async (r) => ({ r, amount: r.free_over != null && payable >= r.free_over ? 0 : await shippingAmount(env, r, lines, country, shop.currency) })),
  );
  const anyFree = rates.some((r) => r.free_over != null && subtotal >= r.free_over);

  const orderId = id("ord");
  await run(
    env.DB,
    `INSERT INTO orders (id, number, status, items, currency, subtotal, total, shipping_country, source)
     VALUES (?, (SELECT COALESCE(MAX(number), 1000) + 1 FROM orders), 'pending', ?, ?, ?, ?, ?, 'web')`,
    orderId,
    JSON.stringify(lines),
    shop.currency,
    subtotal,
    subtotal,
    country,
  );

  const cur = shop.currency.toLowerCase();
  try {
    const session = await stripe.createCheckoutSession(
      {
        mode: "payment",
        client_reference_id: orderId,
        metadata: { order_id: orderId },
        payment_intent_data: { metadata: { order_id: orderId } },
        line_items: lines.map((l) => ({
          quantity: l.quantity,
          price_data: {
            currency: cur,
            unit_amount: l.price,
            tax_behavior: shop.automaticTax ? "inclusive" : undefined,
            product_data: {
              name: l.title,
              description: l.variant_title !== "Default" ? l.variant_title : undefined,
              images: l.image ? [`${base}${l.image}`] : undefined,
              metadata: { variant_id: l.variant_id },
            },
          },
        })),
        shipping_address_collection: { allowed_countries: [country] },
        shipping_options: options.map(({ r, amount }) => ({
          shipping_rate_data: {
            type: "fixed_amount",
            display_name: r.name,
            fixed_amount: { amount, currency: cur },
            tax_behavior: shop.automaticTax ? "inclusive" : undefined,
            delivery_estimate:
              r.min_days && r.max_days
                ? { minimum: { unit: "business_day", value: r.min_days }, maximum: { unit: "business_day", value: r.max_days } }
                : undefined,
          },
        })),
        phone_number_collection: { enabled: true },
        // A code entered on Stripe's page can't change the shipping we already priced, so when
        // free shipping is in play codes must come through the cart instead.
        discounts: promo ? [{ promotion_code: promo.id }] : undefined,
        allow_promotion_codes: promo || anyFree ? undefined : true,
        automatic_tax: shop.automaticTax ? { enabled: true } : undefined,
        consent_collection: (shop as any).collectMarketingConsent ? { promotions: "auto" } : undefined,
        success_url: `${base}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${base}/cart`,
      },
      orderId,
    );
    await run(env.DB, "UPDATE orders SET stripe_session_id = ? WHERE id = ?", session.id, orderId);
    return { url: session.url, order_id: orderId };
  } catch (e: any) {
    await run(env.DB, "UPDATE orders SET status = 'checkout_failed', last_error = ? WHERE id = ?", String(e.message), orderId);
    await logEvent(env.DB, "checkout.error", `Stripe checkout failed: ${e.message}`, { orderId });
    return { error: "Checkout is unavailable right now. Please try again shortly." };
  }
}

/**
 * Stripe webhook. Each event id is processed once (webhook_events), and every status
 * change is a compare-and-set (orders.ts), so concurrent or replayed deliveries never
 * double-email, double-count or double-fulfil.
 */
export async function handleStripeWebhook(env: Env, req: Request): Promise<Response> {
  if (!env.STRIPE_WEBHOOK_SECRET) return new Response("not configured", { status: 503 });
  const payload = await req.text();
  let event: any;
  try {
    event = await verifyStripeWebhook(payload, req.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET);
  } catch (e: any) {
    return new Response(`bad signature: ${e.message}`, { status: 400 });
  }
  // A test-mode event on a live store (or the reverse) means a webhook is pointed at the wrong environment.
  const liveKey = /^(sk|rk)_live_/.test(env.STRIPE_SECRET_KEY ?? "");
  if (typeof event.livemode === "boolean" && env.STRIPE_SECRET_KEY && event.livemode !== liveKey) {
    await logEvent(env.DB, "webhook.mode_mismatch", `Ignored a ${event.livemode ? "live" : "test"}-mode Stripe event on a ${liveKey ? "live" : "test"}-mode store`, { event: event.id }, "webhook");
    return Response.json({ received: true, ignored: "mode mismatch" });
  }
  if (event.id && !(await claimWebhook(env.DB, "stripe", event.id))) return Response.json({ received: true, duplicate: true });
  const obj = event.data?.object ?? {};
  try {
    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded":
        if (obj.payment_status === "paid" || obj.payment_status === "no_payment_required") await markPaid(env, obj);
        break;
      case "checkout.session.expired":
        await run(env.DB, `UPDATE orders SET status = 'cancelled', updated_at = ${NOW} WHERE stripe_session_id = ? AND status = 'pending'`, obj.id);
        break;
      case "checkout.session.async_payment_failed":
        await run(env.DB, `UPDATE orders SET status = 'payment_failed', last_error = 'payment failed', updated_at = ${NOW} WHERE stripe_session_id = ? AND status = 'pending'`, obj.id);
        break;
      case "charge.refunded":
        await onRefund(env, obj);
        break;
      case "charge.dispute.created":
        await onDispute(env, obj);
        break;
    }
  } catch (e: any) {
    // Let Stripe retry: forget the event so the retry isn't treated as a duplicate.
    if (event.id) await forgetWebhook(env.DB, "stripe", event.id);
    console.error("stripe webhook", event.type, e);
    await logEvent(env.DB, "webhook.error", `Stripe ${event.type} failed: ${e.message}`, { event: event.id }, "webhook").catch(() => {});
    return new Response("error", { status: 500 });
  }
  return Response.json({ received: true });
}

async function markPaid(env: Env, session: any) {
  const orderId = session.metadata?.order_id ?? session.client_reference_id;
  const order = orderId ? await first(env.DB, "SELECT * FROM orders WHERE id = ?", orderId) : null;
  if (!order) {
    await logEvent(env.DB, "order.unknown_session", `Paid session ${session.id} has no matching order`, { session: session.id }, "webhook");
    return;
  }
  const shipping = session.collected_information?.shipping_details ?? session.shipping_details ?? null;
  const details = session.customer_details ?? {};
  const td = session.total_details ?? {};
  const shippingAddress = shipping ? { name: shipping.name, phone: details.phone ?? null, ...shipping.address } : null;
  const email = details.email ?? null;
  // Only the delivery that wins this transition carries on; replays and races stop here.
  const won = await transition(env.DB, order.id, ["pending", "cancelled"], "paid", {
    email,
    name: shipping?.name ?? details.name ?? null,
    shipping_address: shippingAddress ? JSON.stringify(shippingAddress) : null,
    total: session.amount_total ?? order.total,
    shipping_total: td.amount_shipping ?? session.shipping_cost?.amount_total ?? 0,
    tax_total: td.amount_tax ?? 0,
    discount_total: td.amount_discount ?? 0,
    stripe_payment_intent: session.payment_intent ?? null,
    shipping_rate: session.shipping_cost?.shipping_rate ?? null,
    livemode: session.livemode === false ? 0 : 1,
  });
  if (!won) return;
  if (email && session.livemode !== false) {
    const optIn = session.consent?.promotions === "opt_in" ? 1 : 0;
    await run(
      env.DB,
      `INSERT INTO customers (email, name, accepts_marketing, orders_count, total_spent, country, source, unsubscribe_token)
       VALUES (?, ?, ?, 1, ?, ?, 'checkout', ?)
       ON CONFLICT(email) DO UPDATE SET orders_count = orders_count + 1, total_spent = total_spent + excluded.total_spent,
         accepts_marketing = MAX(accepts_marketing, excluded.accepts_marketing), name = COALESCE(customers.name, excluded.name),
         unsubscribed_at = CASE WHEN excluded.accepts_marketing = 1 THEN NULL ELSE customers.unsubscribed_at END`,
      email,
      details.name ?? null,
      optIn,
      session.amount_total ?? 0,
      shippingAddress?.country ?? null,
      id("u"),
    );
  }
  const shop = await shopSettings(env);
  await logEvent(env.DB, "order.paid", `Order #${order.number} paid: ${formatMoney(session.amount_total ?? order.total, shop.currency, shop.locale)}`, { orderId: order.id }, "webhook");
  const paid = await first(env.DB, "SELECT * FROM orders WHERE id = ?", order.id);
  await sendOrderEmail(env, shop, paid, "confirmation").catch((e) => logEvent(env.DB, "email.error", String(e.message), { orderId: order.id }));
  await fulfilOrder(env, order.id);
}

/** Printful order statuses that can still be cancelled without being charged for production. */
const POD_CANCELLABLE = ["draft", "pending", "failed", "onhold", "inreview"];

async function onRefund(env: Env, charge: any) {
  const order = charge.payment_intent ? await first(env.DB, "SELECT * FROM orders WHERE stripe_payment_intent = ?", charge.payment_intent) : null;
  const amountText = `${fromMinor(charge.amount_refunded, charge.currency)} ${String(charge.currency).toUpperCase()}`;
  if (!order) {
    await logEvent(env.DB, "order.refunded", `Refund of ${amountText} for an unknown payment`, { payment_intent: charge.payment_intent }, "webhook");
    return;
  }
  // amount_refunded is cumulative, so this is idempotent.
  await run(env.DB, `UPDATE orders SET refunded_total = MAX(refunded_total, ?), updated_at = ${NOW} WHERE id = ?`, Number(charge.amount_refunded ?? 0), order.id);
  await logEvent(env.DB, "order.refunded", `Order #${order.number}: ${amountText} refunded in total`, { orderId: order.id, payment_intent: charge.payment_intent }, "webhook");
  if (Number(charge.amount_refunded) < Number(charge.amount)) return; // partial: keep fulfilling
  // Full refund. Already shipped: keep the shipping state; refunded_total nets it out of revenue.
  const won = await transition(env.DB, order.id, ["pending", "cancelled", "paid", "submitting", "failed", "on_hold", "fulfilling", "pod_cancelled"], "refunded");
  if (!won || !order.pod_order_id || order.status === "pod_cancelled") return;
  await cancelPodOrder(env, order, "the order was refunded in full");
}

/** Stop a Printful order if it hasn't gone into production; otherwise tell the owner. */
async function cancelPodOrder(env: Env, order: any, why: string) {
  const podId = order.pod_order_id;
  if (env.PRINTFUL_TOKEN && POD_CANCELLABLE.includes(order.pod_status ?? "")) {
    try {
      await new Printful(env.PRINTFUL_TOKEN, env.PRINTFUL_STORE_ID).cancelOrder(podId);
      await run(env.DB, "UPDATE orders SET pod_status = 'canceled' WHERE id = ?", order.id);
      await logEvent(env.DB, "order.pod_cancelled", `Printful order ${podId} for #${order.number} cancelled: ${why}`, { orderId: order.id });
      return;
    } catch (e: any) {
      await logEvent(env.DB, "order.pod_cancel_error", `Couldn't cancel Printful order ${podId}: ${e.message}`, { orderId: order.id });
    }
  }
  await alertOwner(env, `Order #${order.number}: check Printful order ${podId}`, `<p>${esc(why)}, but the Printful order (status ${esc(order.pod_status ?? "unknown")}) couldn't be cancelled automatically. Cancel it in Printful if it hasn't been made yet.</p>`);
}

async function onDispute(env: Env, dispute: any) {
  const order = dispute.payment_intent ? await first(env.DB, "SELECT * FROM orders WHERE stripe_payment_intent = ?", dispute.payment_intent) : null;
  const what = order ? `order #${order.number} (${order.status}${order.pod_status ? `, Printful ${order.pod_status}` : ""})` : `charge ${dispute.charge}`;
  await logEvent(env.DB, "order.dispute", `Chargeback opened on ${what}: ${dispute.reason}`, { orderId: order?.id, charge: dispute.charge, amount: dispute.amount }, "webhook");
  await alertOwner(
    env,
    `Chargeback opened${order ? ` on #${order.number}` : ""}`,
    `<p>A customer opened a dispute (${esc(dispute.reason)}) on ${esc(what)}. Respond in the Stripe dashboard.${order && !["shipped", "delivered"].includes(order.status) ? " It hasn't shipped: consider holding or cancelling the Printful order." : ""}</p>`,
  );
}

function recipientFor(order: any) {
  const a = parseJson<any>(order.shipping_address, {});
  return {
    name: a.name ?? order.name ?? "",
    address1: a.line1 ?? "",
    address2: a.line2 ?? undefined,
    city: a.city ?? "",
    state_code: a.state || undefined,
    country_code: a.country ?? order.shipping_country,
    zip: a.postal_code ?? "",
    email: order.email ?? undefined,
    phone: a.phone ?? undefined,
  };
}

const isMapped = (i: CartLine) => i.pod_provider === "printful" && !!i.pod_variant_id;

/** Lines snapshot their POD mapping at checkout; fill in any that were mapped since. */
async function refreshMappings(env: Env, order: any, items: CartLine[]): Promise<CartLine[]> {
  const missing = items.filter((i) => !isMapped(i));
  if (!missing.length) return items;
  const rows = await all(env.DB, `SELECT id, pod_provider, pod_variant_id, pod_files, pod_options FROM variants WHERE id IN (${missing.map(() => "?").join(",")})`, ...missing.map((i) => i.variant_id));
  let changed = false;
  const next = items.map((i) => {
    const v = !isMapped(i) && rows.find((r) => r.id === i.variant_id);
    if (!v || v.pod_provider !== "printful" || !v.pod_variant_id) return i;
    changed = true;
    return { ...i, pod_provider: v.pod_provider, pod_variant_id: v.pod_variant_id, pod_files: parseJson(v.pod_files, []), pod_options: parseJson(v.pod_options, []) };
  });
  if (changed) await run(env.DB, "UPDATE orders SET items = ? WHERE id = ?", JSON.stringify(next), order.id);
  return next;
}

/** Send a paid order to print-on-demand. Safe to call repeatedly and concurrently. */
export async function fulfilOrder(env: Env, orderId: string): Promise<{ ok: boolean; message: string }> {
  const order = await first(env.DB, "SELECT * FROM orders WHERE id = ?", orderId);
  if (!order) return { ok: false, message: "no such order" };
  if (order.pod_order_id) return { ok: true, message: `already sent (${order.pod_order_id})` };
  if (!FULFILLABLE.includes(order.status)) return { ok: false, message: `order is ${order.status}` };
  const items = await refreshMappings(env, order, parseJson(order.items, []));
  const podItems = items.filter(isMapped);
  if (podItems.length !== items.length) {
    await transition(env.DB, orderId, FULFILLABLE, "on_hold", { last_error: "Some items have no print-on-demand mapping; map them and retry, or fulfil manually." });
    if (order.status !== "on_hold") {
      await logEvent(env.DB, "order.on_hold", `Order #${order.number} needs manual fulfilment`, { orderId });
      await alertOwner(env, `Order #${order.number} needs manual fulfilment`, `<p>Some items aren't mapped to a print-on-demand product.</p>`);
    }
    return { ok: false, message: "manual fulfilment needed" };
  }
  if (!env.PRINTFUL_TOKEN) return { ok: false, message: "PRINTFUL_TOKEN not set" };
  // Claim the order. Anyone else (webhook replay, cron, agent) now sees 'submitting' and backs off.
  if (!(await transition(env.DB, orderId, FULFILLABLE, "submitting"))) return { ok: false, message: "already being sent to print-on-demand" };
  const pf = new Printful(env.PRINTFUL_TOKEN, env.PRINTFUL_STORE_ID);
  // Test-mode payments are never printed: they stay as Printful drafts, which cost nothing.
  const test = order.livemode === 0;
  const confirm = env.POD_AUTO_CONFIRM === "true" && !test;
  try {
    let pod: any = null;
    try {
      pod = await pf.getOrder(`@${order.id}`); // created on an earlier attempt that didn't record it?
    } catch (e) {
      if (!(e instanceof PrintfulError && e.status === 404)) throw e; // unknown: don't risk a duplicate
    }
    if (pod?.status === "canceled") throw new Error(`Printful order ${pod.id} for this order was cancelled; recreate it in Printful or contact the customer`);
    if (!pod) {
      const podLines: PodItem[] = await Promise.all(podItems.map(async (i) => ({
        variant_id: Number(i.pod_variant_id),
        quantity: i.quantity,
        name: `${i.title}${i.variant_title !== "Default" ? ` – ${i.variant_title}` : ""}`,
        retail_price: fromMinor(i.price, order.currency),
        files: await resolvePodFiles(env, baseUrl(env), i.pod_files),
        options: i.pod_options?.length ? i.pod_options : undefined,
        external_id: i.variant_id,
      })));
      pod = await pf.createOrder(
        {
          external_id: order.id,
          shipping: "STANDARD",
          recipient: recipientFor(order),
          items: podLines,
          retail_costs: { currency: order.currency, subtotal: fromMinor(order.subtotal, order.currency), shipping: fromMinor(order.shipping_total, order.currency), tax: fromMinor(order.tax_total, order.currency) },
        },
        confirm,
      );
    }
    const cost = pod?.costs?.total != null ? Math.round(Number(pod.costs.total) * 100) : null;
    const podStatus = pod.status ?? (confirm ? "pending" : "draft");
    // Always record the POD order, even if the order was refunded/cancelled while we were submitting.
    await run(
      env.DB,
      `UPDATE orders SET status = CASE WHEN status = 'submitting' THEN 'fulfilling' ELSE status END, pod_provider = 'printful', pod_order_id = ?, pod_status = ?, pod_cost = ?, last_error = NULL, updated_at = ${NOW} WHERE id = ?`,
      String(pod.id),
      podStatus,
      cost,
      orderId,
    );
    await logEvent(env.DB, "order.sent_to_pod", `Order #${order.number} sent to Printful (${podStatus})${test ? ": test order, kept as a draft. Delete it in Printful when you're done." : ""}`, { orderId, podOrderId: pod.id, cost, test });
    const now = await first(env.DB, "SELECT * FROM orders WHERE id = ?", orderId);
    if (now.status !== "fulfilling") {
      await cancelPodOrder(env, now, `the order became ${now.status} while it was being sent to Printful`);
      return { ok: false, message: `order became ${now.status} during submission` };
    }
    if (!confirm && !test) {
      await alertOwner(env, `Order #${order.number} is waiting as a Printful draft`, `<p>Auto-confirm is off, so Printful won't print it until you (or the agent, with approval) confirm draft ${esc(pod.id)}.</p>`);
    }
    return { ok: true, message: `sent to Printful as ${pod.id}` };
  } catch (e: any) {
    const attempts = (order.fulfil_attempts ?? 0) + 1;
    const giveUp = attempts >= 5;
    await run(env.DB, `UPDATE orders SET fulfil_attempts = ?, last_error = ?, status = ?, updated_at = ${NOW} WHERE id = ? AND status = 'submitting'`, attempts, String(e.message), giveUp ? "failed" : "paid", orderId);
    await logEvent(env.DB, "order.pod_error", `Printful rejected order #${order.number}: ${e.message}`, { orderId, attempts });
    if (giveUp) await alertOwner(env, `Order #${order.number} could not be fulfilled`, `<p>${esc(e.message)}</p>`);
    return { ok: false, message: e.message };
  }
}

/** Record shipments; move to shipped once; email the customer about each new tracking number. */
async function markShipped(env: Env, order: any, shipments: any[], podStatus: string | null) {
  const tracking = parseJson<any[]>(order.tracking, []);
  const fresh = shipments.filter((s) => s.tracking_number && !tracking.some((t) => t.number === s.tracking_number));
  for (const s of fresh) tracking.push({ carrier: s.carrier, service: s.service, number: s.tracking_number, url: s.tracking_url });
  await run(env.DB, "UPDATE orders SET pod_status = COALESCE(?, pod_status), tracking = ? WHERE id = ?", podStatus, JSON.stringify(tracking), order.id);
  const won = await transition(env.DB, order.id, ["fulfilling", "submitting", "on_hold", "failed", "paid"], "shipped");
  if (won) await logEvent(env.DB, "order.shipped", `Order #${order.number} shipped via ${fresh[0]?.carrier ?? "carrier"}`, { orderId: order.id, tracking: fresh.map((s) => s.tracking_number) }, "webhook");
  if (fresh.length) {
    const shop = await shopSettings(env);
    await sendOrderEmail(env, shop, { ...order, tracking: JSON.stringify(tracking) }, "shipped").catch((e) => logEvent(env.DB, "email.error", String(e.message), { orderId: order.id }));
  }
}

/** Printful webhooks. Printful v1 doesn't sign webhooks, so the URL carries a secret. */
export async function handlePrintfulWebhook(env: Env, req: Request, secret: string): Promise<Response> {
  if (!env.PRINTFUL_WEBHOOK_SECRET || !timingSafe(secret, env.PRINTFUL_WEBHOOK_SECRET)) return new Response("nope", { status: 404 });
  const ev: any = await req.json().catch(() => null);
  const ext = ev?.data?.order?.external_id;
  if (!ext) return Response.json({ ignored: true });
  const order = await first(env.DB, "SELECT * FROM orders WHERE id = ?", ext);
  if (!order) return Response.json({ ignored: true });
  // v1 events have no id; type + order + timestamp (+ shipment) identifies a delivery.
  const eventId = ev.created ? `${ev.type}:${ext}:${ev.created}:${ev.data?.shipment?.id ?? ""}` : null;
  if (eventId && !(await claimWebhook(env.DB, "printful", eventId))) return Response.json({ ok: true, duplicate: true });
  const podStatus = ev.data.order.status ?? null;
  const reason = ev.data.reason ?? ev.type;
  try {
    switch (ev.type) {
      case "package_shipped":
        await markShipped(env, order, [ev.data.shipment ?? {}], podStatus);
        break;
      case "order_failed":
        if (await transition(env.DB, order.id, ["fulfilling", "submitting", "on_hold"], "failed", { pod_status: podStatus, last_error: reason })) {
          await logEvent(env.DB, "order.failed", `Printful: order #${order.number} failed: ${reason}`, { orderId: order.id }, "webhook");
          await alertOwner(env, `Order #${order.number}: Printful order failed`, `<p>${esc(reason)}</p><p>Fix it in Printful (order ${esc(order.pod_order_id)}) and resubmit there.</p>`);
        }
        break;
      case "order_canceled":
        if (await transition(env.DB, order.id, ["fulfilling", "submitting", "on_hold", "failed"], "pod_cancelled", { pod_status: podStatus, last_error: reason })) {
          await logEvent(env.DB, "order.pod_cancelled", `Printful: order #${order.number} cancelled: ${reason}`, { orderId: order.id }, "webhook");
          await alertOwner(env, `Order #${order.number}: Printful order cancelled`, `<p>${esc(reason)}</p><p>The customer has paid. Refund them or recreate the order.</p>`);
        } else await run(env.DB, "UPDATE orders SET pod_status = ? WHERE id = ?", podStatus, order.id);
        break;
      case "order_put_hold":
        if (await transition(env.DB, order.id, ["fulfilling"], "on_hold", { pod_status: podStatus, last_error: reason })) {
          await logEvent(env.DB, "order.on_hold", `Printful: order #${order.number} on hold: ${reason}`, { orderId: order.id }, "webhook");
          await alertOwner(env, `Order #${order.number}: Printful put it on hold`, `<p>${esc(reason)}</p>`);
        }
        break;
      case "order_remove_hold":
        await transition(env.DB, order.id, ["on_hold"], "fulfilling", { pod_status: podStatus, last_error: null });
        break;
      default:
        if (podStatus) await run(env.DB, "UPDATE orders SET pod_status = ? WHERE id = ?", podStatus, order.id);
    }
  } catch (e: any) {
    if (eventId) await forgetWebhook(env.DB, "printful", eventId);
    console.error("printful webhook", ev.type, e);
    return new Response("error", { status: 500 });
  }
  return Response.json({ ok: true });
}

/** Safety net (every 30 min): retry fulfilment, expire abandoned checkouts, catch missed webhooks. */
export async function cron(env: Env) {
  // A worker that died mid-submission leaves 'submitting' behind; fulfilOrder checks Printful
  // for an existing order by external id before creating one, so handing it back is safe.
  await run(env.DB, `UPDATE orders SET status = 'paid', updated_at = ${NOW} WHERE status = 'submitting' AND updated_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-10 minutes')`);
  const retry = await all(env.DB, "SELECT id FROM orders WHERE status = 'paid' AND pod_order_id IS NULL AND fulfil_attempts < 5 AND updated_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-2 minutes') LIMIT 20");
  for (const o of retry) await fulfilOrder(env, o.id);
  await run(env.DB, `UPDATE orders SET status = 'cancelled', updated_at = ${NOW} WHERE status = 'pending' AND created_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-2 days')`);
  if (env.PRINTFUL_TOKEN) {
    const pf = new Printful(env.PRINTFUL_TOKEN, env.PRINTFUL_STORE_ID);
    const open = await all(env.DB, "SELECT * FROM orders WHERE status = 'fulfilling' AND pod_order_id IS NOT NULL ORDER BY updated_at LIMIT 50");
    for (const o of open) {
      try {
        const pod = await pf.getOrder(o.pod_order_id);
        if (pod.status !== o.pod_status) await run(env.DB, "UPDATE orders SET pod_status = ? WHERE id = ?", pod.status, o.id);
        if (pod.shipments?.length && (pod.status === "fulfilled" || pod.status === "partial")) await markShipped(env, o, pod.shipments, pod.status);
        else if (pod.status === "canceled" && (await transition(env.DB, o.id, ["fulfilling"], "pod_cancelled", { pod_status: "canceled" }))) {
          await alertOwner(env, `Order #${o.number}: Printful order cancelled`, `<p>The customer has paid. Refund them or recreate the order.</p>`);
        }
      } catch (e: any) {
        console.error("printful sync", o.id, e?.message);
      }
    }
  }
  try {
    await healthAlert(env, await healthChecks(env), (subject, html) => alertOwner(env, subject, html));
  } catch (e: any) {
    console.error("health sweep", e?.message);
  }
}

export async function alertOwner(env: Env, subject: string, html: string) {
  if (!env.RESEND_API_KEY || !env.OWNER_EMAIL || !env.EMAIL_FROM) {
    console.warn("owner alert not sent (email not configured):", subject);
    return;
  }
  await sendEmail(env.RESEND_API_KEY, env.EMAIL_FROM, { to: env.OWNER_EMAIL, subject: `[${env.SHOP_NAME ?? "Shopa"}] ${subject}`, html }).catch((e) => console.error("owner alert failed:", subject, e?.message));
}

export async function sendOrderEmail(env: Env, shop: ShopSettings, order: any, kind: "confirmation" | "shipped") {
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM || !order?.email) return;
  const items: CartLine[] = parseJson(order.items, []);
  const money = (m: number) => formatMoney(m, order.currency, shop.locale);
  const rows = items
    .map((i) => `<tr><td style="padding:6px 0">${esc(i.title)}${i.variant_title !== "Default" ? ` <span style="color:#777">${esc(i.variant_title)}</span>` : ""} × ${i.quantity}</td><td align="right">${money(i.price * i.quantity)}</td></tr>`)
    .join("");
  const tracking = parseJson<any[]>(order.tracking, []);
  const intro =
    kind === "confirmation"
      ? `<p>Thanks for your order! Everything is printed to order, so it'll be made just for you and shipped in a few days. We'll email tracking when it's on its way.</p>`
      : `<p>Your order is on its way.</p>${tracking.map((t) => `<p><a href="${esc(t.url)}">Track with ${esc(t.carrier ?? "carrier")}: ${esc(t.number)}</a></p>`).join("")}`;
  const html = `<div style="font-family:system-ui,sans-serif;max-width:560px;margin:auto;color:#111">
<h2>${esc(shop.name)}: order #${order.number}</h2>${intro}
<table width="100%" style="border-collapse:collapse">${rows}
<tr><td style="padding-top:12px;color:#777">Shipping</td><td align="right" style="padding-top:12px">${money(order.shipping_total)}</td></tr>
<tr><td><b>Total</b></td><td align="right"><b>${money(order.total)}</b></td></tr></table>
<p style="color:#777;font-size:13px">Questions? Just reply to this email.</p></div>`;
  await sendEmail(env.RESEND_API_KEY, env.EMAIL_FROM, {
    to: order.email,
    subject: kind === "confirmation" ? `Order #${order.number} confirmed` : `Order #${order.number} has shipped`,
    html,
    replyTo: env.OWNER_EMAIL,
  });
}
