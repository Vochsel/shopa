// Print-on-demand catalog, costs and mockups (Printful) + Stripe money tools.
import { arr, int, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { Printful } from "../lib/printful.ts";
import { Stripe } from "../lib/stripe.ts";
import { ok, tool } from "../harness/tool.ts";
import { need, type ToolContext } from "./context.ts";

export function commerceTools(ctx: ToolContext) {
  const pf = () => {
    const [token] = need(ctx.env, "PRINTFUL_TOKEN");
    return new Printful(token, ctx.env.PRINTFUL_STORE_ID);
  };
  const stripe = () => new Stripe(need(ctx.env, "STRIPE_SECRET_KEY")[0]);
  let catalog: any[] | null = null;

  return [
    tool({
      name: "printful_catalog_search",
      risk: "read",
      description: "Search Printful's blank-product catalog (tees, hoodies, mugs, totes, posters...). Returns catalog product ids to use with printful_product.",
      parameters: obj({ query: str({ description: "e.g. 'heavyweight tee', 'tote', 'embroidered cap'" }) }),
      execute: async (_id, p) => {
        catalog ??= await pf().catalogProducts();
        const words = p.query.toLowerCase().split(/\s+/).filter(Boolean);
        const hits = catalog!
          .filter((c) => words.every((w: string) => `${c.title} ${c.type_name} ${c.brand} ${c.model}`.toLowerCase().includes(w)))
          .slice(0, 25)
          .map((c) => ({ id: c.id, title: c.title, type: c.type_name, brand: c.brand, model: c.model, variants: c.variant_count, techniques: c.techniques?.map((t: any) => t.key) }));
        return ok(hits.length ? hits : `No match for "${p.query}". Try fewer words.`);
      },
    }),
    tool({
      name: "printful_product",
      risk: "read",
      description: "Variants (colour, size, base cost in USD, stock) and print placements/file sizes for a Printful catalog product.",
      parameters: obj({ product_id: int(), colour: opt(str({ description: "Only variants whose colour contains this" })) }),
      execute: async (_id, p) => {
        const r: any = await pf().catalogProduct(p.product_id);
        const files: any = await pf()
          .printfiles(p.product_id)
          .catch(() => null);
        const variants = r.variants
          .filter((v: any) => !p.colour || String(v.color).toLowerCase().includes(p.colour.toLowerCase()))
          .map((v: any) => ({ id: v.id, name: v.name, colour: v.color, size: v.size, cost: v.price, in_stock: v.in_stock }));
        return ok({ product: { id: r.product.id, title: r.product.title, description: r.product.description?.slice(0, 600) }, placements: files?.available_placements, printfiles: files?.printfiles, variants });
      },
    }),
    tool({
      name: "printful_shipping_cost",
      risk: "read",
      description: "What Printful charges us to ship given variants to a country. Use with the variant cost to work out margins and set shipping rates.",
      parameters: obj({ country: str({ description: "ISO-2, e.g. AU" }), items: arr(obj({ variant_id: int(), quantity: int() })), currency: opt(str()) }),
      execute: async (_id, p) => ok(await pf().shippingRates({ country_code: p.country }, p.items, p.currency)),
    }),
    tool({
      name: "printful_mockups",
      risk: "write",
      description:
        "Render realistic product mockups from a design file with Printful's mockup generator, copy them into the store, and optionally attach them to a product. design_url must be publicly reachable (e.g. a /media/ URL on the store).",
      parameters: obj({
        catalog_product_id: int(),
        variant_ids: arr(int(), { description: "Catalog variant ids (one per colour is enough)" }),
        design_url: str(),
        placement: opt(str({ description: "front (default), back, embroidery_chest_left, default..." })),
        attach_to_product: opt(str({ description: "Shop product id/handle to attach the mockups to" })),
      }),
      execute: async (_id, p, signal) => {
        const client = pf();
        const designUrl = p.design_url.startsWith("/") ? `${ctx.store.baseUrl}${p.design_url}` : p.design_url;
        const { task_key } = await client.createMockupTask(p.catalog_product_id, { variant_ids: p.variant_ids, format: "jpg", files: [{ placement: p.placement ?? "front", image_url: designUrl }] });
        let task: any;
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 3000));
          if (signal?.aborted) throw new Error("aborted");
          task = await client.mockupTask(task_key);
          if (task.status !== "pending") break;
        }
        if (task?.status !== "completed") throw new Error(`mockup task ${task?.status ?? "timed out"}: ${task?.error ?? ""}`);
        const urls: string[] = task.mockups.flatMap((m: any) => [m.mockup_url, ...(m.extra ?? []).map((e: any) => e.url)]);
        const saved: { image_id?: string; url: string }[] = [];
        for (const [i, url] of urls.slice(0, 8).entries()) {
          const m: any = await ctx.store.post("/media/fetch", { url });
          if (p.attach_to_product) {
            const product: any = await ctx.store.get(`/products/${encodeURIComponent(p.attach_to_product)}`);
            const img: any = await ctx.store.post("/images", { product_id: product.id, r2_key: m.key, alt: product.title, position: 50 + i, kind: "mockup" });
            saved.push({ image_id: img.id, url: img.url });
          } else saved.push({ url: `/media/${m.key}` });
        }
        return ok({ mockups: saved });
      },
    }),
    tool({
      name: "stripe_balance",
      risk: "read",
      description: "Stripe balance (available and pending) and the most recent payouts/charges.",
      parameters: obj({}),
      execute: async () => {
        const s = stripe();
        const [balance, txns] = await Promise.all([s.balance(), s.listBalanceTransactions({ limit: 20 })]);
        return ok({ balance, recent: txns.data.map((t: any) => ({ type: t.type, amount: t.amount, fee: t.fee, net: t.net, currency: t.currency, created: new Date(t.created * 1000).toISOString(), description: t.description })) });
      },
    }),
    tool({
      name: "create_discount_code",
      risk: "publish",
      description: "Create a Stripe promotion code customers can enter at checkout (percent or fixed amount off).",
      parameters: obj({
        code: str({ description: "e.g. LAUNCH15" }),
        percent_off: opt(num()),
        amount_off: opt(int({ description: "cents, needs currency" })),
        currency: opt(str()),
        max_redemptions: opt(int()),
        expires_in_days: opt(int()),
        duration: opt(oneOf(["once", "forever"])),
      }),
      summarize: (p) => `Create discount code ${p.code} (${p.percent_off ? `${p.percent_off}%` : `${p.amount_off} cents`} off)`,
      execute: async (_id, p) => {
        const s = stripe();
        const coupon = await s.createCoupon({ percent_off: p.percent_off, amount_off: p.amount_off, currency: p.amount_off ? (p.currency ?? "aud").toLowerCase() : undefined, duration: p.duration ?? "once", name: p.code });
        const promo = await s.createPromotionCode({
          coupon: coupon.id,
          code: p.code,
          max_redemptions: p.max_redemptions,
          expires_at: p.expires_in_days ? Math.floor(Date.now() / 1000) + p.expires_in_days * 86400 : undefined,
        });
        await ctx.store.event("discount.created", `Discount code ${p.code} created`, { promo: promo.id });
        return ok({ code: promo.code, id: promo.id });
      },
    }),
    tool({
      name: "list_discount_codes",
      risk: "read",
      description: "Active Stripe promotion codes and how often they were used.",
      parameters: obj({}),
      execute: async () => {
        const r = await stripe().listPromotionCodes();
        return ok(r.data.map((c: any) => ({ code: c.code, times_redeemed: c.times_redeemed, max: c.max_redemptions, expires_at: c.expires_at, percent_off: c.coupon?.percent_off, amount_off: c.coupon?.amount_off })));
      },
    }),
  ];
}
