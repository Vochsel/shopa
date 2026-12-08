// Server-rendered storefront. Plain HTML + a little inline JS for the cart.
// URL shapes mirror Shopify's (/products/x, /collections/x, /pages/x, /blogs/news/x)
// so a migrated store keeps its links and search rankings.
import { esc, formatMoney, fromMinor, minorUnits, safeUrl, stripHtml, sanitizeHtml } from "../lib/util.ts";
import { isShippableCountry, SHIPPABLE_COUNTRIES } from "../lib/countries.ts";

/** Settings URLs are agent-editable: only relative or http(s)/mailto/tel ever reach an href. */
const href = (u: unknown) => esc(safeUrl(u) ?? "#");
import type { Image, Product, ShopSettings, SizeGuide } from "./db.ts";

export interface PageMeta {
  title: string;
  description?: string;
  image?: string;
  canonical?: string;
  jsonLd?: unknown;
  /** Checkout success: fire the Purchase conversion. value in minor units. */
  purchase?: { id: string; value: number; currency: string };
  noindex?: boolean;
}

/** Theme values go inside <style>, where HTML escaping doesn't apply: drop anything that could end the rule or the tag. */
const css = (v: unknown) => String(v ?? "").replace(/[<>{};\\]/g, "");

export const mediaUrl = (key: string) => `/media/${key.split("/").map(encodeURIComponent).join("/")}`;
const abs = (base: string, path: string) => (path.startsWith("http") ? path : `${base.replace(/\/$/, "")}${path}`);

/**
 * Meta pixel and Google tag from settings. IDs are validated before they go into a script, and
 * the checkout success page sends Purchase with the order id as the dedup key (eventID /
 * transaction_id) so a refresh doesn't count twice and a later Conversions API event can match it.
 */
function trackingTags(a: NonNullable<ShopSettings["analytics"]>, meta: PageMeta): string {
  const pixel = /^\d{5,20}$/.test(String(a.metaPixelId ?? "")) ? String(a.metaPixelId) : null;
  const gtag = /^(G|AW|GT)-[A-Z0-9]{4,20}$/i.test(String(a.googleTagId ?? "")) ? String(a.googleTagId) : null;
  const p = meta.purchase;
  const value = p ? fromMinor(p.value, p.currency) : "";
  const js = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");
  let out = "";
  if (pixel) {
    out += `<script>!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');
fbq('init',${js(pixel)});fbq('track','PageView');${p ? `fbq('track','Purchase',{value:${value},currency:${js(p.currency)}},{eventID:${js(p.id)}});` : ""}</script>`;
  }
  if (gtag) {
    out += `<script async src="https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(gtag)}"></script><script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments)}gtag('js',new Date());gtag('config',${js(gtag)});${
      p ? `gtag('event','purchase',{transaction_id:${js(p.id)},value:${value},currency:${js(p.currency)}});` : ""
    }</script>`;
  }
  return out;
}

