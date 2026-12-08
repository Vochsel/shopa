// Migrate a Shopify store: products, variants, images, collections, (with an Admin token)
// pages, blog posts, redirects and opted-in customers. Then map variants to Printful so
// paid orders print exactly as before. Handles are kept, so every old URL keeps working.
import { Printful } from "../lib/printful.ts";
import { toMinor } from "../lib/util.ts";
import type { StoreClient } from "./store-client.ts";

export interface ImportReport {
  products: number;
  variants: number;
  images: number;
  collections: number;
  pages: number;
  posts: number;
  customers: number;
  redirects: number;
  warnings: string[];
}

const ADMIN_VERSION = "2025-10";

// Shopify storefront JSON endpoints rate-limit bursts with 429 + Retry-After (often 60s).
async function getJson(f: typeof fetch, url: string, headers: Record<string, string> = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await f(url, { headers: { Accept: "application/json", "User-Agent": "shopa-migrate", ...headers } });
    if ((res.status === 429 || res.status >= 500) && attempt < 8) {
      await res.body?.cancel();
      const wait = Math.min(Number(res.headers.get("retry-after")) || 60, 2 ** attempt);
      await new Promise((r) => setTimeout(r, wait * 1000));
      continue;
    }
    if (!res.ok) throw new Error(`${url}: ${res.status}`);
    return res.json() as Promise<any>;
  }
}

