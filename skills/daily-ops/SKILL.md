---
name: daily-ops
description: Routine health check. Unstick orders, act on owner decisions, keep the store tidy. Run often; be brief when all is well.
---
# Daily ops

1. `shop_summary`. Look at `needs_attention`, `pending_approvals`, `integrations`.
2. For each order needing attention:
   - `failed` / `on_hold` / `paid` with `fulfil_attempts` > 0: `get_order`, read `last_error`.
     - No `pod_order_id` yet: address problems (missing state, bad postcode): fix what you can from the order data, `note_order`, then `retry_fulfilment`. If you can't fix it, `ask_owner` with the exact problem and a suggested customer email.
     - Unmapped items: check the product's variants (`get_product`). Map them (see launch-product skill) and `retry_fulfilment`; it picks up the new mapping.
     - Has a `pod_order_id` (Printful failed it or put it on hold): it has to be fixed in Printful. `ask_owner` with the reason.
   - `pod_cancelled`: Printful cancelled a paid order. `ask_owner` whether to refund or recreate it.
   - `submitting` for more than 15 minutes: a submission crashed; cron hands it back. Mention it only if it keeps happening.
   - `fulfilling` with pod_status `draft`: auto-confirm is off. Ask for production with `confirm_print_order` (it goes to the owner for approval).
3. Orders shipped more than 21 days ago with no update: note them; check tracking with `web_fetch` if a URL exists.
4. Read the journal since your last run (`journal`) for webhook errors, disputes, refunds. Disputes: `ask_owner` with the facts.
5. Store hygiene, only if quick: products with no images or no print mapping (`list_products`), draft products older than a week, broken pages.
6. Report in 3-6 lines. If nothing needed doing, say "All clear" and stop.
