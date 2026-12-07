---
name: launch-product
description: Take a design or idea to a live, print-on-demand product with mockups, photos, copy and pricing.
---
# Launch a product

Inputs: a design file URL (or an idea to make one), and a product type. If the brief has a design system (fonts, colours, "design-00N" numbering, edition tags), follow it.

1. **Blank**: `printful_catalog_search` (e.g. "heavyweight tee", "tote", "mug 11oz"). Prefer blanks the shop already uses (check existing products' `pod_variant_id` with `query_store`). `printful_product` for colours, sizes, base cost and placements.
2. **Artwork**: the design must be a print-ready PNG (transparent background, at least the placement's printfile size, 150+ DPI). If you only have an idea, use `generate_image` with kind `design`, then `view_image` to check every letter. Text in AI art is often wrong: if anything is misspelt or off-brand, regenerate or `ask_owner` for the file. Never publish artwork you haven't looked at.
3. **Price**: follow the pricing skill. Variant prices in cents; larger sizes can cost more.
4. **Create** with `save_product` (status `draft`): title, `description_html` (what it is, fit, material from the Printful description, care, "printed to order"), product_type, tags (design tag + type + collection tags), options (e.g. ["Colour","Size"]), and one variant per colour × size with `pod_provider: "printful"`, `pod_variant_id` (catalog variant id), `pod_files: [{type: "<placement>", url: "<design url>"}]`.
5. **Mockups**: `printful_mockups` with one variant per colour, attach to the product. Then the product-shots skill for 1-2 lifestyle images.
6. **Check**: `get_product`: every variant has a price and a mapping; images in a sensible order (`edit_image` position 0 = hero). `view_image` the hero.
7. **Publish**: `save_product` status `active`. Add it to the right collection (`save_collection`).
8. **Tell people**: hand off to growth-loop (email subscribers, social, ads) and `remember` the launch date and design id.