export async function importShopify(
  store: StoreClient,
  opts: { domain: string; currency: string; adminToken?: string; status?: "active" | "draft"; fetch?: typeof fetch; log?: (s: string) => void },
): Promise<ImportReport> {
  const f = opts.fetch ?? fetch;
  const log = opts.log ?? (() => {});
  const base = `https://${opts.domain.replace(/^https?:\/\//, "").replace(/\/$/, "")}`;
  const r: ImportReport = { products: 0, variants: 0, images: 0, collections: 0, pages: 0, posts: 0, customers: 0, redirects: 0, warnings: [] };

  // ---- products (public JSON, no token needed) ----
  const products: any[] = [];
  for (let page = 1; page < 40; page++) {
    const { products: batch } = await getJson(f, `${base}/products.json?limit=250&page=${page}`);
    if (!batch?.length) break;
    products.push(...batch);
    if (batch.length < 250) break;
  }
  log(`found ${products.length} products`);

  for (const [pi, sp] of products.entries()) {
    const existing: any = await store.get(`/products/${encodeURIComponent(sp.handle)}`).catch(() => null);
    const saved: any = await store.post("/products", {
      handle: sp.handle,
      title: sp.title,
      description_html: sp.body_html ?? "",
      product_type: sp.product_type ?? "",
      vendor: sp.vendor ?? "",
      tags: Array.isArray(sp.tags) ? sp.tags : String(sp.tags ?? "").split(",").map((t: string) => t.trim()).filter(Boolean),
      options: (sp.options ?? []).map((o: any) => o.name).filter((n: string) => n !== "Title"),
      status: existing?.status ?? opts.status ?? "active",
      source: `shopify:${sp.id}`,
      position: pi,
      variants: sp.variants.map((v: any, i: number) => ({
        source: `shopify:${v.id}`,
        title: v.title === "Default Title" ? "Default" : v.title,
        sku: v.sku || null,
        price: toMinor(v.price, opts.currency),
        compare_at_price: v.compare_at_price ? toMinor(v.compare_at_price, opts.currency) : null,
        option1: v.option1 === "Default Title" ? null : v.option1,
        option2: v.option2 ?? null,
        option3: v.option3 ?? null,
        available: v.available !== false,
        weight_grams: v.grams ?? null,
        position: i,
      })),
    });
    r.products++;
    r.variants += sp.variants.length;

    // images: skip ones already imported (re-runs are safe)
    const have = new Set((saved.images ?? []).map((i: any) => i.r2_key));
    const imageIds = new Map<number, string>();
    for (const [ii, img] of (sp.images ?? []).entries()) {
      const ext = (/\.(\w{3,4})(\?|$)/.exec(img.src)?.[1] ?? "jpg").toLowerCase();
      const key = `products/${sp.handle}/${img.id}.${ext}`;
      try {
        if (!have.has(key)) await store.post("/media/fetch", { url: img.src, key });
        const out: any = await store.post("/images", { id: `img_sh${img.id}`, product_id: saved.id, r2_key: key, alt: img.alt ?? sp.title, position: img.position ?? ii, kind: "product", width: img.width, height: img.height });
        imageIds.set(img.id, out.id);
        r.images++;
      } catch (e: any) {
        r.warnings.push(`image ${img.src}: ${e.message}`);
      }
    }
    // point variants at their images
    const withImages = sp.variants.filter((v: any) => v.featured_image?.id && imageIds.has(v.featured_image.id));
    if (withImages.length) {
      await store.post("/products", {
        id: saved.id,
        variants: saved.variants.map((v: any) => {
          const src = sp.variants.find((x: any) => `shopify:${x.id}` === v.source);
          return { id: v.id, price: v.price, option1: v.option1, option2: v.option2, option3: v.option3, image_id: src?.featured_image?.id ? (imageIds.get(src.featured_image.id) ?? null) : v.image_id };
        }),
      });
    }
    log(`  ✓ ${sp.handle} (${sp.variants.length} variants, ${sp.images?.length ?? 0} images)`);
  }

  // ---- collections ----
  try {
    const { collections } = await getJson(f, `${base}/collections.json?limit=250`);
    for (const [ci, c] of (collections ?? []).entries()) {
      if (c.handle === "all" || c.handle === "frontpage") continue;
      const { products: members } = await getJson(f, `${base}/collections/${c.handle}/products.json?limit=250`).catch(() => ({ products: [] }));
      await store.post("/collections", { handle: c.handle, title: c.title, description_html: c.body_html ?? "", rule: { product_ids: (members ?? []).map((p: any) => p.handle) }, position: ci });
      r.collections++;
    }
  } catch (e: any) {
    r.warnings.push(`collections: ${e.message}`);
  }

  // ---- Admin API extras (pages, blog, redirects, customers) ----
  if (opts.adminToken) {
    const admin = (path: string) => getJson(f, `${base}/admin/api/${ADMIN_VERSION}/${path}`, { "X-Shopify-Access-Token": opts.adminToken! });
    try {
      const { pages } = await admin("pages.json?limit=250");
      for (const p of pages ?? []) {
        await store.post("/pages", { handle: p.handle, title: p.title, body_html: p.body_html ?? "", published: !!p.published_at, published_at: p.published_at ?? undefined });
        r.pages++;
      }
      const { blogs } = await admin("blogs.json");
      for (const b of blogs ?? []) {
        const { articles } = await admin(`blogs/${b.id}/articles.json?limit=250`);
        for (const a of articles ?? []) {
          await store.post("/pages", { kind: "post", handle: a.handle, title: a.title, body_html: a.body_html ?? "", excerpt: a.summary_html ? a.summary_html.replace(/<[^>]+>/g, "").slice(0, 300) : undefined, published: !!a.published_at, published_at: a.published_at ?? undefined });
          r.posts++;
        }
        if (b.handle !== "news") {
          await store.post("/redirects", [{ from: `/blogs/${b.handle}`, to: "/blogs/news" }]);
          r.redirects++;
        }
      }
      const { redirects } = await admin("redirects.json?limit=250");
      if (redirects?.length) {
        await store.post("/redirects", redirects.map((x: any) => ({ from: x.path, to: x.target })));
        r.redirects += redirects.length;
      }
      // Customers: keep marketing consent exactly as Shopify recorded it.
      let url = `customers.json?limit=250`;
      for (let i = 0; i < 100 && url; i++) {
        const res = await f(`${base}/admin/api/${ADMIN_VERSION}/${url}`, { headers: { "X-Shopify-Access-Token": opts.adminToken } });
        const { customers } = (await res.json()) as any;
        const batch = (customers ?? [])
          .filter((c: any) => c.email)
          .map((c: any) => ({
            email: c.email,
            name: [c.first_name, c.last_name].filter(Boolean).join(" ") || null,
            accepts_marketing: c.email_marketing_consent?.state === "subscribed",
            orders_count: c.orders_count ?? 0,
            total_spent: toMinor(c.total_spent ?? 0, opts.currency),
            country: c.default_address?.country_code ?? null,
            source: "shopify",
          }));
        if (batch.length) await store.post("/customers", batch);
        r.customers += batch.length;
        const next = /<[^>]*page_info=([^&>]+)[^>]*>;\s*rel="next"/.exec(res.headers.get("link") ?? "")?.[1];
        url = next ? `customers.json?limit=250&page_info=${next}` : "";
      }
    } catch (e: any) {
      r.warnings.push(`admin API: ${e.message} (check the token's scopes: read_content, read_online_store_navigation, read_customers)`);
    }
  } else {
    r.warnings.push("No SHOPIFY_ADMIN_TOKEN: pages, blog posts, redirects and customers were not imported. Products, images and collections were.");
  }
  await store.event("migration.shopify", `Imported ${r.products} products, ${r.images} images, ${r.collections} collections from ${opts.domain}`, r);
  return r;
}