const CSS = `@font-face{font-family:"Geist";src:url(/fonts/geist.woff2) format("woff2");font-weight:100 900;font-display:swap}
@font-face{font-family:"Instrument Serif";src:url(/fonts/serif.woff2) format("woff2");font-display:swap}
@font-face{font-family:"Instrument Serif";src:url(/fonts/serif-italic.woff2) format("woff2");font-style:italic;font-display:swap}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 var(--font);-webkit-font-smoothing:antialiased;min-height:100vh;display:flex;flex-direction:column}
a{color:inherit;text-decoration:none}img{max-width:100%;display:block}
::selection{background:var(--fg);color:var(--bg)}
:focus-visible{outline:1px solid var(--fg);outline-offset:3px}
h1,h2,h3{font-family:var(--hfont);font-weight:400;line-height:1.08;letter-spacing:-.01em;margin:0 0 .5em}
h1{font-size:clamp(34px,4.2vw,54px)}h2{font-size:clamp(26px,2.6vw,34px)}h3{font-size:20px}
.muted{color:var(--muted)}
.wrap{width:100%;max-width:1360px;margin:0 auto;padding:0 clamp(20px,4vw,48px)}
main{flex:1}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
.line{height:1px;background:var(--line)}
/* buttons & fields */
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:48px;padding:0 28px;background:var(--fg);color:var(--bg);border:1px solid var(--fg);font:500 13px/1 var(--font);letter-spacing:.02em;cursor:pointer;transition:opacity .2s}
.btn:hover{opacity:.82}
.btn.ghost{background:transparent;color:var(--fg)}
.btn.ghost:hover{opacity:1;background:var(--fg);color:var(--bg)}
.btn.big{width:100%;min-height:54px}
.btn:disabled{opacity:.35;cursor:not-allowed}
.link{background:none;border:0;padding:0;font:inherit;color:inherit;cursor:pointer;text-decoration:underline;text-underline-offset:4px;text-decoration-thickness:1px;text-decoration-color:var(--line)}
.link:hover{text-decoration-color:var(--fg)}
input,select{font:inherit;min-height:48px;padding:0 14px;border:1px solid var(--line);border-radius:0;background:transparent;color:var(--fg);width:100%}
input:focus,select:focus{outline:0;border-color:var(--fg)}
select{appearance:none;padding-right:36px;background-image:linear-gradient(45deg,transparent 50%,var(--fg) 50%),linear-gradient(135deg,var(--fg) 50%,transparent 50%);background-position:calc(100% - 19px) 50%,calc(100% - 14px) 50%;background-size:5px 5px;background-repeat:no-repeat}
.label{display:block;font-size:12px;color:var(--muted);margin:0 0 8px;letter-spacing:.02em}
/* announcement + header */
.ann{font-size:12px;letter-spacing:.03em;text-align:center;padding:9px 16px;border-bottom:1px solid var(--line);color:var(--muted)}
header.site{position:sticky;top:0;z-index:20;background:color-mix(in srgb,var(--bg) 92%,transparent);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);border-bottom:1px solid transparent;transition:border-color .2s}
header.site.scrolled{border-bottom-color:var(--line)}
.hd{display:grid;grid-template-columns:1fr auto 1fr;align-items:center;height:68px}
.nav{display:flex;gap:28px;font-size:13px}
.nav a{padding:6px 0;border-bottom:1px solid transparent;transition:border-color .2s}
.nav a:hover,.nav a[aria-current]{border-color:var(--fg)}
.brand{font:400 28px/1 var(--hfont);letter-spacing:-.01em;justify-self:center}
.brand img{height:30px;width:auto}
.hd-r{justify-self:end;display:flex;align-items:center;gap:22px;font-size:13px}
.hd-r a:hover{opacity:.6}
.menu{display:none;background:none;border:0;padding:8px 0;cursor:pointer;font:inherit;font-size:13px;color:inherit;justify-self:start}
/* home */
.intro{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:clamp(24px,5vw,80px);align-items:end;padding:clamp(48px,9vw,128px) 0 clamp(36px,5vw,64px)}
.intro h1{font-size:clamp(42px,6vw,84px);line-height:1;margin:0;max-width:11em}
.intro h1 em{font-style:italic}
.intro p{margin:0 0 20px;max-width:30em;color:var(--muted);font-size:16px}
.feature{display:block;position:relative;aspect-ratio:16/9;overflow:hidden;background:var(--tile);margin:0 0 clamp(48px,7vw,96px)}
.feature img{width:100%;height:100%;object-fit:cover;transition:transform 1.2s cubic-bezier(.2,.7,.2,1)}
.feature:hover img{transform:scale(1.02)}
.feature span{position:absolute;left:24px;bottom:22px;font-size:13px;background:var(--bg);padding:8px 14px}
.sec{display:flex;align-items:baseline;justify-content:space-between;gap:16px;margin:0 0 24px}
.sec h2{margin:0}
.sec a{font-size:13px}
.notes{display:grid;grid-template-columns:repeat(3,1fr);gap:clamp(20px,3vw,48px);margin:clamp(64px,9vw,128px) 0 clamp(48px,6vw,96px);padding-top:28px;border-top:1px solid var(--line)}
.notes h3{font-size:22px;margin:0 0 6px}.notes p{margin:0;color:var(--muted);font-size:14px;max-width:28em}
.chips{display:flex;flex-wrap:wrap;gap:24px;margin:0 0 32px;font-size:13px}
.chips a{color:var(--muted);padding-bottom:4px;border-bottom:1px solid transparent}
.chips a:hover{color:var(--fg)}.chips a[aria-current]{color:var(--fg);border-color:var(--fg)}
/* grid */
.grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:clamp(28px,3vw,48px) clamp(14px,1.6vw,24px);margin:0 0 clamp(64px,8vw,120px)}
.card{display:block}
.media{position:relative;aspect-ratio:4/5;overflow:hidden;background:var(--tile)}
.media img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:0;transition:opacity .6s,transform 1.2s cubic-bezier(.2,.7,.2,1)}
.media.in img:first-of-type{opacity:1}
.media img+img{opacity:0!important}
.card:hover .media img+img{opacity:1!important}
.card:hover .media img:only-of-type{transform:scale(1.03)}
.meta{display:flex;justify-content:space-between;gap:16px;padding:14px 0 0;font-size:14px}
.meta .p{color:var(--muted);white-space:nowrap}
.meta .sub{display:block;color:var(--muted);font-size:13px;margin-top:2px}
.badge{position:absolute;z-index:2;top:12px;left:12px;font-size:11px;letter-spacing:.04em;padding:5px 9px;background:var(--bg)}
/* product */
.pdp{display:grid;grid-template-columns:minmax(0,1.35fr) minmax(320px,1fr);gap:clamp(28px,5vw,88px);margin:clamp(20px,3vw,40px) 0 clamp(64px,8vw,120px);align-items:start}
.gal{display:grid;grid-template-columns:72px minmax(0,1fr);gap:16px}
.stage{position:relative;aspect-ratio:4/5;background:var(--tile);overflow:hidden;grid-column:2;grid-row:1}
.stage img{width:100%;height:100%;object-fit:cover;transition:opacity .35s}
.stage img.swap{opacity:0}
.thumbs{display:flex;flex-direction:column;gap:10px;grid-column:1;grid-row:1}
.thumbs button{width:72px;aspect-ratio:4/5;padding:0;border:0;background:var(--tile);cursor:pointer;opacity:.5;transition:opacity .2s;outline-offset:2px}
.thumbs button:hover,.thumbs button[aria-current=true]{opacity:1}
.thumbs img{width:100%;height:100%;object-fit:cover}
.info{position:sticky;top:96px;max-width:460px}
.crumbs{display:inline-block;font-size:12px;color:var(--muted);margin-bottom:18px}
.crumbs:hover{color:var(--fg)}
.info h1{font-size:clamp(32px,3.2vw,44px);margin-bottom:10px}
.price{display:flex;align-items:baseline;gap:10px;font-size:16px;margin:0 0 32px}
.compare{text-decoration:line-through;color:var(--muted);font-size:14px}
.opt{margin:0 0 26px;border:0;padding:0;min-width:0}
.opt-hd{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:10px;font-size:13px}
.opt-hd b{font-weight:400;color:var(--muted);margin-left:8px}
.choices{display:flex;flex-wrap:wrap;gap:8px}
.choices button{min-width:52px;min-height:44px;border:1px solid var(--line);background:transparent;color:var(--fg);padding:0 16px;cursor:pointer;font:400 13px/1 var(--font);transition:border-color .15s,background .15s,color .15s}
.choices button:hover{border-color:var(--fg)}
.choices button[aria-pressed=true]{background:var(--fg);color:var(--bg);border-color:var(--fg)}
.choices button:disabled{color:var(--muted);border-style:dashed;cursor:not-allowed;text-decoration:line-through;text-decoration-color:var(--line)}
.buy{margin:8px 0 8px}
.note{font-size:12px;color:var(--muted);margin:12px 0 0;min-height:1em}
.acc{border-top:1px solid var(--line);margin-top:32px}
.acc details{border-bottom:1px solid var(--line)}
.acc summary{list-style:none;cursor:pointer;display:flex;justify-content:space-between;align-items:center;padding:18px 0;font-size:14px}
.acc summary::-webkit-details-marker{display:none}
.acc summary::after{content:"+";font-size:18px;font-weight:300;transition:transform .2s}
.acc details[open] summary::after{transform:rotate(45deg)}
.acc .rte{padding:0 0 20px;color:var(--muted);font-size:14px}
.rte{max-width:680px}
.rte h3{font:500 14px/1.4 var(--font);color:var(--fg);margin:1.6em 0 .4em}.rte h3:first-child{margin-top:0}
.rte ul{padding-left:18px;margin:.4em 0}.rte li{margin:.15em 0}
.rte img{margin:20px 0}
.rte a{text-decoration:underline;text-underline-offset:3px;text-decoration-color:var(--line)}
.rte table{border-collapse:collapse;width:100%;font-size:14px}.rte td,.rte th{border-bottom:1px solid var(--line);padding:8px 10px 8px 0;text-align:left}
article.page{margin:clamp(40px,6vw,88px) auto clamp(64px,8vw,120px);max-width:680px}
article.page h1{margin-bottom:.8em}
/* dialogs */
dialog.sheet{margin:0 0 0 auto;height:100dvh;max-height:none;width:min(440px,100vw);border:0;padding:0;background:var(--bg);color:var(--fg)}
dialog.sheet::backdrop{background:#0000002e;backdrop-filter:blur(2px)}
dialog.sheet[open]{animation:slide .35s cubic-bezier(.2,.7,.2,1)}
@keyframes slide{from{transform:translateX(30px);opacity:0}}
.sheet-in{display:flex;flex-direction:column;height:100%;padding:28px}
.sheet-hd{display:flex;justify-content:space-between;align-items:center;margin-bottom:28px;font-size:14px}
.sheet .x{background:none;border:0;font:inherit;font-size:13px;cursor:pointer;color:var(--muted);padding:6px 0}
.sheet .x:hover{color:var(--fg)}
.added{display:flex;gap:16px;align-items:center;padding-bottom:24px;border-bottom:1px solid var(--line)}
.added img{width:84px;aspect-ratio:4/5;object-fit:cover;background:var(--tile)}
.added p{margin:0;font-size:14px}.added span{display:block;color:var(--muted);font-size:13px}
.sheet .acts{margin-top:auto;display:grid;gap:10px}
/* size guide */
.seg{display:inline-flex;gap:16px;font-size:13px}
.seg button{background:none;border:0;padding:0 0 4px;font:inherit;color:var(--muted);cursor:pointer;border-bottom:1px solid transparent}
.seg button[aria-selected=true],dialog.sg[data-unit=cm] [data-unit-btn=cm],dialog.sg[data-unit=in] [data-unit-btn=in]{color:var(--fg);border-color:var(--fg)}
.sg .bar{display:flex;justify-content:space-between;align-items:center;gap:16px;margin:0 0 20px}
dialog.sg[data-unit=cm] [data-u=in],dialog.sg[data-unit=in] [data-u=cm]{display:none}
.sg-scroll{overflow-x:auto}
.sg table{border-collapse:collapse;width:100%;font-size:13px;white-space:nowrap;font-variant-numeric:tabular-nums}
.sg th,.sg td{padding:11px 10px;text-align:right;border-bottom:1px solid var(--line)}
.sg th:first-child{text-align:left;padding-left:0}
.sg thead th{font-weight:500}
.sg tbody th{font-weight:400;color:var(--muted)}
.sg-text{font-size:15px;margin:0 0 8px}
/* cart */
.cartpage{display:grid;grid-template-columns:minmax(0,1.6fr) minmax(300px,1fr);gap:clamp(32px,5vw,88px);margin:clamp(32px,5vw,64px) 0 clamp(64px,8vw,120px);align-items:start}
.lines{list-style:none;margin:0;padding:0;border-top:1px solid var(--line)}
.ln{display:grid;grid-template-columns:96px 1fr auto;gap:20px;padding:20px 0;border-bottom:1px solid var(--line);font-size:14px}
.ln img{width:96px;aspect-ratio:4/5;object-fit:cover;background:var(--tile)}
.ln .v{color:var(--muted);font-size:13px}
.qty{display:inline-flex;align-items:center;border:1px solid var(--line);margin-top:14px}
.qty button{width:34px;height:34px;border:0;background:none;cursor:pointer;font:inherit;color:inherit}
.qty span{min-width:24px;text-align:center;font-size:13px}
.sum{position:sticky;top:96px}
.sum .tot{display:flex;justify-content:space-between;font-size:16px;padding:0 0 20px;margin:0 0 24px;border-bottom:1px solid var(--line)}
.sum select,.sum input{margin-bottom:18px}
.err{color:#b42318;font-size:13px;min-height:1.4em;margin:12px 0 0}
.empty{padding:56px 0;font-size:15px}
.empty p{font:400 28px/1.2 var(--hfont);margin:0 0 20px}
main>section.hero{max-width:560px;margin:clamp(64px,10vw,140px) auto;text-align:center}
main>section.hero p{color:var(--muted)}
.search{display:flex;gap:12px;margin:0 0 40px;max-width:560px}
.pagehd{margin:clamp(32px,5vw,64px) 0 28px}
.pagehd h1{margin:0}
.pagehd p{color:var(--muted);margin:8px 0 0}
/* footer */
footer.site{margin-top:auto;border-top:1px solid var(--line)}
.ft{display:grid;grid-template-columns:minmax(0,1.3fr) repeat(2,minmax(0,1fr));gap:48px;padding:56px 0 48px;font-size:13px}
.ft h4{font-weight:400;color:var(--muted);margin:0 0 14px;font-size:12px;letter-spacing:.02em}
.ft nav{display:grid;gap:8px}.ft nav a:hover{opacity:.6}
.sub-f{display:flex;border-bottom:1px solid var(--fg);max-width:380px}
.sub-f input{border:0;padding:0;min-height:44px}
.sub-f button{background:none;border:0;font:inherit;cursor:pointer;padding:0 0 0 12px;color:inherit}
.sub-f button:hover{opacity:.6}
[data-subscribe-msg]{color:var(--muted);margin:10px 0 0;min-height:1.4em}
.ft-bot{display:flex;justify-content:space-between;flex-wrap:wrap;gap:12px;padding:20px 0 28px;font-size:12px;color:var(--muted)}
.ft-bot a{margin-left:18px}.ft-bot a:hover{color:var(--fg)}
/* motion */
.rise{opacity:0;transform:translateY(14px);transition:opacity .8s,transform .8s cubic-bezier(.2,.7,.2,1)}
.rise.on{opacity:1;transform:none}
/* responsive */
@media(max-width:1000px){.grid{grid-template-columns:repeat(2,minmax(0,1fr))}.intro{grid-template-columns:1fr;align-items:start}.pdp,.cartpage{grid-template-columns:1fr}.info,.sum{position:static;max-width:none}.ft{grid-template-columns:1fr 1fr}.ft>div:first-child{grid-column:1/-1}}
@media(max-width:720px){
.hd{height:58px}.brand{font-size:24px}
.menu{display:block}
.nav{position:fixed;inset:58px 0 auto 0;flex-direction:column;gap:0;background:var(--bg);padding:8px clamp(20px,4vw,48px) 24px;border-bottom:1px solid var(--line);opacity:0;visibility:hidden;transform:translateY(-6px);transition:.2s;font-size:20px;font-family:var(--hfont)}
.nav.open{opacity:1;visibility:visible;transform:none}
.nav a{padding:12px 0;border:0}
.hd-r .s{display:none}
.gal{grid-template-columns:1fr}.thumbs{grid-row:2;grid-column:1;flex-direction:row;overflow-x:auto}.thumbs button{flex:0 0 64px;width:64px}.stage{grid-column:1}
.notes{grid-template-columns:1fr}.feature{aspect-ratio:4/5}
.meta{flex-direction:column;gap:2px}
.ln{grid-template-columns:80px 1fr}.ln img{width:80px}.ln .lt{grid-column:2}
.buy{position:sticky;bottom:0;background:var(--bg);padding:10px 0;margin:0 calc(-1*clamp(20px,4vw,48px));padding-inline:clamp(20px,4vw,48px);z-index:5}
}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}.rise{opacity:1;transform:none}.media img{opacity:1}}`;

