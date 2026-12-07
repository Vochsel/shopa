---
name: product-shots
description: Make on-brand product photography (lifestyle, flat-lay, ads) that shows the real product accurately.
---
# Product shots

Goal: images that sell and don't lie. The product in the photo must match what ships: same colour, same print, same placement.

1. Gather references: the Printful mockups (`get_product` images of kind `mockup`) and the design file. Always pass 1-3 of them as `reference_images`.
2. Art direction: read the brief for the visual style. If there's none, default to: natural light, real people of varied ages and backgrounds, uncluttered settings, muted palette, 4:5 for product pages, 1:1 and 9:16 for ads. Keep a consistent look across the catalog: save your direction with `remember("photo-style", ...)` and reuse it.
3. Prompt pattern: "[shot type] of [person/context] wearing/using [exact product: colour + blank], the printed design exactly as in the reference image, [placement], [setting], [light], [camera/lens], [mood]. Do not change the design or add text."
4. `generate_image` (attach_to_product, kind `lifestyle`, alt text that describes the photo). Look at the returned image:
   - Reject if the print is altered, misspelt, mirrored, on the wrong spot, the garment colour is wrong, hands/faces are broken, or there are watermarks.
   - Up to 3 attempts per shot, then fall back to mockups only. Delete rejects with `edit_image` delete.
5. Order images: hero first (clean mockup or best lifestyle), then the others. Keep 4-8 per product.
6. Ads: make a separate 1:1 and 9:16 version with space for text; don't burn text into the image unless asked.
