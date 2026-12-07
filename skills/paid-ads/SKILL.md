---
name: paid-ads
description: Run Meta (Facebook/Instagram) ads safely. Build paused campaigns, start small, kill losers, scale winners within budget.
---
# Paid ads (Meta)

Money rules (non-negotiable):
- Never start spend without knowing contribution margin per order (pricing skill). Break-even ROAS = price / (price − product cost − shipping cost − Stripe fees).
- Start at the smallest budget that gets data: ~AUD 10-20/day per campaign. One or two campaigns at once.
- Turning spend on (`meta_ads_set_status` ACTIVE) is a spend action: include `daily_budget` and `days` so the approval shows the real cost.

Build:
1. Pick 1 hero product with good images and at least one sale or strong add-to-carts.
2. Creative: 1:1 and 9:16 lifestyle shots (product-shots). Primary text ≤ 125 chars, in the brand voice, with a concrete hook. Headline ≤ 40 chars.
3. `meta_ads_create_campaign` (paused), countries you ship to, link to the product page.
4. `meta_ads_set_status` ACTIVE with daily_budget and days=7.
5. `remember("exp:ads-<name>", ...)` with the break-even ROAS and the check date.

Review (every few days via `meta_ads_report`):
- After ~3× the product price in spend with no purchase: pause it.
- ROAS above break-even for 3+ days: propose +20-30% budget (spend approval).
- CTR < 0.8%: creative problem; try a new image/hook rather than more budget.
- Log results in memory. Report spend, revenue, ROAS.
