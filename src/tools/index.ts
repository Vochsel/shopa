import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import { Printful } from "../lib/printful.ts";
import { importShopify, mapPrintful, shopifyAdmin } from "../harness/importer.ts";
import { ok, tool, type ShopTool } from "../harness/tool.ts";
import { commerceTools } from "./commerce.ts";
import { need, type ToolContext } from "./context.ts";
import { creativeTools } from "./creative.ts";
import { marketingTools } from "./marketing.ts";
import { storeTools } from "./store.ts";

export type { ToolContext } from "./context.ts";

function migrationTools(ctx: ToolContext): ShopTool[] {
  return [
    tool({
      name: "import_from_shopify",
      risk: "write",
      description: "Import products, variants, images and collections from a Shopify store (plus pages, blog, policies, redirects and customers when Shopify Admin access is set up: SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET + SHOPIFY_STORE, or SHOPIFY_ADMIN_TOKEN). Safe to re-run.",
      parameters: obj({ domain: str({ description: "e.g. unprompted.clothing" }), as_draft: opt(bool()) }),
      execute: async (_id, p) => {
        const settings: any = await ctx.store.get("/settings/shop").catch(() => null);
        const summary: any = await ctx.store.get("/summary");
        return ok(await importShopify(ctx.store, { domain: p.domain, currency: settings?.currency ?? summary.shop.currency, admin: await shopifyAdmin(ctx.env, p.domain, ctx.fetch), status: p.as_draft ? "draft" : "active", fetch: ctx.fetch }));
      },
    }),
    tool({
      name: "map_printful_products",
      risk: "write",
      description: "Copy Printful product/print-file mapping from the Printful store linked to Shopify (PRINTFUL_SHOPIFY_STORE_ID) onto imported variants, so orders print the same designs.",
      parameters: obj({}),
      execute: async () => {
        const [token] = need(ctx.env, "PRINTFUL_TOKEN");
        const pf = new Printful(token, ctx.env.PRINTFUL_SHOPIFY_STORE_ID ?? ctx.env.PRINTFUL_STORE_ID);
        return ok(await mapPrintful(ctx.store, pf));
      },
    }),
  ];
}

export function shopTools(ctx: ToolContext): ShopTool[] {
  return [...storeTools(ctx), ...commerceTools(ctx), ...creativeTools(ctx), ...marketingTools(ctx), ...migrationTools(ctx)];
}
