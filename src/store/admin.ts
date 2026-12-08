// Admin JSON API (used by the agent harness) and a small owner dashboard at /admin.
import { Stripe, timingSafeEqual } from "../lib/stripe.ts";
import { safeFetch } from "../lib/safe-fetch.ts";
import { isShippableCountry } from "../lib/countries.ts";
import { Printful } from "../lib/printful.ts";
import { esc, formatMoney, id, parseJson, safeUrl, sanitizeHtml, slugify } from "../lib/util.ts";
import { all, cleanSizeGuide, first, getSetting, loadProduct, loadProducts, logEvent, run, setSetting, shopSettings } from "./db.ts";
import type { Env } from "./env.ts";
import { fulfilOrder } from "./commerce.ts";
import { healthChecks } from "./health.ts";
import { MANUAL_TRANSITIONS, REVENUE_STATUSES, transition, type OrderStatus } from "./orders.ts";

// Revenue counts every order the customer has paid for, net of refunds (refunded ones net to ~0).
const REVENUE_SQL = [...REVENUE_STATUSES, "refunded"].map((s) => `'${s}'`).join(",");

const json = (data: unknown, status = 200) => Response.json(data, { status });
const now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

/**
 * Who is calling. The owner (ADMIN_TOKEN, also the dashboard cookie) can do anything.
 * The agent (AGENT_TOKEN) can run the shop but can't approve its own requests, and money
 * endpoints need an owner-approved request it has claimed (see approvalFor).
 */
export type Role = "owner" | "agent";
export function authRole(env: Env, req: Request): Role | null {
  const auth = req.headers.get("authorization") ?? "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : null;
  if (bearer && env.ADMIN_TOKEN && timingSafeEqual(bearer, env.ADMIN_TOKEN)) return "owner";
  if (bearer && env.AGENT_TOKEN && timingSafeEqual(bearer, env.AGENT_TOKEN)) return "agent";
  const cookie = /(?:^|;\s*)shopa_admin=([^;]+)/.exec(req.headers.get("cookie") ?? "")?.[1];
  if (cookie && env.ADMIN_TOKEN && timingSafeEqual(decodeURIComponent(cookie), env.ADMIN_TOKEN)) return "owner";
  return null;
}
export function isAdmin(env: Env, req: Request): boolean {
  return authRole(env, req) === "owner";
}

/** Settings that change what customers are charged. */
const MONEY_SETTINGS = ["shipping", "automaticTax", "currency"];

/**
 * The agent may only call a money endpoint while executing an approval the owner granted for
 * exactly this action. The harness sends the approval id it claimed in X-Shopa-Approval.
 */
async function approvalFor(db: Env["DB"], role: Role, req: Request, tool: string, matches: (args: any) => boolean): Promise<{ id?: string; error?: Response }> {
  if (role === "owner") return {};
  const aid = req.headers.get("x-shopa-approval");
  const a = aid ? await first(db, "SELECT * FROM approvals WHERE id = ?", aid) : null;
  if (!a || a.status !== "executing" || a.tool !== tool || !matches(parseJson(a.args, {}))) {
    return { error: json({ error: `${tool} needs the owner's approval: request it through the approval queue` }, 403) };
  }
  return { id: a.id };
}
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const PRODUCT_FIELDS = ["handle", "title", "description_html", "product_type", "vendor", "status", "seo_title", "seo_description", "source", "position"] as const;

function shipCountries(raw: unknown): string | null {
  if (raw == null) return null;
  const list = (Array.isArray(raw) ? raw : []).map((c) => String(c).toUpperCase()).filter(isShippableCountry);
  if (!list.length) throw new Error("ship_countries must list ISO country codes we can ship to (or be null for everywhere)");
  return JSON.stringify([...new Set(list)]);
}

