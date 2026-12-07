---
name: migrate-from-shopify
description: Move a Shopify store (with Printful) onto this store without losing URLs, products, print files, customers or SEO.
---
# Migrate from Shopify

Steps you can do:
1. `import_from_shopify` with the domain. Re-runnable. Without SHOPIFY_ADMIN_TOKEN only products, images and collections come across.
2. `map_printful_products` (needs PRINTFUL_TOKEN and PRINTFUL_SHOPIFY_STORE_ID, the Printful store connected to Shopify). Check the result: every active variant should have `pod_variant_id` and `pod_files`. List unmatched ones and fix them by hand from `printful_product`, or `ask_owner`.
3. Check: `list_products` (all `pod_mapped: true`), open 3 product pages (`web_fetch` <store>/products/<handle>), view hero images, compare prices to the old site (`web_fetch` https://<domain>/products/<handle>.json).
4. Pages: if they weren't imported, recreate about/shipping/returns/contact/FAQ from the old site with `web_fetch` + `save_page` (keep the same handles).
5. Settings: shop name, tagline, announcement, theme colours close to the old brand, nav, footer nav, shipping rates matching the old ones (`update_shop_settings`). Social links.
6. Redirects for anything whose URL changed (`add_redirects`). Shopify paths that already work: /products/x, /collections/x, /collections/x/products/y, /pages/x, /blogs/news/x.
7. Report a go-live checklist for the owner (below) with anything still missing.

Owner-only steps (never do these yourself; list them):
- Stripe account live, `shopa setup` run with live keys, a real test order placed and refunded.
- A new Printful store of type "Manual order / API" (PRINTFUL_STORE_ID) with billing set; webhooks set by `shopa setup`.
- Point the domain to Cloudflare (custom domain on the Worker), set PUBLIC_URL, re-run setup.
- Keep Shopify open for a week or two (pause Printful's Shopify sync so orders don't double), then cancel.
