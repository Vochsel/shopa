// Cloudflare Worker: storefront + checkout + webhooks + admin API.
import { esc, fromMinor, sanitizeHtml, stripHtml } from "../lib/util.ts";
import { adminApi, adminPage, authRole, collectionProducts } from "./admin.ts";
import { baseUrl, cartQuote, createCheckout, cron, handlePrintfulWebhook, handleStripeWebhook } from "./commerce.ts";
import { all, first, loadProduct, loadProducts, publicProduct, shopSettings, run } from "./db.ts";
import { PRIVATE_PREFIX, servePodFile } from "./podfiles.ts";
import type { Env } from "./env.ts";
import { confirmSubscription, subscribe, unsubscribe } from "./marketing.ts";
import { cartPage, collectionPage, homePage, layout, mediaUrl, notFound, productGrid, productJsonLd, productPage, richPage } from "./render.ts";

const htmlRes = (body: string, status = 200, extra: Record<string, string> = {}) =>
  new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60", ...extra } });

/** For an external uptime monitor: is the Worker up and the database answering? No details. */
async function healthz(env: Env): Promise<Response> {
  try {
    await first(env.DB, "SELECT 1 AS ok");
    return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
  } catch {
    return Response.json({ ok: false }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}

const CONSENT_POSTS = new Set(["/unsubscribe", "/subscribe/confirm", "/api/subscribe"]);

/**
 * Media lives on the same origin as /admin, so a stored HTML or SVG file must never run script
 * here: only known image/PDF types are served inline, everything else downloads, and every
 * response is sandboxed (CSP sandbox makes it an opaque origin even if opened directly).
 */
export function mediaHeaders(contentType: string | undefined): Record<string, string> {
  const type = (contentType ?? "").split(";")[0].trim().toLowerCase();
  const inline = MEDIA_INLINE_TYPES.has(type);
  return {
    "content-type": inline ? type : "application/octet-stream",
    ...(inline ? {} : { "content-disposition": "attachment" }),
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
    "cache-control": "public, max-age=31536000, immutable",
  };
}
export const MEDIA_INLINE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/svg+xml", "application/pdf", "video/mp4", "video/webm"]);

export async function handle(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  let path = decodeURIComponent(url.pathname);
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  const m = req.method;

  // --- machine endpoints ---
  if (path === "/healthz") return healthz(env);
  if (path === "/webhooks/stripe" && m === "POST") return handleStripeWebhook(env, req);
  if (path.startsWith("/webhooks/printful/") && m === "POST") return handlePrintfulWebhook(env, req, path.split("/")[3] ?? "");
  if (path.startsWith("/pod-files/") && m === "GET") return servePodFile(env, path.slice("/pod-files/".length), url);
  if (path.startsWith(`/media/${PRIVATE_PREFIX}`)) return new Response("not found", { status: 404 });
  if (path.startsWith("/api/admin")) {
    const role = authRole(env, req);
    if (!role) return Response.json({ error: "unauthorised" }, { status: 401 });
    return adminApi(env, req, path.slice("/api/admin".length), role);
  }
  if (path.startsWith("/admin")) return adminPage(env, req);
  if (path === "/api/cart" && m === "POST") return Response.json(await cartQuote(env, await req.json().catch(() => ({}))));
  if (path === "/api/checkout" && m === "POST") {
    const r = await createCheckout(env, req, await req.json().catch(() => ({})));
    return Response.json(r, { status: r.error ? 400 : 200 });
  }
  if (path.startsWith("/media/")) {
    const obj = await env.MEDIA.get(path.slice(7));
    if (!obj) return new Response("not found", { status: 404 });
    return new Response(obj.body, { headers: mediaHeaders(obj.httpMetadata?.contentType) });
  }
  if (m !== "GET" && m !== "HEAD" && !CONSENT_POSTS.has(path)) return new Response("method not allowed", { status: 405 });

  const shop = await shopSettings(env);
  const base = baseUrl(env, req);
  const page = (meta: Parameters<typeof layout>[2], body: string, status = 200) => htmlRes(layout(shop, base, meta, body), status);
  const simplePage = (title: string, body: string, status = 200) => page({ title, noindex: true }, body, status);

  // --- email consent (POST allowed: one-click unsubscribe, signup, confirmation) ---
  if (path === "/unsubscribe") return unsubscribe(env, req, url, simplePage);
  if (path === "/subscribe/confirm") return confirmSubscription(env, req, url, simplePage);
  if (path === "/api/subscribe" && m === "POST") return subscribe(env, req, base, shop.name);
  if (m !== "GET" && m !== "HEAD") return new Response("method not allowed", { status: 405 });

  // --- feeds & SEO ---
  if (path === "/robots.txt") return new Response(`User-agent: *\nDisallow: /admin\nDisallow: /api/\nDisallow: /cart\nSitemap: ${base}/sitemap.xml\n`, { headers: { "content-type": "text/plain" } });
  if (path === "/sitemap.xml") return sitemap(env, base);
  if (path === "/feeds/products.xml") return merchantFeed(env, base);
  if (path === "/products.json") {
    // Shopify-compatible shape: handy for tools and price-comparison crawlers.
    const products = await loadProducts(env.DB);
    return Response.json({
      products: products.map((p) => ({
        id: p.id,
        handle: p.handle,
        title: p.title,
        body_html: p.description_html,
        product_type: p.product_type,
        tags: p.tags,
        variants: p.variants.map((v) => ({ id: v.id, title: v.title, price: fromMinor(v.price, shop.currency), available: !!v.available, option1: v.option1, option2: v.option2, option3: v.option3 })),
        images: p.images.map((i) => ({ src: `${base}${mediaUrl(i.r2_key)}`, alt: i.alt })),
      })),
    });
  }

  // --- storefront ---
  if (path === "/") {
    const featured = shop.home.featuredCollection ? await first(env.DB, "SELECT * FROM collections WHERE handle = ?", shop.home.featuredCollection) : null;
    const products = featured ? await collectionProducts(env, featured) : await loadProducts(env.DB);
    const cols = await all(env.DB, "SELECT handle, title FROM collections WHERE published = 1 ORDER BY position");
    return page({ title: shop.name, canonical: "/", image: products[0]?.images[0] ? mediaUrl(products[0].images[0].r2_key) : undefined }, homePage(shop, products.slice(0, 24), cols));
  }
  let mt: RegExpMatchArray | null;
  if ((mt = path.match(/^\/collections\/[^/]+\/products\/([^/]+)$/))) return Response.redirect(`${base}/products/${mt[1]}${url.search}`, 301);
  if ((mt = path.match(/^\/products\/([^/]+?)(\.js|\.json)?$/))) {
    const p = await loadProduct(env.DB, mt[1]);
    if (p && mt[2]) return Response.json({ product: publicProduct(p) });
    if (p) {
      return page(
        { title: p.seo_title || p.title, description: p.seo_description || stripHtml(p.description_html).slice(0, 160), image: p.images[0] ? mediaUrl(p.images[0].r2_key) : undefined, canonical: `/products/${p.handle}`, jsonLd: productJsonLd(p, shop, base) },
        productPage(p, shop),
      );
    }
  }
  if ((mt = path.match(/^\/collections\/([^/]+)$/))) {
    const c = mt[1] === "all" ? { handle: "all", title: "All products", description_html: "" } : await first(env.DB, "SELECT * FROM collections WHERE handle = ? AND published = 1", mt[1]);
    if (c) {
      const products = await collectionProducts(env, c);
      const cols = await all(env.DB, "SELECT handle, title FROM collections WHERE published = 1 ORDER BY position");
      return page({ title: c.seo_title || c.title, description: c.seo_description ?? stripHtml(c.description_html ?? "").slice(0, 160), canonical: `/collections/${c.handle}` }, collectionPage(c, products, shop, cols));
    }
  }
  if (path === "/collections") {
    const cs = await all(env.DB, "SELECT * FROM collections WHERE published = 1 ORDER BY position");
    return page({ title: "Collections", canonical: "/collections" }, `<h1>Collections</h1><ul>${cs.map((c) => `<li><a href="/collections/${esc(c.handle)}">${esc(c.title)}</a></li>`).join("")}<li><a href="/collections/all">All products</a></li></ul>`);
  }
  if ((mt = path.match(/^\/pages\/([^/]+)$/))) {
    const pg = await first(env.DB, "SELECT * FROM pages WHERE kind = 'page' AND handle = ? AND published = 1", mt[1]);
    if (pg) return page({ title: pg.seo_title || pg.title, description: pg.seo_description ?? stripHtml(pg.body_html).slice(0, 160), canonical: `/pages/${pg.handle}` }, richPage(pg.title, pg.body_html));
  }
  if ((mt = path.match(/^\/blogs\/([^/]+)$/))) {
    const posts = await all(env.DB, "SELECT handle, title, excerpt, published_at FROM pages WHERE kind = 'post' AND published = 1 ORDER BY published_at DESC LIMIT 100");
    return page({ title: "Journal", canonical: `/blogs/${mt[1]}` }, `<h1>Journal</h1>${posts.map((p) => `<article style="margin:24px 0"><h2><a href="/blogs/${esc(mt![1])}/${esc(p.handle)}">${esc(p.title)}</a></h2><p class="muted">${esc(p.published_at.slice(0, 10))}${p.excerpt ? ` · ${esc(p.excerpt)}` : ""}</p></article>`).join("") || "<p class='muted'>No posts yet.</p>"}`);
  }
  if ((mt = path.match(/^\/blogs\/([^/]+)\/([^/]+)$/))) {
    const post = await first(env.DB, "SELECT * FROM pages WHERE kind = 'post' AND handle = ? AND published = 1", mt[2]);
    if (post) {
      const ld = { "@context": "https://schema.org", "@type": "BlogPosting", headline: post.title, datePublished: post.published_at, dateModified: post.updated_at, publisher: { "@type": "Organization", name: shop.name } };
      return page({ title: post.seo_title || post.title, description: post.seo_description ?? post.excerpt ?? stripHtml(post.body_html).slice(0, 160), canonical: `/blogs/${mt[1]}/${post.handle}`, jsonLd: ld }, richPage(post.title, post.body_html, `<p class="muted">${esc(post.published_at.slice(0, 10))}</p>`));
    }
  }
  if (path === "/cart") return page({ title: "Cart", noindex: true }, cartPage(shop));
  if (path === "/checkout/success") {
    // Fire the Purchase conversion (Meta pixel / Google tag) once per order, deduped by order id.
    const sid = url.searchParams.get("session_id");
    const o = sid ? await first(env.DB, "SELECT id, total, currency, livemode FROM orders WHERE stripe_session_id = ?", sid) : null;
    return page(
      { title: "Thank you", noindex: true, purchase: o && o.livemode !== 0 ? { id: o.id, value: o.total, currency: o.currency } : undefined },
      `<section class="hero"><h1>Thank you!</h1><p>Your order is confirmed. A receipt is on its way to your inbox, and we'll email tracking when it ships.</p><p><a href="/">Back to the shop</a></p></section><script>localStorage.removeItem("cart");cart.badge()</script>`,
    );
  }
  if (path === "/search") {
    const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
    const products = q ? (await loadProducts(env.DB)).filter((p) => `${p.title} ${p.product_type} ${p.tags.join(" ")} ${stripHtml(p.description_html)}`.toLowerCase().includes(q)) : [];
    return page({ title: "Search", noindex: true }, `<div class="pagehd"><h1>Search</h1></div><form class="search" role="search"><input name="q" value="${esc(q)}" placeholder="Search" aria-label="Search products" autofocus> <button class="btn">Search</button></form>${q ? productGrid(products, shop) : ""}`);
  }
  // Redirect table (migration leftovers, renamed handles), then 404.
  const r = await first(env.DB, "SELECT to_path FROM redirects WHERE from_path = ?", path);
  if (r) return Response.redirect(r.to_path.startsWith("http") ? r.to_path : `${base}${r.to_path}`, 301);
  return page({ title: "Not found", noindex: true }, notFound(), 404);
}

async function sitemap(env: Env, base: string) {
  const products = await all(env.DB, "SELECT handle, updated_at FROM products WHERE status = 'active'");
  const collections = await all(env.DB, "SELECT handle FROM collections WHERE published = 1");
  const pages = await all(env.DB, "SELECT handle, kind, updated_at FROM pages WHERE published = 1");
  const urls = [
    `${base}/`,
    `${base}/collections/all`,
    ...products.map((p) => `${base}/products/${p.handle}`),
    ...collections.map((c) => `${base}/collections/${c.handle}`),
    ...pages.map((p) => (p.kind === "post" ? `${base}/blogs/news/${p.handle}` : `${base}/pages/${p.handle}`)),
  ];
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map((u) => `<url><loc>${esc(u)}</loc></url>`).join("")}</urlset>`, {
    headers: { "content-type": "application/xml" },
  });
}

/** Google Merchant Center / Meta catalog feed (RSS 2.0 + g: namespace). */
async function merchantFeed(env: Env, base: string) {
  const shop = await shopSettings(env);
  const products = await loadProducts(env.DB);
  const items = products.flatMap((p) =>
    p.variants.map((v) => {
      const image = p.images.find((i) => i.id === v.image_id) ?? p.images[0];
      return `<item><g:id>${esc(v.id)}</g:id><g:item_group_id>${esc(p.id)}</g:item_group_id><title>${esc(`${p.title}${v.title !== "Default" ? ` - ${v.title}` : ""}`)}</title>
<description>${esc(stripHtml(p.description_html).slice(0, 4900))}</description><link>${esc(`${base}/products/${p.handle}?variant=${v.id}`)}</link>
${image ? `<g:image_link>${esc(base + mediaUrl(image.r2_key))}</g:image_link>` : ""}<g:availability>${v.available ? "in_stock" : "out_of_stock"}</g:availability>
<g:price>${fromMinor(v.price, shop.currency)} ${shop.currency}</g:price><g:brand>${esc(p.vendor || shop.name)}</g:brand><g:condition>new</g:condition>
${p.product_type ? `<g:product_type>${esc(p.product_type)}</g:product_type>` : ""}${v.option1 ? `<g:color>${esc(p.options[0]?.toLowerCase().startsWith("col") ? v.option1 : "")}</g:color>` : ""}
${p.options.findIndex((o) => o.toLowerCase() === "size") >= 0 ? `<g:size>${esc([v.option1, v.option2, v.option3][p.options.findIndex((o) => o.toLowerCase() === "size")] ?? "")}</g:size>` : ""}</item>`;
    }),
  );
  return new Response(`<?xml version="1.0"?>\n<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0"><channel><title>${esc(shop.name)}</title><link>${esc(base)}</link><description>${esc(shop.tagline)}</description>${items.join("")}</channel></rss>`, {
    headers: { "content-type": "application/xml" },
  });
}

export default {
  fetch: (req: Request, env: Env) =>
    handle(req, env).catch((e) => {
      console.error(e);
      return new Response("Something went wrong", { status: 500 });
    }),
  scheduled: (_event: unknown, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }) => ctx.waitUntil(cron(env)),
};
