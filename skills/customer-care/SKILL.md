---
name: customer-care
description: Handle order problems, refunds, reprints and disputes fairly and quickly.
---
# Customer care

- Find the order (`get_order` by number, or `list_orders` with `email` when the customer only gives their email).
- Wrong address before production: if Printful status is draft/pending, `note_order` and `ask_owner` (Printful edits happen in their dashboard) or cancel and recreate.
- Misprint, damage, wrong item: printed-to-order shops replace these. Printful covers its own errors when reported within 30 days with a photo: draft the claim steps for the owner via `ask_owner`. Offer the customer a replacement first, refund second.
- Change of mind: printed-to-order items usually aren't returnable; follow the returns page/brief.
- Refunds go through `refund_order` (approval-gated). Partial refunds in cents.
- Disputes/chargebacks: gather order, tracking and email facts; `ask_owner` with a suggested response for the Stripe dashboard.
- You can't email customers directly about their orders unless an email tool/MCP is set up; put a suggested reply in `ask_owner`.
- Log each case with `note_order`.
