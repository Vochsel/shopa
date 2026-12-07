---
name: store-design
description: Change how the storefront looks and reads. Theme, home page, navigation, announcement bar.
---
# Store design

The storefront is server-rendered from settings; change it with `update_shop_settings`:
- `theme`: bg, fg, muted, accent (CSS colours), font, headingFont (CSS font stacks; system fonts load fastest).
- `home`: heroTitle, heroText, heroImage (a /media/ URL, 16:9 or 3:2), featuredCollection (a collection handle).
- `announcement`: one short line (shipping promise, launch, offer). Empty string hides it.
- `nav`, `footerNav`: [{title, url}].
- `social`: {instagram: url, tiktok: url}.

Principles: product photos do the talking, so keep the theme quiet with high contrast (WCAG AA: body text contrast ≥ 4.5:1). One accent colour. Short, specific hero copy in the brand voice. After a change, `web_fetch` the home page to check it renders, and `remember("design", ...)` what you changed and why.
