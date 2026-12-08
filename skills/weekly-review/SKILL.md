---
name: weekly-review
description: Weekly business review. P&L, what worked, what didn't, next week's plan, saved to memory.
---
# Weekly review

1. Numbers (`query_store` on `orders_v` and `customers_v`), last 7 days vs the 7 before: orders, revenue, AOV, refunds, Printful cost (`pod_cost`), shipping charged, top products, new subscribers. Ads spend and ROAS (`meta_ads_report` last_7d) if running. Stripe balance (`stripe_balance`).
2. Contribution: revenue − Printful cost − ad spend − ~3% fees. Say it plainly.
3. Experiments: close any due ones (growth-loop). Update `strategy` with what you learned.
4. Next week: 3 priorities. `remember("plan:week", ...)`.
5. Report to the owner in under 150 words: the numbers, one insight, the plan, anything waiting for them. Post it as an `ask_owner` item titled "Weekly review" only if a decision is needed; the run report itself lands in the journal.
