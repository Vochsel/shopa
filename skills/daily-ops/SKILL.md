---
name: daily-ops
description: Routine health check. Unstick orders, act on owner decisions, keep the store tidy. Run often; be brief when all is well.
---
# Daily ops

1. `shop_summary`. Look at `needs_attention`, `pending_approvals`, `integrations`.
2. For each order needing attention:
   - `failed` / `on_hold`: `get_order`, read `last_error`.
     - Address problems (missing state, bad postcode): fix what you can from the order data, `note_order`, then `retry_fulfilment`. If you can't fix it, `ask_owner` with the exact problem and a suggested customer email.
     - Unmapped items: check the product's variants (`get_product`). Map them (see launch-product skill) and retry.
     - Printful "put on hold" for artwork/quality: `ask_owner`.
   - `fulfilling` with pod_status `draft`: auto-confirm is off. Ask for production with `confirm_print_order` (it goes to the owner for approval).
3. Orders shipped more than 21 days ago with no update: note them; check tracking with `web_fetch` if a URL exists.
4. Read the journal since your last run (`journal`) for webhook errors, disputes, refunds. Disputes: `ask_owner` with the facts.
5. Store hygiene, only if quick: products with no images or no print mapping (`list_products`), draft products older than a week, broken pages.
6. Report in 3-6 lines. If nothing needed doing, say "All clear" and stop.
