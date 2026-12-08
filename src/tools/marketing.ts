// Go-to-market: email to subscribers, Meta (Facebook/Instagram) ads, web research.
import { arr, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { sendEmail } from "../lib/email.ts";
import { MetaAds } from "../lib/meta-ads.ts";
import { esc, stripHtml } from "../lib/util.ts";
import { ok, tool, untrusted } from "../harness/tool.ts";
import { safeFetch } from "../lib/safe-fetch.ts";
import { need, type ToolContext } from "./context.ts";

export function marketingTools(ctx: ToolContext) {
  const meta = () => {
    const [token, account] = need(ctx.env, "META_ACCESS_TOKEN", "META_AD_ACCOUNT_ID");
    return new MetaAds(token, account.replace(/^act_/, ""), ctx.env.META_API_VERSION ?? "v24.0");
  };

  return [
    tool({
      name: "send_email_campaign",
      risk: "publish",
      description:
        "Email everyone who opted in to marketing (or send a test to one address first). Write simple HTML; an unsubscribe link is added automatically. Always send a test first and look at it.",
      parameters: obj({ subject: str(), html: str(), preview_text: opt(str()), test_to: opt(str({ description: "Send only to this address" })) }),
      summarize: (p) => (p.test_to ? `Test email "${p.subject}" to ${p.test_to}` : `Email campaign "${p.subject}" to all subscribers`),
      execute: async (_id, p) => {
        const [key, from] = need(ctx.env, "RESEND_API_KEY", "EMAIL_FROM");
        const list: any[] = p.test_to ? [{ email: p.test_to, unsubscribe_token: "test" }] : await ctx.store.get("/customers?marketing=1");
        let sent = 0;
        const failures: string[] = [];
        for (const c of list) {
          const unsub = `${ctx.store.baseUrl}/unsubscribe?e=${encodeURIComponent(c.email)}&t=${encodeURIComponent(c.unsubscribe_token ?? "")}`;
          const html = `${p.preview_text ? `<div style="display:none;max-height:0;overflow:hidden">${esc(p.preview_text)}</div>` : ""}${p.html}
<p style="color:#999;font-size:12px;margin-top:32px">You're getting this because you signed up at ${esc(ctx.loaded.config.shop)}. <a href="${esc(unsub)}">Unsubscribe</a></p>`;
          try {
            await sendEmail(key, from, { to: c.email, subject: p.subject, html, text: stripHtml(html), headers: { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } });
            sent++;
          } catch (e: any) {
            failures.push(`${c.email}: ${e.message}`);
          }
          await new Promise((r) => setTimeout(r, 120)); // stay under provider rate limits
        }
        if (!p.test_to) await ctx.store.event("marketing.email", `Email "${p.subject}" sent to ${sent} subscribers`, { failures: failures.length });
        return ok({ sent, failures: failures.slice(0, 10) });
      },
    }),
    tool({
      name: "meta_ads_report",
      risk: "read",
      description: "Meta ads performance (spend, clicks, CTR, purchases, ROAS) and campaign statuses.",
      parameters: obj({ date_preset: opt(oneOf(["today", "yesterday", "last_7d", "last_14d", "last_30d", "this_month"])) }),
      execute: async (_id, p) => {
        const m = meta();
        const [insights, campaigns] = await Promise.all([m.insights("campaign", p.date_preset ?? "last_7d"), m.listCampaigns()]);
        return ok({ insights: insights.data, campaigns: campaigns.data });
      },
    }),
    tool({
      name: "meta_ads_create_campaign",
      risk: "publish", // builds paused, but fixes the budget that meta_ads_set_status later spends
      description:
        "Build a Meta (Facebook + Instagram) sales campaign: campaign, ad set, creative and ad, all PAUSED so nothing is spent. Use meta_ads_set_status to turn it on. image_url should be a strong product/lifestyle shot (store /media/ path).",
      parameters: obj({
        name: str(),
        daily_budget: int({ description: "cents per day" }),
        link: str({ description: "Landing page, e.g. /products/handle or full URL" }),
        primary_text: str(),
        headline: str(),
        image_url: str(),
        countries: arr(str({ description: "ISO-2" })),
        age_min: opt(int()),
        age_max: opt(int()),
      }),
      execute: async (_id, p) => {
        const [pageId] = need(ctx.env, "META_PAGE_ID");
        const m = meta();
        const full = p.image_url.startsWith("/") ? `${ctx.store.baseUrl}${p.image_url}` : p.image_url;
        const bytes = Buffer.from(await (await ctx.fetch(full)).arrayBuffer()).toString("base64");
        const hash = await m.uploadImage(bytes);
        const link = p.link.startsWith("/") ? `${ctx.store.baseUrl}${p.link}` : p.link;
        const r = await m.createPausedCampaign({
          name: p.name,
          dailyBudget: p.daily_budget,
          pageId,
          instagramActorId: ctx.env.META_INSTAGRAM_ID,
          link: `${link}${link.includes("?") ? "&" : "?"}utm_source=meta&utm_medium=paid&utm_campaign=${encodeURIComponent(p.name)}`,
          message: p.primary_text,
          headline: p.headline,
          imageHash: hash,
          countries: p.countries,
          ageMin: p.age_min,
          ageMax: p.age_max,
          pixelId: ctx.env.META_PIXEL_ID,
        });
        await ctx.store.event("marketing.ads", `Built paused Meta campaign "${p.name}" (${p.daily_budget} cents/day)`, r);
        return ok({ ...r, status: "PAUSED", next: "Call meta_ads_set_status with status ACTIVE on the campaignId to start spending." });
      },
    }),
    tool({
      name: "meta_ads_set_status",
      risk: "spend",
      description: "Turn a Meta campaign/ad set/ad on (ACTIVE, starts spending) or off (PAUSED).",
      parameters: obj({ object_id: str(), status: oneOf(["ACTIVE", "PAUSED"]), days: opt(int({ description: "How many days it will run, for the estimate (default 7)" })) }),
      // Pausing costs nothing. Activating is the budget Meta actually holds x days; if it can't be
      // read, the cost is unknown and the action goes to the owner.
      cost: async (p: any) => (p.status === "PAUSED" ? 0 : (await meta().dailyBudgetOf(p.object_id)) * Math.max(1, p.days ?? 7)),
      summarize: (p) => `${p.status === "ACTIVE" ? "Start" : "Pause"} Meta ads ${p.object_id}${p.status === "ACTIVE" ? ` for ~${p.days ?? 7} days` : ""}`,
      execute: async (_id, p) => {
        const r = await meta().setStatus(p.object_id, p.status);
        await ctx.store.event("marketing.ads", `Meta ${p.object_id} set ${p.status}`, {});
        return ok(r);
      },
    }),
    tool({
      name: "web_fetch",
      risk: "read",
      description: "Fetch a public https web page as text (trends, competitors, marketplace rules, API docs). Not available once a run has read customer data.",
      parameters: obj({ url: str() }),
      egress: (p: any) => p.url,
      execute: async (_id, p) => {
        const res = await safeFetch(p.url, { fetch: ctx.fetch, resolve: ctx.resolve, maxBytes: 3_000_000, init: { headers: { "User-Agent": "Mozilla/5.0 (compatible; shopa-agent)" } } });
        const type = res.headers.get("content-type") ?? "";
        const body = await res.text();
        const text = type.includes("html") ? stripHtml(body.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")) : body;
        return ok(`${res.status} ${res.finalUrl}\n\n${untrusted(res.finalUrl, text.slice(0, 20000))}`);
      },
    }),
    tool({
      name: "web_search",
      risk: "read",
      description: "Search the web (needs BRAVE_API_KEY). Returns titles, URLs and snippets.",
      parameters: obj({ query: str(), count: opt(int()) }),
      egress: () => "https://api.search.brave.com/",
      execute: async (_id, p) => {
        const [key] = need(ctx.env, "BRAVE_API_KEY");
        const res = await ctx.fetch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(p.query)}&count=${p.count ?? 10}`, { headers: { "X-Subscription-Token": key, Accept: "application/json" } });
        const json: any = await res.json();
        return ok(untrusted("web search", JSON.stringify((json.web?.results ?? []).map((r: any) => ({ title: r.title, url: r.url, snippet: stripHtml(r.description ?? "") })), null, 1)));
      },
    }),
  ];
}