export async function upsertProduct(env: Env, body: any) {
  const db = env.DB;
  const existing = body.id ? await first(db, "SELECT * FROM products WHERE id = ?", body.id) : body.handle ? await first(db, "SELECT * FROM products WHERE handle = ?", body.handle) : null;
  const pid = existing?.id ?? body.id ?? id("p");
  const handle = body.handle ?? existing?.handle ?? slugify(body.title ?? pid);
  if (body.description_html != null) body.description_html = sanitizeHtml(body.description_html);
  if (!existing) {
    if (!body.title) throw new Error("title is required");
    await run(
      db,
      `INSERT INTO products (id, handle, title, description_html, product_type, vendor, tags, options, status, seo_title, seo_description, source, position, size_guide)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      pid,
      handle,
      body.title,
      body.description_html ?? "",
      body.product_type ?? "",
      body.vendor ?? "",
      JSON.stringify(body.tags ?? []),
      JSON.stringify(body.options ?? []),
      body.status ?? "draft",
      body.seo_title ?? null,
      body.seo_description ?? null,
      body.source ?? null,
      body.position ?? 0,
      body.size_guide ? JSON.stringify(cleanSizeGuide(body.size_guide)) : null,
    );
  } else {
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const f of PRODUCT_FIELDS) if (body[f] !== undefined && f !== "handle") (sets.push(`${f} = ?`), vals.push(body[f]));
    if (body.handle && body.handle !== existing.handle) (sets.push("handle = ?"), vals.push(body.handle));
    if (body.tags) (sets.push("tags = ?"), vals.push(JSON.stringify(body.tags)));
    if (body.options) (sets.push("options = ?"), vals.push(JSON.stringify(body.options)));
    if (body.size_guide !== undefined) (sets.push("size_guide = ?"), vals.push(body.size_guide === null ? null : JSON.stringify(cleanSizeGuide(body.size_guide))));
    if (sets.length) await run(db, `UPDATE products SET ${sets.join(", ")}, updated_at = ${now} WHERE id = ?`, ...vals, pid);
    if (body.handle && body.handle !== existing.handle) {
      await run(db, "INSERT OR REPLACE INTO redirects (from_path, to_path) VALUES (?, ?)", `/products/${existing.handle}`, `/products/${body.handle}`);
    }
  }
  if (Array.isArray(body.variants)) {
    const current = await all(db, "SELECT * FROM variants WHERE product_id = ?", pid);
    const keep = new Set<string>();
    for (const [i, v] of body.variants.entries()) {
      const match =
        current.find((c) => v.id && c.id === v.id) ??
        current.find((c) => v.source && c.source === v.source) ??
        current.find((c) => !keep.has(c.id) && c.option1 === (v.option1 ?? null) && c.option2 === (v.option2 ?? null) && c.option3 === (v.option3 ?? null));
      const vid = match?.id ?? v.id ?? id("v");
      keep.add(vid);
      const title = v.title ?? ([v.option1, v.option2, v.option3].filter(Boolean).join(" / ") || "Default");
      const row = [
        title,
        v.sku ?? match?.sku ?? null,
        v.price ?? match?.price,
        v.compare_at_price !== undefined ? v.compare_at_price : (match?.compare_at_price ?? null),
        v.option1 ?? null,
        v.option2 ?? null,
        v.option3 ?? null,
        v.position ?? i,
        v.available === undefined ? (match?.available ?? 1) : v.available ? 1 : 0,
        v.weight_grams ?? match?.weight_grams ?? null,
        v.image_id !== undefined ? v.image_id : (match?.image_id ?? null),
        v.pod_provider !== undefined ? v.pod_provider : (match?.pod_provider ?? null),
        v.pod_variant_id !== undefined ? (v.pod_variant_id == null ? null : String(v.pod_variant_id)) : (match?.pod_variant_id ?? null),
        v.pod_files ? JSON.stringify(v.pod_files) : (match?.pod_files ?? "[]"),
        v.pod_options ? JSON.stringify(v.pod_options) : (match?.pod_options ?? "[]"),
        v.source ?? match?.source ?? null,
        v.ship_countries !== undefined ? shipCountries(v.ship_countries) : (match?.ship_countries ?? null),
      ];
      if (row[2] == null) throw new Error(`variant ${title} needs a price (minor units)`);
      if (match) {
        await run(
          db,
          `UPDATE variants SET title=?, sku=?, price=?, compare_at_price=?, option1=?, option2=?, option3=?, position=?, available=?, weight_grams=?, image_id=?, pod_provider=?, pod_variant_id=?, pod_files=?, pod_options=?, source=?, ship_countries=? WHERE id = ?`,
          ...row,
          vid,
        );
      } else {
        await run(
          db,
          `INSERT INTO variants (title, sku, price, compare_at_price, option1, option2, option3, position, available, weight_grams, image_id, pod_provider, pod_variant_id, pod_files, pod_options, source, ship_countries, id, product_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ...row,
          vid,
          pid,
        );
      }
    }
    for (const c of current) if (!keep.has(c.id)) await run(db, "DELETE FROM variants WHERE id = ?", c.id);
  }
  return loadProduct(db, pid, true);
}

