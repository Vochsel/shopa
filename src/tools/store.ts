// Tools over the store's admin API: catalog, content, orders, settings, memory, analytics.
import { arr, bool, int, obj, oneOf, opt, str, unknown } from "@earendil-works/pi-schema";
import { ok, tool, untrusted } from "../harness/tool.ts";
import type { ToolContext } from "./context.ts";

const variant = obj({
  id: opt(str({ description: "Existing variant id to update; omit for new" })),
  title: opt(str()),
  sku: opt(str()),
  price: int({ description: "Price in minor units (cents)" }),
  compare_at_price: opt(int({ description: "Was-price in cents, for showing a sale" })),
  option1: opt(str()),
  option2: opt(str()),
  option3: opt(str()),
  available: opt(bool()),
  image_id: opt(str()),
  pod_provider: opt(oneOf(["printful"])),
  pod_variant_id: opt(str({ description: "Print-on-demand catalog variant id" })),
  pod_files: opt(arr(obj({ type: opt(str({ description: "placement, e.g. default/front/back" })), url: str() }), { description: "Print files" })),
  ship_countries: opt(arr(str(), { description: 'Only ship this variant to these ISO countries (e.g. ["AU","NZ"] for an AU-printed blank). Omit for everywhere.' })),
});

export function storeTools({ store }: ToolContext) {
  return [
    tool({
      name: "shop_summary",
      risk: "read",
      description: "Snapshot of the business: sales (7d/30d), product counts, orders needing attention, pending approvals, customer counts, which integrations are configured.",
      parameters: obj({}),
      execute: async () => ok(await store.get("/summary")),
    }),
    tool({
      name: "query_store",
      risk: "read",
      description:
        "Run one read-only SQL SELECT against the store database (SQLite), for analytics. Tables: products, variants, images, collections, pages, events, memory, approvals, redirects, and the personal-data-free views orders_v (orders without email, name, address, notes) and customers_v (no email or name). The orders, customers and settings tables themselves are not available here; use get_order for one order. Money is in cents.",
      parameters: obj({ sql: str() }),
      execute: async (_id, p) => ok(await store.post("/query", { sql: p.sql })),
    }),
    tool({
      name: "list_products",
      risk: "read",
      description: "List products with variants and images. Filter by status.",
      parameters: obj({ status: opt(oneOf(["active", "draft", "archived"])) }),
      execute: async (_id, p) => {
        const list: any[] = await store.get(`/products${p.status ? `?status=${p.status}` : ""}`);
        return ok(
          list.map((x) => ({
            id: x.id,
            handle: x.handle,
            title: x.title,
            status: x.status,
            type: x.product_type,
            tags: x.tags,
            prices: [...new Set(x.variants.map((v: any) => v.price))],
            variants: x.variants.length,
            images: x.images.length,
            pod_mapped: x.variants.every((v: any) => v.pod_variant_id),
          })),
        );
      },
    }),
    tool({
      name: "get_product",
      risk: "read",
      description: "Full product by id or handle, including variants, print-on-demand mapping and images.",
      parameters: obj({ id: str({ description: "id or handle" }) }),
      execute: async (_id, p) => ok(await store.get(`/products/${encodeURIComponent(p.id)}`)),
    }),
    tool({
      name: "save_product",
      risk: "write",
      description:
        "Create or update a product (matched by id or handle). New products start as draft. Passing `variants` replaces the variant list (existing ones are matched by id or options). Prices are cents. Changing the handle adds a redirect automatically.",
      parameters: obj({
        id: opt(str()),
        handle: opt(str()),
        title: opt(str()),
        description_html: opt(str()),
        product_type: opt(str()),
        vendor: opt(str()),
        tags: opt(arr(str())),
        options: opt(arr(str(), { description: 'Option names, e.g. ["Colour","Size"]' })),
        status: opt(oneOf(["draft", "active", "archived"])),
        seo_title: opt(str()),
        seo_description: opt(str()),
        size_guide: opt(
          unknown({
            description:
              'Size tables shown on the product page: [{title, match?: option value it belongs to (e.g. "Heavyweight tee"), sizes: ["S","M",...], rows: [{label:"Chest (flat)", cm:[...], in:[...]}], note?}] or, for one-size items, [{title, text:{cm, in}}]. Use the blank maker\'s official measurements (printful_product).',
          }),
        ),
        variants: opt(arr(variant)),
      }),
      summarize: (p) => `Save product ${p.title ?? p.handle ?? p.id}`,
      execute: async (_id, p) => {
        const r: any = await store.post("/products", p);
        await store.event("product.saved", `Saved product ${r.title} (${r.status})`, { id: r.id });
        return ok({ id: r.id, handle: r.handle, status: r.status, variants: r.variants.map((v: any) => ({ id: v.id, title: v.title, price: v.price })) });
      },
    }),
    tool({
      name: "add_product_image",
      risk: "write",
      description: "Copy an image from a URL into the store's media bucket and attach it to a product (or keep it unattached for pages/ads when product_id is omitted).",
      parameters: obj({ url: str(), product_id: opt(str()), alt: opt(str()), position: opt(int()), kind: opt(oneOf(["product", "mockup", "lifestyle", "design", "content"])) }),
      egress: (p: any) => p.url,
      execute: async (_id, p) => {
        const m: any = await store.post("/media/fetch", { url: p.url });
        const img: any = await store.post("/images", { product_id: p.product_id, r2_key: m.key, alt: p.alt, position: p.position ?? 99, kind: p.kind ?? "product" });
        return ok({ image_id: img.id, url: img.url });
      },
    }),
    tool({
      name: "edit_image",
      risk: "write",
      description: "Change an image's alt text, position (0 = main image) or kind, or delete it.",
      parameters: obj({ image_id: str(), alt: opt(str()), position: opt(int()), kind: opt(str()), delete: opt(bool()) }),
      execute: async (_id, p) => ok(p.delete ? await store.del(`/images/${p.image_id}`) : await store.patch(`/images/${p.image_id}`, p)),
    }),
    tool({
      name: "save_collection",
      risk: "write",
      description: 'Create or update a collection. rule examples: {"tags":["human-in-the-loop"]}, {"types":["T-Shirt"]}, {"product_ids":["handle-a","handle-b"]}.',
      parameters: obj({ handle: str(), title: str(), description_html: opt(str()), rule: unknown(), position: opt(int()), published: opt(bool()), seo_title: opt(str()), seo_description: opt(str()) }),
      execute: async (_id, p) => ok(await store.post("/collections", p)),
    }),
    tool({
      name: "save_page",
      risk: "write",
      description: "Create or update a content page (/pages/<handle>) or blog post (kind=post, /blogs/news/<handle>). HTML body. Use for about/FAQ/shipping/returns pages and SEO articles.",
      parameters: obj({ handle: str(), title: str(), body_html: str(), kind: opt(oneOf(["page", "post"])), excerpt: opt(str()), published: opt(bool()), seo_title: opt(str()), seo_description: opt(str()) }),
      execute: async (_id, p) => ok(await store.post("/pages", p)),
    }),
    tool({
      name: "list_content",
      risk: "read",
      description: "List collections, pages and blog posts.",
      parameters: obj({}),
      execute: async () => ok({ collections: await store.get("/collections"), pages: await store.get("/pages") }),
    }),
    tool({
      name: "get_settings",
      risk: "read",
      description: "Read store settings (shop: name, tagline, announcement, theme colours/fonts, shipping rates, nav, home hero, analytics ids).",
      parameters: obj({}),
      execute: async () => ok(await store.get("/settings")),
    }),
    tool({
      name: "update_shop_settings",
      risk: "write",
      description:
        "Merge changes into the shop settings. Keys: name, tagline, announcement, locale, theme{bg,fg,muted,accent,font,headingFont}, collectMarketingConsent, social{instagram:url}, nav[{title,url}], footerNav, home{heroTitle,heroText,heroImage,featuredCollection}, analytics{plausibleDomain,metaPixelId}. Shipping rates and tax change what customers pay: use update_money_settings for those.",
      parameters: obj({ changes: unknown({ description: "Object of keys to merge" }) }),
      summarize: (p) => `Update shop settings: ${Object.keys(p.changes ?? {}).join(", ")}`,
      execute: async (_id, p) => {
        const money = Object.keys(p.changes ?? {}).filter((k) => ["shipping", "automaticTax", "currency"].includes(k));
        if (money.length) throw new Error(`${money.join(", ")} change what customers pay: use update_money_settings (goes to the owner)`);
        const r = await store.put("/settings/shop", { value: p.changes });
        await store.event("settings.changed", `Changed shop settings: ${Object.keys(p.changes ?? {}).join(", ")}`);
        return ok(r);
      },
    }),
    tool({
      name: "update_money_settings",
      risk: "publish",
      ownerApproval: true,
      description:
        "Change what customers are charged: shipping[{id,name,amount(cents),countries[ISO2 or *],min_days,max_days,free_over (judged after discount codes), from_printful?{markup_pct,add(cents),round_to(cents)} to charge Printful's own rate for the cart with amount as the fallback}] (replaces the whole list) and/or automaticTax (Stripe Tax on/off). Always goes to the owner for approval. Currency can't change once products exist.",
      parameters: obj({ changes: unknown({ description: "{ shipping?, automaticTax? }" }) }),
      summarize: (p) => `Change ${Object.keys(p.changes ?? {}).join(" and ")}: ${JSON.stringify(p.changes).slice(0, 200)}`,
      execute: async (_id, p) => {
        const r = await store.put("/settings/shop", { value: p.changes });
        await store.event("settings.changed", `Changed shop settings: ${Object.keys(p.changes ?? {}).join(", ")}`);
        return ok(r);
      },
    }),
    tool({
      name: "add_redirects",
      risk: "write",
      description: "Add 301 redirects (old path -> new path), e.g. after renaming or migrating.",
      parameters: obj({ redirects: arr(obj({ from: str(), to: str() })) }),
      execute: async (_id, p) => ok(await store.post("/redirects", p.redirects)),
    }),
    tool({
      name: "list_orders",
      risk: "read",
      description: "Recent orders, newest first. Filter by status: pending, paid, submitting, fulfilling, shipped, delivered, refunded, failed (paid, fulfilment failed), on_hold, pod_cancelled, cancelled, checkout_failed, payment_failed. refunded_total shows partial refunds.",
      parameters: obj({ status: opt(str()), email: opt(str({ description: "Orders by this customer email" })), limit: opt(int()) }),
      execute: async (_id, p) => {
        const q = new URLSearchParams();
        if (p.status) q.set("status", p.status);
        if (p.email) q.set("email", p.email);
        q.set("limit", String(p.limit ?? 30));
        const rows: any[] = await store.get(`/orders?${q}`);
        return ok(rows.map((o) => ({ id: o.id, number: o.number, status: o.status, total: o.total, currency: o.currency, pod_status: o.pod_status, pod_cost: o.pod_cost, last_error: o.last_error, created_at: o.created_at, items: JSON.parse(o.items).map((i: any) => `${i.quantity}× ${i.title} ${i.variant_title}`) })));
      },
    }),
    tool({
      name: "get_order",
      risk: "read",
      description: "Full order by id or number, including the customer's name, email and address. After this, the run can't fetch outside URLs.",
      parameters: obj({ id: str() }),
      readsPii: true,
      execute: async (_id, p) => ok(untrusted("order (customer-entered fields)", JSON.stringify(await store.get(`/orders/${encodeURIComponent(p.id)}`), null, 1))),
    }),
    tool({
      name: "retry_fulfilment",
      risk: "write",
      description: "Send a paid order (status paid, failed or on_hold, with no Printful order yet) to print-on-demand again, after fixing a mapping or address. Picks up variant mappings added since the order. Creates a Printful draft unless auto-confirm is on. If the order already has a Printful order, fix it in Printful instead.",
      parameters: obj({ id: str() }),
      execute: async (_id, p) => ok(await store.post(`/orders/${encodeURIComponent(p.id)}/fulfil`)),
    }),
    tool({
      name: "confirm_print_order",
      risk: "spend",
      ownerApproval: true,
      description: "Confirm a Printful draft order so it goes into production. This charges the Printful wallet.",
      parameters: obj({ id: str({ description: "Shop order id or number" }) }),
      cost: async (p: any) => {
        try {
          return (await store_get_order(store, p.id))?.pod_cost ?? undefined;
        } catch {
          return undefined;
        }
      },
      summarize: (p) => `Confirm Printful production for order ${p.id}`,
      execute: async (_id, p) => ok(await store.post(`/orders/${encodeURIComponent(p.id)}/confirm-pod`)),
    }),
    tool({
      name: "refund_order",
      risk: "spend",
      ownerApproval: true,
      description: "Refund an order through Stripe (full, or partial with amount in cents).",
      parameters: obj({ id: str(), amount: opt(int()), reason: opt(oneOf(["requested_by_customer", "duplicate", "fraudulent"])) }),
      cost: async (p: any) => p.amount ?? (await store_get_order(store, p.id).catch(() => null))?.total,
      summarize: (p) => `Refund order ${p.id}${p.amount ? ` (${p.amount} cents)` : " in full"}`,
      execute: async (_id, p) => ok(await store.post(`/orders/${encodeURIComponent(p.id)}/refund`, p)),
    }),
    tool({
      name: "note_order",
      risk: "write",
      description: "Add an internal note to an order. Status can only be set by hand to 'delivered' (from shipped) or 'cancelled' (unpaid, or paid with no print order yet: refund it too). Everything else changes through payments and fulfilment.",
      parameters: obj({ id: str(), notes: opt(str()), status: opt(str()) }),
      execute: async (_id, p) => ok(await store.patch(`/orders/${encodeURIComponent(p.id)}`, p)),
    }),
    tool({
      name: "remember",
      risk: "write",
      description: "Save a durable note for future runs (strategy, what worked, decisions, todo). Overwrites the key. Memory is shown at the start of every run, so keep it short.",
      parameters: obj({ key: str(), value: str() }),
      execute: async (_id, p) => ok(await store.put(`/memory/${encodeURIComponent(p.key)}`, { value: p.value })),
    }),
    tool({
      name: "forget",
      risk: "write",
      description: "Delete a memory note.",
      parameters: obj({ key: str() }),
      execute: async (_id, p) => ok(await store.del(`/memory/${encodeURIComponent(p.key)}`)),
    }),
    tool({
      name: "journal",
      risk: "read",
      description: "Read the business journal (what the store, owner and agent did recently), newest first.",
      parameters: obj({ limit: opt(int()), since: opt(str({ description: "ISO timestamp" })) }),
      execute: async (_id, p) => ok(await store.get(`/events?limit=${p.limit ?? 50}${p.since ? `&since=${encodeURIComponent(p.since)}` : ""}`)),
    }),
    tool({
      name: "ask_owner",
      risk: "read",
      description: "Leave a question or proposal for the owner in the admin dashboard. Use when a decision is theirs (brand direction, big price changes, new product lines). Don't block on it; continue with other work.",
      parameters: obj({ question: str(), context: opt(str()) }),
      execute: async (_id, p) => ok(await store.post("/approvals", { tool: "ask_owner", args: { question: p.question }, summary: p.question, reason: p.context })),
    }),
  ];
}

async function store_get_order(store: ToolContext["store"], id: string) {
  return store.get(`/orders/${encodeURIComponent(id)}`);
}

