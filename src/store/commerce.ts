// Money path: cart -> Stripe Checkout -> paid order -> print-on-demand -> shipped.
// Deterministic code, no AI in the loop, so a sale never waits on a model.
import { Stripe, timingSafeEqual as timingSafe, verifyStripeWebhook } from "../lib/stripe.ts";
import { Printful, type PodItem } from "../lib/printful.ts";
import { sendEmail } from "../lib/email.ts";
import { esc, formatMoney, fromMinor, id, parseJson } from "../lib/util.ts";
import { all, first, logEvent, ratesForCountry, run, shopSettings, type ShopSettings } from "./db.ts";
import type { Env } from "./env.ts";
import { mediaUrl } from "./render.ts";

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
  const rates = ratesForCountry(shop.shipping, country);
  if (!rates.length) return { error: `Sorry, we don't ship to ${country} yet.` };
  const subtotal = lines.reduce((s, l) => s + l.price * l.quantity, 0);
  const base = baseUrl(env, req);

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
  const stripe = new Stripe(env.STRIPE_SECRET_KEY);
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
        shipping_options: rates.slice(0, 5).map((r) => ({
          shipping_rate_data: {
            type: "fixed_amount",
            display_name: r.name,
            fixed_amount: { amount: r.free_over != null && subtotal >= r.free_over ? 0 : r.amount, currency: cur },
            tax_behavior: shop.automaticTax ? "inclusive" : undefined,
            delivery_estimate:
              r.min_days && r.max_days
                ? { minimum: { unit: "business_day", value: r.min_days }, maximum: { unit: "business_day", value: r.max_days } }
                : undefined,
          },
        })),
        phone_number_collection: { enabled: true },
        allow_promotion_codes: true,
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
    await run(env.DB, "UPDATE orders SET status = 'failed', last_error = ? WHERE id = ?", String(e.message), orderId);
    await logEvent(env.DB, "checkout.error", `Stripe checkout failed: ${e.message}`, { orderId });
    return { error: "Checkout is unavailable right now. Please try again shortly." };
  }
}