const MEDIA_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/svg+xml", "application/pdf", "video/mp4", "video/webm"]);
const MAX_MEDIA_BYTES = 50e6;

async function putMedia(env: Env, key: string, body: ArrayBuffer, contentType: string) {
  const safe = key.replace(/\.\.+/g, ".").replace(/^\/+/, "");
  await env.MEDIA.put(safe, body, { httpMetadata: { contentType, cacheControl: "public, max-age=31536000, immutable" } });
  return safe;
}

export async function fetchToMedia(env: Env, url: string, key?: string) {
  if (!/^https:\/\//i.test(String(url ?? ""))) throw new Error("media can only be fetched from https URLs");
  const res = await safeFetch(url, { maxBytes: MAX_MEDIA_BYTES });
  if (!res.ok) throw new Error(`fetch ${url}: ${res.status}`);
  const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!MEDIA_TYPES.has(type)) throw new Error(`fetch ${url}: unsupported content type "${type}" (images, PDF or video only)`);
  const size = Number(res.headers.get("content-length") ?? 0);
  if (size > MAX_MEDIA_BYTES) throw new Error(`fetch ${url}: ${size} bytes is over the ${MAX_MEDIA_BYTES / 1e6} MB limit`);
  const ext = type.includes("png") ? "png" : type.includes("webp") ? "webp" : type.includes("gif") ? "gif" : type.includes("svg") ? "svg" : type.includes("pdf") ? "pdf" : "jpg";
  const k = key ?? `uploads/${id("m")}.${ext}`;
  return { key: await putMedia(env, k, await res.arrayBuffer(), type), contentType: type };
}

/** URLs in shop settings end up in hrefs/srcs on every page. */
function unsafeShopUrls(shop: any): string[] {
  const bad: string[] = [];
  const check = (u: unknown, kind: "link" | "image" = "link") => {
    if (u != null && u !== "" && safeUrl(u, kind) == null) bad.push(String(u));
  };
  for (const n of [...(shop?.nav ?? []), ...(shop?.footerNav ?? [])]) check(n?.url);
  for (const v of Object.values(shop?.social ?? {})) check(v);
  check(shop?.home?.heroImage, "image");
  return bad;
}

/** Collections resolve by rule so the agent can make "new arrivals" etc. without listing ids. */
export async function collectionProducts(env: Env, c: any) {
  const rule = parseJson<any>(c?.rule, {});
  const products = await loadProducts(env.DB);
  if (!c || c.handle === "all") return products;
  return products.filter((p) => {
    if (rule.product_ids?.length) return rule.product_ids.includes(p.id) || rule.product_ids.includes(p.handle);
    const tagOk = !rule.tags?.length || rule.tags.some((t: string) => p.tags.map((x) => x.toLowerCase()).includes(String(t).toLowerCase()));
    const typeOk = !rule.types?.length || rule.types.some((t: string) => p.product_type.toLowerCase() === String(t).toLowerCase());
    return tagOk && typeOk;
  });
}