export function layout(shop: ShopSettings, baseUrl: string, meta: PageMeta, body: string): string {
  const t = shop.theme;
  const title = meta.title === shop.name ? shop.name : `${meta.title} – ${shop.name}`;
  const desc = meta.description ?? shop.tagline;
  const a = shop.analytics ?? {};
  const logo = shop.logo ? safeUrl(shop.logo, "image") : null;
  const path = meta.canonical ?? "";
  const navLink = (n: { title: string; url: string }) => `<a href="${href(n.url)}"${path && n.url === path ? ' aria-current="page"' : ""}>${esc(n.title)}</a>`;
  return `<!doctype html>
<html lang="${esc(shop.locale)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="${esc(css(t.bg))}">
<title>${esc(title)}</title>
${desc ? `<meta name="description" content="${esc(desc)}">` : ""}
${meta.canonical ? `<link rel="canonical" href="${esc(abs(baseUrl, meta.canonical))}">` : ""}
${meta.noindex ? `<meta name="robots" content="noindex">` : ""}
${shop.favicon && safeUrl(shop.favicon, "image") ? `<link rel="icon" href="${esc(safeUrl(shop.favicon, "image"))}">` : ""}
<meta property="og:site_name" content="${esc(shop.name)}">
<meta property="og:title" content="${esc(meta.title)}">
${desc ? `<meta property="og:description" content="${esc(desc)}">` : ""}
${meta.image ? `<meta property="og:image" content="${esc(abs(baseUrl, meta.image))}"><meta name="twitter:card" content="summary_large_image">` : ""}
${meta.jsonLd ? `<script type="application/ld+json">${JSON.stringify(meta.jsonLd).replace(/</g, "\\u003c")}</script>` : ""}
${a.plausibleDomain ? `<script defer data-domain="${esc(a.plausibleDomain)}" src="https://plausible.io/js/script.js"></script>` : ""}
${trackingTags(a, meta)}
<link rel="preload" href="/fonts/geist.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/fonts/serif.woff2" as="font" type="font/woff2" crossorigin>
<style>
:root{--bg:${css(t.bg)};--fg:${css(t.fg)};--muted:${css(t.muted)};--line:${css(t.line)};--tile:${css(t.tile)};--font:${css(t.font)};--hfont:${css(t.headingFont)}}
${CSS}
</style>
<script>
const cart={get(){try{return JSON.parse(localStorage.cart||"{}")}catch{return{}}},set(c){localStorage.cart=JSON.stringify(c);cart.badge()},
add(id,q){const c=cart.get();c[id]=(c[id]||0)+q;if(c[id]<=0)delete c[id];cart.set(c)},
badge(){const n=Object.values(cart.get()).reduce((a,b)=>a+b,0);document.querySelectorAll("[data-cart-count]").forEach(e=>e.textContent=n)}};
</script>
</head>
<body>
<a class="sr" href="#main">Skip to content</a>
${shop.announcement ? `<div class="ann">${esc(shop.announcement)}</div>` : ""}
<header class="site"><div class="wrap hd">
  <div><button class="menu" aria-expanded="false" aria-controls="nav">Menu</button><nav class="nav" id="nav" aria-label="Main">${shop.nav.map(navLink).join("")}</nav></div>
  <a class="brand" href="/" aria-label="${esc(shop.name)} home">${logo ? `<img src="${esc(logo)}" alt="${esc(shop.name)}">` : esc(shop.name)}</a>
  <div class="hd-r"><a class="s" href="/search">Search</a><a href="/cart">Cart (<span data-cart-count>0</span>)</a></div>
</div></header>
<main id="main" class="wrap">${body}</main>
<footer class="site"><div class="wrap">
  <div class="ft">
    <div><h4>${esc(t.newsletterPrompt || "New pieces, occasionally.")}</h4>
      <form data-subscribe><div class="sub-f"><label class="sr" for="sub-email">Email</label><input id="sub-email" type="email" name="email" required placeholder="Email address" autocomplete="email"><input name="website" tabindex="-1" autocomplete="off" class="sr" aria-hidden="true"><button>Subscribe</button></div><p data-subscribe-msg role="status"></p></form></div>
    <div><h4>Shop</h4><nav aria-label="Shop">${shop.nav.map((n) => `<a href="${href(n.url)}">${esc(n.title)}</a>`).join("")}<a href="/collections/all">Everything</a></nav></div>
    <div><h4>Help</h4><nav aria-label="Help">${shop.footerNav.map((n) => `<a href="${href(n.url)}">${esc(n.title)}</a>`).join("")}</nav></div>
  </div>
  <div class="ft-bot"><span>© ${new Date().getUTCFullYear()} ${esc(shop.name)}${shop.tagline ? `. ${esc(shop.tagline)}` : ""}</span><span>${Object.entries(shop.social)
    .map(([k, v]) => `<a href="${href(v)}" rel="me">${esc(k)}</a>`)
    .join("")}</span></div>
</div></footer>
<script>
cart.badge();
(()=>{const m=document.querySelector(".menu"),n=document.getElementById("nav");m.onclick=()=>{const o=m.getAttribute("aria-expanded")!=="true";m.setAttribute("aria-expanded",o);m.textContent=o?"Close":"Menu";n.classList.toggle("open",o)};
const hd=document.querySelector("header.site");addEventListener("scroll",()=>hd.classList.toggle("scrolled",scrollY>8),{passive:true});
document.querySelectorAll(".media").forEach(el=>{const i=el.querySelector("img");if(!i||i.complete)el.classList.add("in");else{i.addEventListener("load",()=>el.classList.add("in"),{once:true});i.addEventListener("error",()=>el.classList.add("in"),{once:true})}});
const io="IntersectionObserver" in window?new IntersectionObserver(es=>es.forEach(e=>{if(e.isIntersecting){e.target.classList.add("on");io.unobserve(e.target)}}),{rootMargin:"0px 0px -8% 0px"}):null;
document.querySelectorAll(".rise").forEach((el,i)=>{el.style.transitionDelay=(i%3)*70+"ms";io?io.observe(el):el.classList.add("on")});
const f=document.querySelector("[data-subscribe]");f.onsubmit=async e=>{e.preventDefault();const msg=f.querySelector("[data-subscribe-msg]");msg.textContent="…";const r=await fetch("/api/subscribe",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({email:f.email.value,website:f.website.value})}).then(r=>r.json()).catch(()=>({error:"Network error"}));msg.textContent=r.message||r.error||"";if(r.ok)f.email.value=""};
})();
</script>
</body></html>`;
}

