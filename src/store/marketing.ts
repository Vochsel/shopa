// Email consent on the storefront: double opt-in newsletter signup and RFC 8058 one-click
// unsubscribe. A GET on an unsubscribe link only shows a button (mail scanners follow links);
// the POST, from that button or from the mail client's one-click, does the unsubscribing.
import { sendEmail } from "../lib/email.ts";
import { esc, id } from "../lib/util.ts";
import { timingSafeEqual } from "../lib/stripe.ts";
import { first, logEvent, run } from "./db.ts";
import type { Env } from "./env.ts";

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const EMAIL = /^[^\s@<>"']{1,64}@[^\s@<>"']{1,190}\.[a-z]{2,}$/i;

async function customerWithToken(env: Env, email: string, token: string) {
  if (!email || !token) return null;
  const c = await first(env.DB, "SELECT * FROM customers WHERE email = ?", email.toLowerCase());
  return c?.unsubscribe_token && timingSafeEqual(String(c.unsubscribe_token), token) ? c : null;
}

export type Page = (title: string, body: string, status?: number) => Response;

export async function unsubscribe(env: Env, req: Request, url: URL, page: Page): Promise<Response> {
  const email = (url.searchParams.get("e") ?? "").toLowerCase();
  const token = url.searchParams.get("t") ?? "";
  const c = await customerWithToken(env, email, token);
  if (!c) return page("Unsubscribe", `<section class="hero"><h1>That link doesn't look right</h1><p>Reply to any of our emails and we'll take you off the list by hand.</p></section>`, 400);
  if (req.method === "POST") {
    await run(env.DB, `UPDATE customers SET accepts_marketing = 0, unsubscribed_at = COALESCE(unsubscribed_at, ${NOW}) WHERE email = ?`, c.email);
    await logEvent(env.DB, "marketing.unsubscribed", "A customer unsubscribed from marketing email", {}, "customer");
    const body = await req.text().catch(() => "");
    if (body.includes("List-Unsubscribe=One-Click")) return new Response("unsubscribed", { status: 200 });
    return page("Unsubscribed", `<section class="hero"><h1>You're unsubscribed</h1><p>You won't get marketing emails from us any more. Order emails still arrive.</p></section>`);
  }
  const q = `?e=${encodeURIComponent(email)}&t=${encodeURIComponent(token)}`;
  return page(
    "Unsubscribe",
    `<section class="hero"><h1>Unsubscribe ${esc(email)}?</h1><form method="post" action="/unsubscribe${esc(q)}"><button class="btn">Unsubscribe</button></form></section>`,
  );
}

/** POST /api/subscribe {email}: send a confirmation link; marketing starts only once it's clicked. */
export async function subscribe(env: Env, req: Request, base: string, shopName: string): Promise<Response> {
  const body: any = await req.json().catch(async () => Object.fromEntries((await req.formData().catch(() => new FormData())) as any));
  const email = String(body?.email ?? "").trim().toLowerCase();
  if (!EMAIL.test(email)) return Response.json({ error: "That email doesn't look right." }, { status: 400 });
  if (body?.website) return Response.json({ ok: true }); // honeypot
  await run(
    env.DB,
    `INSERT INTO customers (email, accepts_marketing, source, unsubscribe_token) VALUES (?, 0, 'newsletter', ?) ON CONFLICT(email) DO NOTHING`,
    email,
    id("u"),
  );
  const c = await first(env.DB, "SELECT * FROM customers WHERE email = ?", email);
  if (c.accepts_marketing) return Response.json({ ok: true, message: "You're already on the list." });
  // One confirmation a day per address, so the form can't be used to spam someone.
  const claimed = await run(env.DB, `UPDATE customers SET confirm_sent_at = ${NOW} WHERE email = ? AND (confirm_sent_at IS NULL OR confirm_sent_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day'))`, email);
  if (Number(claimed.meta?.changes ?? 0) === 1 && env.RESEND_API_KEY && env.EMAIL_FROM) {
    const link = `${base}/subscribe/confirm?e=${encodeURIComponent(email)}&t=${encodeURIComponent(c.unsubscribe_token)}`;
    await sendEmail(env.RESEND_API_KEY, env.EMAIL_FROM, {
      to: email,
      subject: `Confirm your ${shopName} subscription`,
      html: `<p>Someone (hopefully you) asked to get emails from ${esc(shopName)}.</p><p><a href="${esc(link)}">Yes, sign me up</a></p><p style="color:#777">If it wasn't you, ignore this and nothing happens.</p>`,
    }).catch((e) => console.error("subscribe confirmation failed", e?.message));
  }
  return Response.json({ ok: true, message: "Check your inbox to confirm." });
}

export async function confirmSubscription(env: Env, req: Request, url: URL, page: Page): Promise<Response> {
  const c = await customerWithToken(env, (url.searchParams.get("e") ?? "").toLowerCase(), url.searchParams.get("t") ?? "");
  if (!c) return page("Subscribe", `<section class="hero"><h1>That link doesn't look right</h1></section>`, 400);
  if (req.method !== "POST") {
    return page("Confirm", `<section class="hero"><h1>Confirm your subscription</h1><form method="post"><button class="btn">Yes, sign me up</button></form></section>`);
  }
  await run(env.DB, "UPDATE customers SET accepts_marketing = 1, unsubscribed_at = NULL WHERE email = ?", c.email);
  await logEvent(env.DB, "marketing.subscribed", "A new subscriber confirmed their email", {}, "customer");
  return page("Subscribed", `<section class="hero"><h1>You're on the list</h1><p>Thanks. We email rarely.</p></section>`);
}
