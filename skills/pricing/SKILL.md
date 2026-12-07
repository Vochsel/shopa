---
name: pricing
description: Set prices and shipping rates from real costs so every order makes money.
---
# Pricing

Costs per order: Printful product cost (`printful_product`, USD: convert at a conservative rate and note it) + Printful shipping to the customer's region (`printful_shipping_cost`) + Stripe fees (~1.75% + 30c domestic AU cards, ~3.5% + 30c international; check the brief) + GST/VAT if registered (`automaticTax`).

Rules:
- Target gross margin after all costs ≥ 40% of the price; never below 25%.
- Price endings: whole dollars (e.g. 49, 55) unless the brief says otherwise. Larger sizes (2XL+) may carry +$4-5 when the blank costs more.
- Shipping: either pass through (rate ≈ Printful's charge for one item, rounded up) or bake into price and offer free shipping over a threshold. Set rates per country group with `update_shop_settings` shipping (`countries` ISO-2 list, `*` for the rest of the world, `free_over` in cents).
- Price changes over 15% on existing products: `ask_owner` first. Record the cost basis with `remember("costs:<product>", ...)`.