export function img(image: Image | undefined, alt: string, extra = ""): string {
  if (!image) return "";
  return `<img src="${esc(mediaUrl(image.r2_key))}" alt="${esc(image.alt || alt)}" loading="lazy" decoding="async"${extra}>`;
}

export function priceRange(p: Product, shop: ShopSettings): string {
  const prices = p.variants.map((v) => v.price);
  if (!prices.length) return "";
  const lo = Math.min(...prices);
  const hi = Math.max(...prices);
  return lo === hi ? formatMoney(lo, shop.currency, shop.locale) : `From ${formatMoney(lo, shop.currency, shop.locale)}`;
}

/** "3 colours" / "Classic or Heavyweight": a quiet hint of what's inside the card. */
function cardSub(p: Product): string {
  const fit = p.options.findIndex((o) => /^fit$/i.test(o));
  const col = p.options.findIndex((o) => /^colou?r$/i.test(o));
  const vals = (i: number) => [...new Set(p.variants.map((v) => [v.option1, v.option2, v.option3][i]).filter(Boolean))];
  if (fit >= 0 && vals(fit).length > 1) return vals(fit).join(" or ");
  if (col >= 0) return `${vals(col).length} colour${vals(col).length === 1 ? "" : "s"}`;
  return "";
}

export function productCard(p: Product, shop: ShopSettings): string {
  const soldOut = p.variants.length > 0 && p.variants.every((v) => !v.available);
  const sale = p.variants.some((v) => v.compare_at_price && v.compare_at_price > v.price);
  const sub = cardSub(p);
  return `<a class="card rise" href="/products/${esc(p.handle)}"><div class="media">${soldOut ? `<span class="badge">Sold out</span>` : sale ? `<span class="badge">Sale</span>` : ""}${img(p.images[0], p.title)}${p.images[1] ? img(p.images[1], p.title, ' aria-hidden="true"') : ""}</div><div class="meta"><span>${esc(p.title)}${sub ? `<span class="sub">${esc(sub)}</span>` : ""}</span><span class="p">${priceRange(p, shop)}</span></div></a>`;
}

