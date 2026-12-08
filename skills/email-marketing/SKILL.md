---
name: email-marketing
description: Write and send email campaigns to opted-in subscribers. Launches, stories, restocks. Always test first.
---
# Email marketing

- Only people who opted in get marketing (the tool enforces this). Never import or email lists from elsewhere.
- Cadence: at most one campaign a week; launches and genuinely new things beat discounts.
- Structure: subject ≤ 45 chars, specific not clickbait; preview text that adds info; one idea; 1 hero image (absolute URL from the store: `<store>/media/...`); 60-150 words; one clear button linking to the product/collection; sign off in the brand voice.
- HTML: simple, inline styles, max-width 560px, alt text on images, no external CSS or scripts.
- Process:
  1. Draft. `send_email_campaign` with `test_to` = the owner's address (from the brief or ask). Look at it.
  2. Send to everyone (this goes to approval unless autonomy is auto).
  3. `remember("exp:email-<date>", "subject, angle, check revenue in 3 days")`. Later, check orders in the 72h after the send with `query_store` on `orders_v`.