export async function adminApi(env: Env, req: Request, path: string, role: Role = "owner"): Promise<Response> {
  const db = env.DB;
  const url = new URL(req.url);
  const m = req.method;
  const seg = path.split("/").filter(Boolean); // after /api/admin
  const body = m === "POST" || m === "PATCH" || (m === "PUT" && seg[0] !== "media") ? await req.json().catch(() => ({})) : null;
  const shop = await shopSettings(env);

  try {
    switch (seg[0]) {
      case "health":
        return json({ problems: await healthChecks(env) });
      case "summary": {
        const sales = (days: number) =>
          first(db, `SELECT COUNT(*) AS orders, COALESCE(SUM(total - refunded_total),0) AS revenue, COALESCE(SUM(refunded_total),0) AS refunded, COALESCE(SUM(pod_cost),0) AS pod_cost FROM orders WHERE status IN (${REVENUE_SQL}) AND COALESCE(livemode, 1) = 1 AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now',?)`, `-${days} days`);
        return json({
          shop: { name: shop.name, currency: shop.currency },
          products: await first(db, "SELECT SUM(status='active') AS active, SUM(status='draft') AS draft FROM products"),
          sales_7d: await sales(7),
          sales_30d: await sales(30),
          needs_attention: await all(db, "SELECT id, number, status, pod_status, last_error, created_at FROM orders WHERE status IN ('failed','on_hold','pod_cancelled') OR (status = 'fulfilling' AND pod_status = 'draft') OR (status = 'paid' AND fulfil_attempts > 0) OR (status = 'submitting' AND updated_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-15 minutes')) ORDER BY created_at DESC LIMIT 20"),
          pending_approvals: await all(db, "SELECT id, tool, summary, cost, created_at FROM approvals WHERE status = 'pending' ORDER BY created_at"),
          customers: await first(db, "SELECT COUNT(*) AS total, SUM(accepts_marketing) AS subscribed FROM customers"),
          integrations: {
            stripe: !!env.STRIPE_SECRET_KEY,
            stripe_webhook: !!env.STRIPE_WEBHOOK_SECRET,
            printful: !!env.PRINTFUL_TOKEN,
            email: !!(env.RESEND_API_KEY && env.EMAIL_FROM),
            pod_auto_confirm: env.POD_AUTO_CONFIRM === "true",
            stripe_live: /^(sk|rk)_live_/.test(env.STRIPE_SECRET_KEY ?? ""),
          },
          health: await healthChecks(env),
        });
      }
      case "products": {
        if (m === "GET" && !seg[1]) {
          const status = url.searchParams.get("status");
          return json(await loadProducts(db, status ? "status = ?" : "1=1", ...(status ? [status] : [])));
        }
        if (m === "GET") return json((await loadProduct(db, seg[1], true)) ?? { error: "not found" }, 200);
        if (m === "POST") return json(await upsertProduct(env, body));
        if (m === "PATCH") return json(await upsertProduct(env, { ...body, id: seg[1] }));
        if (m === "DELETE") {
          await run(db, `UPDATE products SET status = 'archived', updated_at = ${now} WHERE id = ? OR handle = ?`, seg[1], seg[1]);
          return json({ ok: true });
        }
        break;
      }
      case "media": {
        if (m === "PUT") {
          const key = decodeURIComponent(seg.slice(1).join("/"));
          const type = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
          if (!MEDIA_TYPES.has(type)) return json({ error: `unsupported content type "${type}" (images, PDF or video only)` }, 415);
          const data = await req.arrayBuffer();
          if (data.byteLength > MAX_MEDIA_BYTES) return json({ error: "file too large" }, 413);
          return json({ key: await putMedia(env, key, data, type), url: `/media/${key}` });
        }
        if (m === "POST" && seg[1] === "fetch") return json(await fetchToMedia(env, body.url, body.key));
        break;
      }
      case "images": {
        if (m === "POST") {
          const iid = body.id ?? id("img");
          await run(
            db,
            "INSERT OR REPLACE INTO images (id, product_id, r2_key, alt, position, kind, width, height) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            iid,
            body.product_id ?? null,
            body.r2_key,
            body.alt ?? "",
            body.position ?? 0,
            body.kind ?? "product",
            body.width ?? null,
            body.height ?? null,
          );
          return json({ id: iid, url: `/media/${body.r2_key}` });
        }
        if (m === "PATCH") {
          await run(db, "UPDATE images SET alt = COALESCE(?, alt), position = COALESCE(?, position), kind = COALESCE(?, kind) WHERE id = ?", body.alt ?? null, body.position ?? null, body.kind ?? null, seg[1]);
          return json({ ok: true });
        }
        if (m === "DELETE") {
          await run(db, "DELETE FROM images WHERE id = ?", seg[1]);
          return json({ ok: true });
        }
        if (m === "GET") return json(await all(db, "SELECT * FROM images WHERE product_id IS ? ORDER BY position", url.searchParams.get("product_id")));
        break;
      }
      case "collections": {
        if (m === "GET") return json(await all(db, "SELECT * FROM collections ORDER BY position"));
        if (m === "POST") {
          const cid = body.id ?? (await first(db, "SELECT id FROM collections WHERE handle = ?", body.handle))?.id ?? id("c");
          await run(
            db,
            `INSERT INTO collections (id, handle, title, description_html, rule, position, published, seo_title, seo_description) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET handle=excluded.handle, title=excluded.title, description_html=excluded.description_html, rule=excluded.rule, position=excluded.position, published=excluded.published, seo_title=excluded.seo_title, seo_description=excluded.seo_description`,
            cid,
            body.handle ?? slugify(body.title),
            body.title,
            sanitizeHtml(body.description_html ?? ""),
            JSON.stringify(body.rule ?? {}),
            body.position ?? 0,
            body.published === false ? 0 : 1,
            body.seo_title ?? null,
            body.seo_description ?? null,
          );
          return json({ id: cid });
        }
        if (m === "DELETE") {
          await run(db, "DELETE FROM collections WHERE id = ? OR handle = ?", seg[1], seg[1]);
          return json({ ok: true });
        }
        break;
      }
      case "pages": {
        if (m === "GET") return json(await all(db, "SELECT id, handle, kind, title, published, published_at, updated_at, LENGTH(body_html) AS length FROM pages ORDER BY kind, published_at DESC"));
        if (m === "POST") {
          const kind = body.kind ?? "page";
          const handle = body.handle ?? slugify(body.title);
          const pid = (await first(db, "SELECT id FROM pages WHERE kind = ? AND handle = ?", kind, handle))?.id ?? id("pg");
          await run(
            db,
            `INSERT INTO pages (id, handle, kind, title, body_html, excerpt, image_id, published, seo_title, seo_description, published_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, ${now}))
             ON CONFLICT(id) DO UPDATE SET title=excluded.title, body_html=excluded.body_html, excerpt=excluded.excerpt, image_id=excluded.image_id, published=excluded.published,
               seo_title=excluded.seo_title, seo_description=excluded.seo_description, updated_at=${now}`,
            pid,
            handle,
            kind,
            body.title,
            sanitizeHtml(body.body_html ?? ""),
            body.excerpt ?? null,
            body.image_id ?? null,
            body.published === false ? 0 : 1,
            body.seo_title ?? null,
            body.seo_description ?? null,
            body.published_at ?? null,
          );
          return json({ id: pid, url: kind === "post" ? `/blogs/news/${handle}` : `/pages/${handle}` });
        }
        if (m === "DELETE") {
          await run(db, "DELETE FROM pages WHERE id = ?", seg[1]);
          return json({ ok: true });
        }
        break;
      }
      case "orders": {
        if (m === "GET" && !seg[1]) {
          const status = url.searchParams.get("status");
          const email = url.searchParams.get("email")?.trim().toLowerCase();
          const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") ?? 50) || 50));
          const where = [status && "status = ?", email && "lower(email) = ?"].filter(Boolean);
          return json(await all(db, `SELECT * FROM orders ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT ${limit}`, ...[status, email].filter(Boolean)));
        }
        const order = await first(db, "SELECT * FROM orders WHERE id = ? OR number = ?", seg[1], Number(seg[1]) || -1);
        if (!order) return json({ error: "order not found" }, 404);
        if (m === "GET") return json(order);
        if (m === "PATCH") {
          if (body.status != null && body.status !== order.status) {
            const from = MANUAL_TRANSITIONS[body.status as OrderStatus];
            if (!from) return json({ error: `status can only be set by hand to: ${Object.keys(MANUAL_TRANSITIONS).join(", ")}` }, 400);
            if (body.status === "cancelled" && order.pod_order_id) return json({ error: "order already has a print-on-demand order; cancel or refund it instead" }, 400);
            if (!(await transition(db, order.id, from, body.status))) return json({ error: `can't go from ${order.status} to ${body.status}` }, 409);
            await logEvent(db, "order.status", `Order #${order.number}: ${order.status} → ${body.status}`, { orderId: order.id }, "agent");
          }
          if (body.notes != null) await run(db, `UPDATE orders SET notes = ?, updated_at = ${now} WHERE id = ?`, body.notes, order.id);
          return json({ ok: true });
        }
        if (m === "POST" && seg[2] === "fulfil") return json(await fulfilOrder(env, order.id));
        const isThisOrder = (a: any) => String(a?.id) === order.id || String(a?.id) === String(order.number);
        if (m === "POST" && seg[2] === "confirm-pod") {
          const ok = await approvalFor(db, role, req, "confirm_print_order", isThisOrder);
          if (ok.error) return ok.error;
          if (!order.pod_order_id || !env.PRINTFUL_TOKEN) return json({ error: "no draft to confirm" }, 400);
          if (order.livemode === 0) return json({ error: "This was a test-mode payment, so it isn't printed. Delete the draft in Printful instead." }, 400);
          const r = await new Printful(env.PRINTFUL_TOKEN, env.PRINTFUL_STORE_ID).confirmOrder(order.pod_order_id);
          await run(db, "UPDATE orders SET pod_status = ? WHERE id = ?", r.status ?? "pending", order.id);
          await logEvent(db, "order.pod_confirmed", `Printful order for #${order.number} confirmed`, { orderId: order.id }, "agent");
          return json({ ok: true, status: r.status });
        }
        if (m === "POST" && seg[2] === "refund") {
          if (!order.stripe_payment_intent || !env.STRIPE_SECRET_KEY) return json({ error: "nothing to refund" }, 400);
          const remaining = order.total - (order.refunded_total ?? 0);
          const amount = body.amount == null ? undefined : Math.floor(Number(body.amount));
          if (remaining <= 0) return json({ error: "already refunded in full" }, 400);
          if (amount != null && !(amount > 0 && amount <= remaining)) return json({ error: `amount must be between 1 and ${remaining}` }, 400);
          const ok = await approvalFor(db, role, req, "refund_order", (a) => isThisOrder(a) && (a.amount ?? null) === (amount ?? null));
          if (ok.error) return ok.error;
          // One refund per approval; otherwise same order + amount + refund state = same key.
          const key = String(ok.id ? `refund-${ok.id}` : (body.idempotency_key ?? `refund-${order.id}-${amount ?? "full"}-${order.refunded_total ?? 0}`));
          const r = await new Stripe(env.STRIPE_SECRET_KEY).refund(order.stripe_payment_intent, amount, body.reason, key);
          await logEvent(db, "order.refund_requested", `Refund for #${order.number}: ${formatMoney(r.amount, order.currency)}`, { orderId: order.id, refund: r.id }, "agent");
          return json({ ok: true, refund: r.id, amount: r.amount });
        }
        break;
      }
      case "customers": {
        if (m === "GET") {
          const marketing = url.searchParams.get("marketing");
          return json(await all(db, `SELECT * FROM customers ${marketing ? "WHERE accepts_marketing = 1" : ""} ORDER BY created_at DESC LIMIT 5000`));
        }
        if (m === "POST") {
          const list = Array.isArray(body) ? body : [body];
          for (const c of list) {
            if (!c.email) continue;
            await run(
              db,
              `INSERT INTO customers (email, name, accepts_marketing, orders_count, total_spent, country, source, unsubscribe_token) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(email) DO UPDATE SET name = COALESCE(excluded.name, name),
                 accepts_marketing = CASE WHEN customers.unsubscribed_at IS NOT NULL THEN 0 ELSE excluded.accepts_marketing END,
                 orders_count = MAX(orders_count, excluded.orders_count), total_spent = MAX(total_spent, excluded.total_spent)`,
              String(c.email).toLowerCase(),
              c.name ?? null,
              c.accepts_marketing ? 1 : 0,
              c.orders_count ?? 0,
              c.total_spent ?? 0,
              c.country ?? null,
              c.source ?? "import",
              id("u"),
            );
          }
          return json({ ok: true, count: list.length });
        }
        break;
      }
      case "events": {
        if (m === "GET") {
          const since = url.searchParams.get("since");
          const limit = Math.min(500, Number(url.searchParams.get("limit") ?? 100));
          return json(await all(db, `SELECT * FROM events ${since ? "WHERE ts > ?" : ""} ORDER BY id DESC LIMIT ${limit}`, ...(since ? [since] : [])));
        }
        if (m === "POST") {
          await logEvent(db, body.type ?? "note", body.summary ?? "", body.data ?? {}, body.actor ?? "agent");
          return json({ ok: true });
        }
        break;
      }
      case "memory": {
        if (m === "GET") return json(await all(db, "SELECT * FROM memory ORDER BY key"));
        if (m === "PUT" || m === "POST") {
          const key = seg[1] ?? body.key;
          await run(db, `INSERT INTO memory (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = ${now}`, key, String(body.value));
          return json({ ok: true });
        }
        if (m === "DELETE") {
          await run(db, "DELETE FROM memory WHERE key = ?", seg[1]);
          return json({ ok: true });
        }
        break;
      }
      case "approvals": {
        if (m === "GET") {
          const status = url.searchParams.get("status");
          return json(await all(db, `SELECT * FROM approvals ${status ? "WHERE status = ?" : ""} ORDER BY created_at DESC LIMIT 200`, ...(status ? [status] : [])));
        }
        if (m === "POST" && !seg[1]) {
          const aid = id("apr");
          await run(db, "INSERT INTO approvals (id, tool, args, summary, reason, cost) VALUES (?, ?, ?, ?, ?, ?)", aid, body.tool, JSON.stringify(body.args ?? {}), body.summary, body.reason ?? null, body.cost ?? null);
          await logEvent(db, "approval.requested", body.summary, { id: aid, tool: body.tool }, "agent");
          return json({ id: aid });
        }
        if (m === "POST" && seg[1] && seg[2] === "claim") {
          // approved -> executing, once. Whoever wins runs the action; everyone else skips it.
          const r = await run(db, "UPDATE approvals SET status = 'executing' WHERE id = ? AND status = 'approved'", seg[1]);
          return Number(r.meta?.changes ?? 0) === 1 ? json({ ok: true }) : json({ error: "not approved, or already claimed" }, 409);
        }
        if (m === "POST" && seg[1]) {
          // Owner decides pending requests; whoever claimed one reports how it went.
          const from: Record<string, string[]> =
            role === "owner" ? { approved: ["pending"], rejected: ["pending"], executed: ["executing", "approved"], failed: ["executing", "approved"] } : { executed: ["executing"], failed: ["executing"] };
          const allowed = from[body.status];
          if (!allowed) return json({ error: role === "agent" ? "only the owner can approve or reject" : `bad status ${body.status}` }, 403);
          const r = await run(
            db,
            `UPDATE approvals SET status = ?, result = COALESCE(?, result), decided_at = COALESCE(decided_at, ${now}) WHERE id = ? AND status IN (${allowed.map(() => "?").join(",")})`,
            body.status,
            body.result ? JSON.stringify(body.result) : null,
            seg[1],
            ...allowed,
          );
          if (Number(r.meta?.changes ?? 0) !== 1) return json({ error: "approval is not in a state that allows that" }, 409);
          return json({ ok: true });
        }
        break;
      }
      case "settings": {
        if (m === "GET") return json(seg[1] ? await getSetting(db, seg[1], null) : Object.fromEntries((await all(db, "SELECT key, value FROM settings")).map((r) => [r.key, parseJson(r.value, null)])));
        if (m === "PUT" || m === "POST") {
          const before: any = seg[1] === "shop" ? await getSetting(db, "shop", {}) : null;
          const value = seg[1] === "shop" && body.merge !== false ? { ...before, ...(body.value ?? body) } : (body.value ?? body);
          if (seg[1] === "shop") {
            const changed = MONEY_SETTINGS.filter((k) => k in (value ?? {}) && !sameJson(value[k], before?.[k]));
            if (changed.includes("currency") && (await first(db, "SELECT 1 FROM products LIMIT 1"))) {
              return json({ error: "currency can't change once products exist: prices are stored without a currency" }, 400);
            }
            if (changed.length) {
              const ok = await approvalFor(db, role, req, "update_money_settings", (a) => MONEY_SETTINGS.every((k) => !(k in (value ?? {})) || !changed.includes(k) || sameJson(a?.changes?.[k], value[k])));
              if (ok.error) return ok.error;
            }
            const bad = unsafeShopUrls(value);
            if (bad.length) return json({ error: `unsafe URLs (use relative paths or https): ${bad.join(", ")}` }, 400);
          }
          await setSetting(db, seg[1], value);
          return json({ ok: true, value });
        }
        break;
      }
      case "redirects": {
        if (m === "GET") return json(await all(db, "SELECT * FROM redirects ORDER BY from_path"));
        if (m === "POST") {
          const list = Array.isArray(body) ? body : [body];
          for (const r of list) await run(db, "INSERT OR REPLACE INTO redirects (from_path, to_path) VALUES (?, ?)", r.from_path ?? r.from, r.to_path ?? r.to);
          return json({ ok: true, count: list.length });
        }
        break;
      }
      case "query": {
        // Read-only SQL for analytics. One statement, SELECT/WITH only.
        const sql = String(body?.sql ?? "").trim().replace(/;+\s*$/, "");
        if (!/^(select|with)\b/i.test(sql) || sql.includes(";") || /\b(insert|update|delete|drop|alter|create|replace|attach|pragma)\b/i.test(sql)) {
          return json({ error: "only a single read-only SELECT is allowed" }, 400);
        }
        // The agent's SQL sees no personal data: views instead of the tables (issue #7).
        const pii = role === "owner" ? null : /\b(orders|customers|settings|webhook_events)\b/i.exec(sql);
        if (pii) return json({ error: `${pii[1]} isn't available to the agent's SQL. Use orders_v / customers_v (no personal data), or get_order for one order.` }, 403);
        return json(await all(db, `${sql} LIMIT 1000`.replace(/(limit\s+\d+)\s+LIMIT 1000$/i, "$1")));
      }
    }
  } catch (e: any) {
    return json({ error: e.message }, 400);
  }
  return json({ error: "not found" }, 404);
}