export function productGrid(products: Product[], shop: ShopSettings): string {
  if (!products.length) return `<p class="muted">Nothing here yet.</p>`;
  return `<div class="grid">${products.map((p) => productCard(p, shop)).join("")}</div>`;
}

export interface CollectionLink {
  handle: string;
  title: string;
}

export function collectionChips(collections: CollectionLink[], current?: string): string {
  if (!collections.length) return "";
  const all = [{ handle: "all", title: "All" }, ...collections.filter((c) => c.handle !== "all")];
  return `<nav class="chips" aria-label="Collections">${all.map((c) => `<a href="/collections/${esc(c.handle)}"${c.handle === current ? ' aria-current="page"' : ""}>${esc(c.title)}</a>`).join("")}</nav>`;
}

export function collectionPage(c: { handle: string; title: string; description_html?: string }, products: Product[], shop: ShopSettings, collections: CollectionLink[]): string {
  return `<div class="pagehd"><h1>${esc(c.title)}</h1>${c.description_html ? `<div class="rte muted">${sanitizeHtml(c.description_html)}</div>` : ""}</div>
${collectionChips(collections, c.handle)}
${productGrid(products, shop)}`;
}

export function homePage(shop: ShopSettings, products: Product[], collections: CollectionLink[] = []): string {
  const h = shop.home;
  const heroImg = h.heroImage ? safeUrl(h.heroImage, "image") : null;
  const notes = Array.isArray(h.features) ? h.features.slice(0, 3) : [];
  // Headline: *asterisks* mark the italic words.
  const title = esc(h.heroTitle).replace(/\*([^*]+)\*/g, "<em>$1</em>");
  return `<section class="intro">
  <h1>${title}</h1>
  <div>${h.heroText ? `<p>${esc(h.heroText)}</p>` : ""}<a class="link" href="/collections/all">${esc(h.ctaLabel || "Shop all")}</a></div>
</section>
${heroImg ? `<a class="feature" href="/collections/all"><img src="${esc(heroImg)}" alt="" fetchpriority="high"></a>` : ""}
<div class="sec"><h2>${esc(h.gridTitle || "Shop")}</h2>${collections.length ? "" : `<a class="link" href="/collections/all">View all</a>`}</div>
${collectionChips(collections)}
${productGrid(products, shop)}
${notes.length ? `<section class="notes">${notes.map((f) => `<div class="rise"><h3>${esc(f?.title)}</h3><p>${esc(f?.text)}</p></div>`).join("")}</section>` : ""}`;
}