/**
 * Copy print-on-demand mapping from the Printful store that's linked to Shopify.
 * Each Printful sync variant's external_id is the Shopify variant id we stored as `source`.
 * Print files are copied into our own media bucket so orders never depend on Shopify's CDN.
 */
export async function mapPrintful(store: StoreClient, pf: Printful, opts: { copyFiles?: boolean; log?: (s: string) => void } = {}) {
  const log = opts.log ?? (() => {});
  const ours: any[] = await store.get("/products");
  const bySource = new Map<string, { product: any; variant: any }>();
  for (const p of ours) for (const v of p.variants) if (v.source) bySource.set(v.source, { product: p, variant: v });
  let mapped = 0;
  const unmatched: string[] = [];
  const updates = new Map<string, any[]>();
  for (let offset = 0; offset < 5000; offset += 100) {
    const list = await pf.listSyncProducts(offset, 100);
    if (!list?.length) break;
    for (const sp of list) {
      const { sync_variants } = await pf.getSyncProduct(sp.id);
      for (const sv of sync_variants) {
        const hit = bySource.get(`shopify:${sv.external_id}`);
        if (!hit) {
          unmatched.push(`${sp.name} / ${sv.name}`);
          continue;
        }
        const files: { type: string; url: string }[] = [];
        for (const file of sv.files ?? []) {
          if (file.type === "preview") continue;
          let url = file.url ?? null;
          if (url && opts.copyFiles !== false) {
            const ext = (/\.(\w{3,4})(\?|$)/.exec(url)?.[1] ?? "png").toLowerCase();
            const m: any = await store.post("/media/fetch", { url, key: `print-files/${file.id ?? crypto.randomUUID()}.${ext}` }).catch(() => null);
            if (m) url = `/media/${m.key}`; // host-free: resolved and signed when an order is sent
          }
          if (url) files.push({ type: file.type ?? "default", url });
        }
        if (!files.length) unmatched.push(`${sp.name} / ${sv.name}: no downloadable print file`);
        const list2 = updates.get(hit.product.id) ?? [];
        list2.push({ id: hit.variant.id, pod_provider: "printful", pod_variant_id: String(sv.variant_id), pod_files: files, pod_options: sv.options ?? [] });
        updates.set(hit.product.id, list2);
        mapped++;
      }
      log(`  ✓ ${sp.name}`);
    }
    if (list.length < 100) break;
  }
  for (const [pid, vs] of updates) {
    const product = ours.find((p) => p.id === pid);
    await store.post("/products", {
      id: pid,
      variants: product.variants.map((v: any) => ({ ...v, ...(vs.find((u) => u.id === v.id) ?? {}) })),
    });
  }
  await store.event("migration.printful", `Mapped ${mapped} variants to Printful`, { unmatched: unmatched.slice(0, 50) });
  return { mapped, unmatched };
}