// ---------- owner dashboard (/admin) ----------

export async function adminPage(env: Env, req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === "POST" && url.pathname === "/admin/login") {
    const form = await req.formData();
    const token = String(form.get("token") ?? "");
    if (env.ADMIN_TOKEN && timingSafeEqual(token, env.ADMIN_TOKEN)) {
      return new Response(null, { status: 303, headers: { Location: "/admin", "Set-Cookie": `shopa_admin=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000` } });
    }
    return new Response(null, { status: 303, headers: { Location: "/admin?bad=1" } });
  }
  if (!isAdmin(env, req)) {
    return html(`<h1>Shopa admin</h1>${url.searchParams.get("bad") ? "<p>Wrong token.</p>" : ""}<form method="post" action="/admin/login"><input name="token" type="password" placeholder="Admin token" autofocus> <button>Sign in</button></form>`);
  }
  if (req.method === "POST" && url.pathname.startsWith("/admin/approvals/")) {
    const aid = url.pathname.split("/")[3];
    const form = await req.formData();
    const decision = form.get("decision") === "approve" ? "approved" : "rejected";
    await run(env.DB, "UPDATE approvals SET status = ?, decided_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND status = 'pending'", decision, aid);
    await logEvent(env.DB, `approval.${decision}`, `Owner ${decision} ${aid}`, { id: aid }, "owner");
    return new Response(null, { status: 303, headers: { Location: "/admin" } });
  }
  const shop = await shopSettings(env);
  const money = (n: number) => formatMoney(n, shop.currency, shop.locale);
  const approvals = await all(env.DB, "SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at");
  const orders = await all(env.DB, "SELECT * FROM orders WHERE status != 'pending' ORDER BY created_at DESC LIMIT 25");
  const events = await all(env.DB, "SELECT * FROM events ORDER BY id DESC LIMIT 40");
  const s30 = await first(env.DB, `SELECT COUNT(*) AS n, COALESCE(SUM(total - refunded_total),0) AS rev FROM orders WHERE status IN (${REVENUE_SQL}) AND COALESCE(livemode, 1) = 1 AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days')`);
  return html(`<h1>${esc(shop.name)} <small>admin</small></h1>
<p>Last 30 days: <b>${s30.n}</b> orders, <b>${money(s30.rev)}</b> revenue.</p>
<h2>Waiting for you (${approvals.length})</h2>
${approvals.length ? "" : "<p>Nothing to approve.</p>"}
${approvals
  .map(
    (a) => `<div class="card"><b>${esc(a.summary)}</b>${a.cost ? ` · est. ${money(a.cost)}` : ""}<br><small>${esc(a.tool)} · ${esc(a.created_at)}</small>
${a.reason ? `<p>${esc(a.reason)}</p>` : ""}<details><summary>Details</summary><pre>${esc(JSON.stringify(parseJson(a.args, {}), null, 2))}</pre></details>
<form method="post" action="/admin/approvals/${esc(a.id)}"><button name="decision" value="approve">Approve</button> <button name="decision" value="reject">Reject</button></form></div>`,
  )
  .join("")}
<h2>Recent orders</h2>
<table><tr><th>#</th><th>Status</th><th>Customer</th><th>Total</th><th>Printful</th><th>Note</th></tr>
${orders.map((o) => `<tr><td>${o.number}</td><td>${esc(o.status)}</td><td>${esc(o.email ?? "")}</td><td>${money(o.total)}</td><td>${esc(o.pod_status ?? "")}</td><td>${esc(o.last_error ?? "")}</td></tr>`).join("")}
</table>
<h2>Journal</h2>
<table>${events.map((e) => `<tr><td><small>${esc(e.ts.slice(0, 16).replace("T", " "))}</small></td><td>${esc(e.actor)}</td><td>${esc(e.summary || e.type)}</td></tr>`).join("")}</table>`);
}

function html(body: string) {
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Admin</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:960px;margin:32px auto;padding:0 16px}table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:6px;border-bottom:1px solid #eee;vertical-align:top}
.card{border:1px solid #ddd;border-radius:10px;padding:12px;margin:10px 0}button{padding:6px 14px}pre{white-space:pre-wrap;font-size:12px}</style>${body}`,
    { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
  );
}