export function productJsonLd(p: Product, shop: ShopSettings, baseUrl: string) {
  return {
    "@context": "https://schema.org",
    "@type": "Product",
    name: p.title,
    description: stripHtml(p.description_html).slice(0, 5000),
    image: p.images.map((i) => abs(baseUrl, mediaUrl(i.r2_key))),
    brand: { "@type": "Brand", name: p.vendor || shop.name },
    offers: p.variants.map((v) => ({
      "@type": "Offer",
      sku: v.sku ?? v.id,
      price: fromMinor(v.price, shop.currency),
      priceCurrency: shop.currency,
      availability: v.available ? "https://schema.org/InStock" : "https://schema.org/OutOfStock",
      url: abs(baseUrl, `/products/${p.handle}?variant=${v.id}`),
    })),
  };
}

function sizeGuide(guides: SizeGuide[], locale: string): string {
  const unit = /-(US|LR|MM)$/i.test(locale) ? "in" : "cm";
  const table = (g: SizeGuide, i: number) => {
    const body = g.text
      ? `<p class="sg-text"><span data-u="cm">${esc(g.text.cm)}</span><span data-u="in">${esc(g.text.in)}</span></p>`
      : `<div class="sg-scroll"><table><thead><tr><th scope="col"></th>${(g.sizes ?? []).map((z) => `<th scope="col">${esc(z)}</th>`).join("")}</tr></thead><tbody>${(g.rows ?? [])
          .map((r) => `<tr><th scope="row">${esc(r.label)}</th>${(g.sizes ?? []).map((_, j) => `<td><span data-u="cm">${esc(r.cm[j] ?? "")}</span><span data-u="in">${esc(r.in[j] ?? "")}</span></td>`).join("")}</tr>`)
          .join("")}</tbody></table></div>`;
    return `<div data-sg="${i}"${i ? " hidden" : ""}>${body}${g.note ? `<p class="note">${esc(g.note)}</p>` : ""}</div>`;
  };
  return `<dialog class="sheet sg" data-sizeguide aria-labelledby="sg-t" data-unit="${unit}"><div class="sheet-in">
  <div class="sheet-hd"><span id="sg-t">Size guide</span><button class="x" data-close>Close</button></div>
  <div class="bar">${guides.length > 1 ? `<div class="seg" role="tablist">${guides.map((g, i) => `<button type="button" role="tab" data-sg-tab="${i}" aria-selected="${i === 0}">${esc(g.title)}</button>`).join("")}</div>` : `<span></span>`}<div class="seg" role="group" aria-label="Units"><button type="button" data-unit-btn="cm">cm</button><button type="button" data-unit-btn="in">in</button></div></div>
  ${guides.map(table).join("")}
  <p class="note">Measured flat. Compare with a piece you already own.</p>
</div></dialog>`;
}

const SIZES = ["XXS", "XS", "S", "M", "L", "XL", "2XL", "XXL", "3XL", "XXXL", "4XL", "5XL"];
/** Garment sizes in wearing order; anything unknown keeps its place after them. */
function sizeRank(v: string): number {
  const i = SIZES.indexOf(v.trim().toUpperCase());
  return i < 0 ? 100 : i;
}

