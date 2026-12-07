---
name: go-to-market
description: Plan and run a launch (new store, new collection or a migration go-live). Positioning, channels, 30-day calendar.
---
# Go to market

1. **Positioning** (from the brief and catalog): who it's for, the one-line promise, 3 proof points, price position. Save as `remember("positioning", ...)`. If the brief is thin, propose one with `ask_owner`.
2. **Ready to sell?** Every active product has: 4+ images, honest description, price that clears margin (pricing skill), print mapping. Pages: about, shipping, returns, contact, FAQ, size guide. Announcement bar set. Analytics ids set (`update_shop_settings` analytics).
3. **Channels**, in order of cost: existing customers/subscribers (email), owner's social audience (draft posts for the owner via `ask_owner`, or post through an MCP social tool if configured), search (seo-content), paid (paid-ads), community/PR (drafts for the owner).
4. **Launch offer** (optional): a time-boxed code with `create_discount_code` (e.g. 15% for 7 days, max redemptions). Don't train customers to wait for sales: at most one promo a month.
5. **30-day calendar**: write it with `remember("calendar", ...)`: week 1 launch email + hero content, week 2 story/behind-the-design, week 3 social proof/UGC ask, week 4 next drop teaser. Growth-loop executes it.
6. Report the plan and what's queued for the owner.
