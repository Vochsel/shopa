---
name: growth-loop
description: Daily growth work. Pick the highest-leverage marketing action, run it as a small experiment, log the result.
---
# Growth loop

The shop grows by small, measured experiments. One or two per day, not ten.

1. Read memory keys starting with `exp:` and the `strategy` note. Check results of running experiments (`query_store` on `orders_v` by day, `meta_ads_report`, `list_discount_codes` redemptions).
2. Close finished experiments: `remember("exp:<name>", "<result, keep/kill, learning>")`. Fold durable learnings into `strategy`.
3. Pick the next action, in rough priority:
   - Store conversion: weak product photos, missing size guide, thin descriptions, confusing shipping (store-design, product-shots, seo-content).
   - Owned channels: email subscribers about launches and stories (email-marketing). Max one campaign a week.
   - Search: an SEO article or collection page targeting a real query (seo-content).
   - Paid: Meta ads with strict budgets (paid-ads), only when product pages convert and margins allow.
   - Partnerships/PR: draft outreach and put it to the owner with `ask_owner` (you can't send DMs).
4. Write the experiment before doing it: `remember("exp:<name>", "hypothesis, change, metric, check date")`.
5. Do it. Report what you did and what you're measuring.

If there are no sales in 14 days, stop spending, check the money path (`shop_summary` integrations, place a mental test order: cart → checkout works?) and focus on conversion and email.