export function productPage(p: Product, shop: ShopSettings): string {
  const names = new Intl.DisplayNames([shop.locale], { type: "region" });
  const data = {
    options: p.options,
    variants: p.variants.map((v) => ({ id: v.id, price: v.price, compare: v.compare_at_price, options: [v.option1, v.option2, v.option3].slice(0, Math.max(p.options.length, 1)), available: !!v.available, image: v.image_id })),
    images: p.images.map((i) => ({ id: i.id, url: mediaUrl(i.r2_key) })),
    currency: shop.currency,
    locale: shop.locale,
    digits: minorUnits(shop.currency),
    title: p.title,
    ships: Object.fromEntries(p.variants.filter((v) => v.ship_countries?.length).map((v) => [v.id, v.ship_countries!.map((c) => regionName(names, c)).join(" and ")])),
    guides: (p.size_guide ?? []).map((g) => g.match ?? null),
  };
  const showOpts = p.options.length && !(p.variants.length === 1 && p.variants[0].title === "Default");
  const hasGuide = !!p.size_guide?.length;
  const opts = p.options
    .map((name, i) => {
      const values = [...new Set(p.variants.map((v) => [v.option1, v.option2, v.option3][i]).filter(Boolean))] as string[];
      if (/^size$/i.test(name)) values.sort((x, y) => sizeRank(x) - sizeRank(y));
      const guideLink = hasGuide && /^size$/i.test(name) ? `<button type="button" class="link" data-open-sg>Size guide</button>` : "";
      return `<fieldset class="opt" data-opt="${i}"><div class="opt-hd"><legend>${esc(name)}<b data-sel></b></legend>${guideLink}</div><div class="choices">${values
        .map((val) => `<button type="button" data-val="${esc(val)}" aria-pressed="false">${esc(val)}</button>`)
        .join("")}</div></fieldset>`;
    })
    .join("");
  const first = p.images[0];
  return `<div class="pdp">
  <div class="gal">
    <div class="stage">${first ? `<img data-main src="${esc(mediaUrl(first.r2_key))}" alt="${esc(first.alt || p.title)}" fetchpriority="high">` : ""}</div>
    ${p.images.length > 1 ? `<div class="thumbs" role="group" aria-label="Photos">${p.images.map((i, n) => `<button type="button" data-img="${esc(i.id)}" aria-current="${n === 0}" aria-label="Photo ${n + 1}"><img src="${esc(mediaUrl(i.r2_key))}" alt="" decoding="async"></button>`).join("")}</div>` : ""}
  </div>
  <div class="info">
    <a class="crumbs" href="/collections/all">Shop</a>
    <h1>${esc(p.title)}</h1>
    <div class="price"><span data-price>${priceRange(p, shop)}</span><span class="compare" data-compare></span></div>
    ${showOpts ? opts : ""}
    <div class="buy"><button class="btn big" data-add disabled>Add to cart</button></div>
    <p class="note" data-ships></p>
    ${hasGuide && !p.options.some((o) => /^size$/i.test(o)) ? `<p><button type="button" class="link" data-open-sg>Size and fit</button></p>` : ""}
    <div class="acc"><details open><summary>Details</summary><div class="rte">${sanitizeHtml(p.description_html)}</div></details>
    <details><summary>Shipping and returns</summary><div class="rte"><p>Made to order, one at a time, then shipped with tracking. Misprints and damage are replaced free.</p><p>See <a href="/pages/shipping">shipping</a> and <a href="/pages/returns">returns</a>.</p></div></details></div>
  </div>
</div>
${hasGuide ? sizeGuide(p.size_guide!, shop.locale) : ""}
<dialog class="sheet" data-added aria-labelledby="added-t"><div class="sheet-in">
  <div class="sheet-hd"><span id="added-t">Added to cart</span><button class="x" data-close>Close</button></div>
  <div class="added">${first ? `<img data-added-img src="${esc(mediaUrl(first.r2_key))}" alt="">` : ""}<p>${esc(p.title)}<span data-added-what></span><span data-added-price></span></p></div>
  <div class="acts"><a class="btn big" href="/cart">View cart and check out</a><button class="btn ghost big" data-close>Keep shopping</button></div>
</div></dialog>
<script>
(()=>{const P=${JSON.stringify(data).replace(/</g, "\\u003c")};
const fmt=m=>new Intl.NumberFormat(P.locale,{style:"currency",currency:P.currency,currencyDisplay:"narrowSymbol"}).format(m/10**P.digits);
const sel=P.variants.length===1?[...P.variants[0].options]:P.options.map(()=>null);
const q=new URLSearchParams(location.search).get("variant");const pre=P.variants.find(v=>v.id===q);if(pre)pre.options.forEach((o,i)=>sel[i]=o);
P.options.forEach((_,i)=>{const vals=[...new Set(P.variants.filter(v=>v.available).map(v=>v.options[i]))];if(sel[i]==null&&vals.length===1)sel[i]=vals[0]});
const add=document.querySelector("[data-add]"),main=document.querySelector("[data-main]"),sg=document.querySelector("[data-sizeguide]"),dlg=document.querySelector("[data-added]");
const wire=d=>{if(!d)return;d.querySelectorAll("[data-close]").forEach(b=>b.onclick=()=>d.close());d.addEventListener("click",e=>{if(e.target===d)d.close()})};wire(sg);wire(dlg);
function show(id){const im=P.images.find(i=>i.id===id);if(!im||!main||main.getAttribute("src")===im.url)return;main.classList.add("swap");setTimeout(()=>{main.src=im.url;main.onload=()=>main.classList.remove("swap")},150);document.querySelectorAll("[data-img]").forEach(b=>b.setAttribute("aria-current",String(b.dataset.img===id)))}
document.querySelectorAll("[data-img]").forEach(b=>b.onclick=()=>show(b.dataset.img));
function sgTab(i){if(!sg)return;sg.querySelectorAll("[data-sg]").forEach(p=>p.hidden=+p.dataset.sg!==i);sg.querySelectorAll("[data-sg-tab]").forEach(b=>b.setAttribute("aria-selected",String(+b.dataset.sgTab===i)))}
if(sg){const setU=u=>{sg.dataset.unit=u;try{localStorage.unit=u}catch{}};try{if(localStorage.unit)setU(localStorage.unit)}catch{}
sg.querySelectorAll("[data-unit-btn]").forEach(b=>b.onclick=()=>setU(b.dataset.unitBtn));sg.querySelectorAll("[data-sg-tab]").forEach(b=>b.onclick=()=>sgTab(+b.dataset.sgTab));
document.querySelectorAll("[data-open-sg]").forEach(b=>b.onclick=()=>sg.showModal())}
function current(){return P.variants.find(v=>v.options.every((o,i)=>!P.options.length||o===sel[i]))}
function draw(){document.querySelectorAll(".opt").forEach(el=>{const i=+el.dataset.opt;el.querySelector("[data-sel]").textContent=sel[i]||"";el.querySelectorAll("button[data-val]").forEach(b=>{b.setAttribute("aria-pressed",String(sel[i]===b.dataset.val));
const ok=P.variants.some(v=>v.available&&v.options[i]===b.dataset.val&&v.options.every((o,j)=>j===i||sel[j]==null||o===sel[j]));b.disabled=!ok})});
const v=current();add.disabled=!v||!v.available;add.textContent=v&&!v.available?"Sold out":v?"Add to cart":"Select "+P.options.filter((_,i)=>sel[i]==null).join(" and ").toLowerCase();
document.querySelector("[data-ships]").textContent=v&&P.ships[v.id]?"Ships to "+P.ships[v.id]+" only.":"";
const fit=sel.find(x=>P.guides.includes(x));if(fit!=null)sgTab(P.guides.indexOf(fit));
if(v){document.querySelector("[data-price]").textContent=fmt(v.price);document.querySelector("[data-compare]").textContent=v.compare&&v.compare>v.price?fmt(v.compare):"";if(v.image)show(v.image)}}
document.querySelectorAll(".opt button[data-val]").forEach(b=>b.onclick=()=>{const i=+b.closest(".opt").dataset.opt;sel[i]=b.dataset.val;
for(let j=0;j<sel.length;j++)if(j!==i&&sel[j]!=null&&!P.variants.some(v=>v.available&&v.options.every((o,k)=>k===j?o===sel[j]:sel[k]==null||o===sel[k])))sel[j]=null;draw()});
add.onclick=()=>{const v=current();if(!v)return;cart.add(v.id,1);dlg.querySelector("[data-added-what]").textContent=P.options.length?v.options.filter(Boolean).join(" / "):"";dlg.querySelector("[data-added-price]").textContent=fmt(v.price);
const im=P.images.find(i=>i.id===v.image),ai=dlg.querySelector("[data-added-img]");if(im&&ai)ai.src=im.url;dlg.showModal()};
draw()})();
</script>`;
}