/** Stripe webhook. Idempotent: replays never double-charge or double-fulfil. */
export async function handleStripeWebhook(env: Env, req: Request): Promise<Response> {
  if (!env.STRIPE_WEBHOOK_SECRET) return new Response("not configured", { status: 503 });
  const payload = await req.text();
  let event: any;
  try {
    event = await verifyStripeWebhook(payload, req.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET);
  } catch (e: any) {
    return new Response(`bad signature: ${e.message}`, { status: 400 });
  }
  const obj = event.data?.object ?? {};
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      if (obj.payment_status === "paid" || obj.payment_status === "no_payment_required") await markPaid(env, obj);
      break;
    case "checkout.session.expired":
      await run(env.DB, "UPDATE orders SET status = 'cancelled', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE stripe_session_id = ? AND status = 'pending'", obj.id);
      break;
    case "checkout.session.async_payment_failed":
      await run(env.DB, "UPDATE orders SET status = 'failed', last_error = 'payment failed' WHERE stripe_session_id = ? AND status = 'pending'", obj.id);
      break;
    case "charge.refunded": {
      const full = obj.amount_refunded >= obj.amount;
      await run(
        env.DB,
        `UPDATE orders SET status = CASE WHEN ? THEN 'refunded' ELSE status END, notes = COALESCE(notes,'') || ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE stripe_payment_intent = ?`,
        full ? 1 : 0,
        `\nRefunded ${obj.amount_refunded} (${obj.currency})`,
        obj.payment_intent,
      );
      await logEvent(env.DB, "order.refunded", `Refund of ${fromMinor(obj.amount_refunded, obj.currency)} ${String(obj.currency).toUpperCase()}`, { payment_intent: obj.payment_intent }, "webhook");
      break;
    }
    case "charge.dispute.created":
      await logEvent(env.DB, "order.dispute", `Chargeback opened: ${obj.reason}`, { charge: obj.charge, amount: obj.amount }, "webhook");
      await alertOwner(env, "Chargeback opened", `<p>A customer opened a dispute (${esc(obj.reason)}). Respond in the Stripe dashboard.</p>`);
      break;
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
  if (order.status !== "pending" && order.status !== "failed" && order.status !== "cancelled") return; // already handled
  const shipping = session.collected_information?.shipping_details ?? session.shipping_details ?? null;
  const details = session.customer_details ?? {};
  const td = session.total_details ?? {};
  const shippingAddress = shipping ? { name: shipping.name, phone: details.phone ?? null, ...shipping.address } : null;
  const email = details.email ?? null;
  await run(
    env.DB,
    `UPDATE orders SET status = 'paid', email = ?, name = ?, shipping_address = ?, total = ?, shipping_total = ?, tax_total = ?, discount_total = ?,
       stripe_payment_intent = ?, shipping_rate = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`,
    email,
    shipping?.name ?? details.name ?? null,
    shippingAddress ? JSON.stringify(shippingAddress) : null,
    session.amount_total ?? order.total,
    td.amount_shipping ?? session.shipping_cost?.amount_total ?? 0,
    td.amount_tax ?? 0,
    td.amount_discount ?? 0,
    session.payment_intent ?? null,
    session.shipping_cost?.shipping_rate ?? null,
    order.id,
  );
  if (email) {
    const optIn = session.consent?.promotions === "opt_in" ? 1 : 0;
    await run(
      env.DB,
      `INSERT INTO customers (email, name, accepts_marketing, orders_count, total_spent, country, source, unsubscribe_token)
       VALUES (?, ?, ?, 1, ?, ?, 'checkout', ?)
       ON CONFLICT(email) DO UPDATE SET orders_count = orders_count + 1, total_spent = total_spent + excluded.total_spent,
         accepts_marketing = MAX(accepts_marketing, excluded.accepts_marketing), name = COALESCE(customers.name, excluded.name)`,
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

/** Send a paid order to print-on-demand. Safe to call repeatedly. */
export async function fulfilOrder(env: Env, orderId: string): Promise<{ ok: boolean; message: string }> {
  const order = await first(env.DB, "SELECT * FROM orders WHERE id = ?", orderId);
  if (!order) return { ok: false, message: "no such order" };
  if (order.pod_order_id) return { ok: true, message: `already sent (${order.pod_order_id})` };
  if (order.status !== "paid" && order.status !== "failed") return { ok: false, message: `order is ${order.status}` };
  const items: CartLine[] = parseJson(order.items, []);
  const podItems = items.filter((i) => i.pod_provider === "printful" && i.pod_variant_id);
  if (podItems.length !== items.length) {
    await run(env.DB, "UPDATE orders SET status = 'on_hold', last_error = ? WHERE id = ?", "Some items have no print-on-demand mapping; fulfil manually.", orderId);
    await logEvent(env.DB, "order.on_hold", `Order #${order.number} needs manual fulfilment`, { orderId });
    await alertOwner(env, `Order #${order.number} needs manual fulfilment`, `<p>Some items aren't mapped to a print-on-demand product.</p>`);
    return { ok: false, message: "manual fulfilment needed" };
  }
  if (!env.PRINTFUL_TOKEN) return { ok: false, message: "PRINTFUL_TOKEN not set" };
  const pf = new Printful(env.PRINTFUL_TOKEN, env.PRINTFUL_STORE_ID);
  const confirm = env.POD_AUTO_CONFIRM === "true";
  try {
    let pod: any = null;
    try {
      pod = await pf.getOrder(`@${order.id}`); // created on an earlier attempt?
    } catch {}
    if (!pod) {
      const podLines: PodItem[] = podItems.map((i) => ({
        variant_id: Number(i.pod_variant_id),
        quantity: i.quantity,
        name: `${i.title}${i.variant_title !== "Default" ? ` – ${i.variant_title}` : ""}`,
        retail_price: fromMinor(i.price, order.currency),
        files: i.pod_files,
        options: i.pod_options?.length ? i.pod_options : undefined,
        external_id: i.variant_id,
      }));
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
    await run(
      env.DB,
      `UPDATE orders SET status = 'fulfilling', pod_provider = 'printful', pod_order_id = ?, pod_status = ?, pod_cost = ?, last_error = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`,
      String(pod.id),
      pod.status ?? (confirm ? "pending" : "draft"),
      cost,
      orderId,
    );
    await logEvent(env.DB, "order.sent_to_pod", `Order #${order.number} sent to Printful (${pod.status ?? (confirm ? "pending" : "draft")})`, { orderId, podOrderId: pod.id, cost });
    if (!confirm) {
      await alertOwner(env, `Order #${order.number} is waiting as a Printful draft`, `<p>Auto-confirm is off, so Printful won't print it until you (or the agent, with approval) confirm draft ${esc(pod.id)}.</p>`);
    }
    return { ok: true, message: `sent to Printful as ${pod.id}` };
  } catch (e: any) {
    const attempts = (order.fulfil_attempts ?? 0) + 1;
    const giveUp = attempts >= 5;
    await run(env.DB, "UPDATE orders SET fulfil_attempts = ?, last_error = ?, status = ? WHERE id = ?", attempts, String(e.message), giveUp ? "failed" : "paid", orderId);
    await logEvent(env.DB, "order.pod_error", `Printful rejected order #${order.number}: ${e.message}`, { orderId, attempts });
    if (giveUp) await alertOwner(env, `Order #${order.number} could not be fulfilled`, `<p>${esc(e.message)}</p>`);
    return { ok: false, message: e.message };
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
  const podStatus = ev.data.order.status ?? null;
  switch (ev.type) {
    case "package_shipped": {
      const s = ev.data.shipment ?? {};
      const tracking = parseJson<any[]>(order.tracking, []);
      if (!tracking.some((t) => t.number === s.tracking_number)) tracking.push({ carrier: s.carrier, service: s.service, number: s.tracking_number, url: s.tracking_url });
      await run(env.DB, "UPDATE orders SET status = 'shipped', pod_status = ?, tracking = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?", podStatus, JSON.stringify(tracking), order.id);
      await logEvent(env.DB, "order.shipped", `Order #${order.number} shipped via ${s.carrier ?? "carrier"}`, { orderId: order.id, tracking: s.tracking_number }, "webhook");
      const shop = await shopSettings(env);
      await sendOrderEmail(env, shop, { ...order, tracking: JSON.stringify(tracking) }, "shipped").catch(() => {});
      break;
    }
    case "order_failed":
    case "order_canceled":
    case "order_put_hold": {
      const status = ev.type === "order_put_hold" ? "on_hold" : "failed";
      const reason = ev.data.reason ?? ev.type;
      await run(env.DB, "UPDATE orders SET status = ?, pod_status = ?, last_error = ? WHERE id = ?", status, podStatus, reason, order.id);
      await logEvent(env.DB, `order.${status}`, `Printful: order #${order.number} ${ev.type.replace("order_", "")}: ${reason}`, { orderId: order.id }, "webhook");
      await alertOwner(env, `Order #${order.number}: ${ev.type}`, `<p>${esc(reason)}</p>`);
      break;
    }
    default:
      if (podStatus) await run(env.DB, "UPDATE orders SET pod_status = ? WHERE id = ?", podStatus, order.id);
  }
  return Response.json({ ok: true });
}

/** Hourly safety net: retry fulfilment, expire abandoned checkouts, catch missed webhooks. */
export async function cron(env: Env) {
  const retry = await all(env.DB, "SELECT id FROM orders WHERE status = 'paid' AND pod_order_id IS NULL AND fulfil_attempts < 5 AND updated_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-2 minutes') LIMIT 20");
  for (const o of retry) await fulfilOrder(env, o.id);
  await run(env.DB, "UPDATE orders SET status = 'cancelled' WHERE status = 'pending' AND created_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-2 days')");
  if (env.PRINTFUL_TOKEN) {
    const pf = new Printful(env.PRINTFUL_TOKEN, env.PRINTFUL_STORE_ID);
    const open = await all(env.DB, "SELECT id, pod_order_id, pod_status FROM orders WHERE status = 'fulfilling' AND pod_order_id IS NOT NULL LIMIT 50");
    for (const o of open) {
      try {
        const pod = await pf.getOrder(o.pod_order_id);
        if (pod.status !== o.pod_status) await run(env.DB, "UPDATE orders SET pod_status = ? WHERE id = ?", pod.status, o.id);
        if (pod.status === "fulfilled" && pod.shipments?.length) {
          const tracking = pod.shipments.map((s: any) => ({ carrier: s.carrier, service: s.service, number: s.tracking_number, url: s.tracking_url }));
          await run(env.DB, "UPDATE orders SET status = 'shipped', tracking = ? WHERE id = ? AND status = 'fulfilling'", JSON.stringify(tracking), o.id);
        }
      } catch {}
    }
  }
}

export async function alertOwner(env: Env, subject: string, html: string) {
  if (!env.RESEND_API_KEY || !env.OWNER_EMAIL || !env.EMAIL_FROM) return;
  await sendEmail(env.RESEND_API_KEY, env.EMAIL_FROM, { to: env.OWNER_EMAIL, subject: `[${env.SHOP_NAME ?? "Shopa"}] ${subject}`, html }).catch(() => {});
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
