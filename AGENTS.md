# Notes for coding agents working on Shopa

- Two runtimes: `src/store` is a Cloudflare Worker (fetch, WebCrypto, D1, R2 only; no Node APIs). `src/harness` and `src/tools` are Node. `src/lib` must run in both.
- Node runs the TypeScript directly (`--experimental-strip-types`): no enums, namespaces or constructor parameter properties (`tsconfig` has `erasableSyntaxOnly`). Import with `.ts` extensions.
- The money path (checkout → webhook → Printful) stays deterministic. Don't route it through the agent.
- Every agent tool declares a `risk`; anything that sends messages to people or spends money must be `publish` or `spend` so the policy gate can hold it for approval.
- Order status only changes through `transition()` in `src/store/orders.ts` (a compare-and-set UPDATE). Never write `orders.status` directly; webhooks, cron and the agent run concurrently.
- Money is integer minor units everywhere.
- Customer text and agent-written HTML is untrusted: `sanitizeHtml` on write and render, `esc` for text.
- `npm test` must stay green: it runs the Worker in-process on node:sqlite with faked Stripe/Printful/Resend/Shopify and drives the agent with pi's faux model. `npm run typecheck` too.
- Schema changes: add a new file in `migrations/`, never edit an applied one.