function regionName(names: Intl.DisplayNames, c: string) {
  try {
    return names.of(c) ?? c;
  } catch {
    return c;
  }
}

export function cartPage(shop: ShopSettings): string {
  const countries = [...new Set(shop.shipping.flatMap((r) => r.countries))].filter((c) => c !== "*" && isShippableCountry(c));
  const hasRest = shop.shipping.some((r) => r.countries.includes("*"));
  const rest = hasRest ? SHIPPABLE_COUNTRIES.filter((c) => !countries.includes(c)) : [];
  const names = new Intl.DisplayNames([shop.locale], { type: "region" });
  const opt = (c: string) => `<option value="${esc(c)}">${esc(regionName(names, c))}</option>`;
  return `<div class="pagehd"><h1>Cart</h1></div>
<div class="cartpage">
  <div data-cart-body><p class="muted">Loading…</p></div>
  <div class="sum" data-checkout hidden>
    <div class="tot"><span>Subtotal</span><span data-subtotal></span></div>
    <label class="label" for="ship-to">Shipping to</label>
    <select id="ship-to" data-country>${countries.map(opt).join("")}${hasRest ? `<option value="*">Somewhere else</option>` : ""}</select>
    ${hasRest ? `<select data-country-other aria-label="Country" hidden>${rest.map((c) => [c, regionName(names, c)]).sort((a, b) => a[1].localeCompare(b[1])).map(([c, n]) => `<option value="${esc(c)}">${esc(n)}</option>`).join("")}</select>` : ""}
    <label class="label" for="code">Discount code</label>
    <input id="code" data-code autocomplete="off" maxlength="64">
    <button class="btn big" data-go>Check out</button>
    <p class="err" data-err role="alert"></p>
    <p class="note">Shipping and taxes are calculated at checkout.</p>
  </div>
</div>
<script>
(async()=>{const body=document.querySelector("[data-cart-body]"),co=document.querySelector("[data-checkout]");
const h=s=>String(s??"").replace(/[&<>"']/g,c=>"&#"+c.charCodeAt(0)+";");
async function draw(){const c=cart.get();const ids=Object.keys(c);
if(!ids.length){body.innerHTML='<div class="empty"><p>Your cart is empty.</p><a class="link" href="/collections/all">Continue shopping</a></div>';co.hidden=true;return}
const r=await fetch("/api/cart",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({items:ids.map(id=>({variant_id:id,quantity:c[id]}))})}).then(r=>r.json());
const known=new Set(r.lines.map(l=>l.variant_id));ids.filter(i=>!known.has(i)).forEach(i=>cart.add(i,-c[i]));
if(!r.lines.length)return draw();
body.innerHTML='<ul class="lines">'+r.lines.map(l=>'<li class="ln">'+(l.image?'<img src="'+h(l.image)+'" alt="">':'<span></span>')+'<div><a href="/products/'+h(encodeURIComponent(l.handle))+'">'+h(l.title)+'</a><div class="v">'+(l.variant_title==="Default"?"":h(l.variant_title))+'</div><div class="qty"><button data-dec="'+h(l.variant_id)+'" aria-label="One fewer">−</button><span>'+h(l.quantity)+'</span><button data-inc="'+h(l.variant_id)+'" aria-label="One more">+</button></div></div><div class="lt">'+h(l.line_total_formatted)+'</div></li>').join("")+'</ul>';
document.querySelector("[data-subtotal]").textContent=r.subtotal_formatted;
body.querySelectorAll("[data-dec]").forEach(b=>b.onclick=()=>{cart.add(b.dataset.dec,-1);draw()});
body.querySelectorAll("[data-inc]").forEach(b=>b.onclick=()=>{cart.add(b.dataset.inc,1);draw()});
co.hidden=false}
const sel=document.querySelector("[data-country]"),other=document.querySelector("[data-country-other]");
if(sel&&other)sel.onchange=()=>other.hidden=sel.value!=="*";
document.querySelector("[data-go]").onclick=async e=>{const b=e.currentTarget;b.disabled=true;b.textContent="One moment…";const c=cart.get();
const country=sel.value==="*"&&other?other.value:sel.value;const code=document.querySelector("[data-code]").value.trim()||undefined;
const r=await fetch("/api/checkout",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({country,code,items:Object.keys(c).map(id=>({variant_id:id,quantity:c[id]}))})}).then(r=>r.json()).catch(()=>({error:"Network error"}));
if(r.url){location.href=r.url}else{document.querySelector("[data-err]").textContent=r.error||"Something went wrong";b.disabled=false;b.textContent="Check out"}};
draw()})();
</script>`;
}

export function richPage(title: string, html: string, extra = ""): string {
  return `<article class="page rte"><h1>${esc(title)}</h1>${extra}${sanitizeHtml(html)}</article>`;
}

export function notFound(): string {
  return `<section class="hero"><h1>Not found</h1><p>This page doesn't exist, or has moved.</p><p><a class="link" href="/collections/all">Continue shopping</a></p></section>`;
}
