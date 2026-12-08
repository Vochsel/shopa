// Server-rendered storefront. Plain HTML + a little inline JS for the cart.
// URL shapes mirror Shopify's (/products/x, /collections/x, /pages/x, /blogs/news/x)
// so a migrated store keeps its links and search rankings.
import { esc, formatMoney, fromMinor, minorUnits, safeUrl, stripHtml, sanitizeHtml } from "../lib/util.ts";
import { isShippableCountry, SHIPPABLE_COUNTRIES } from "../lib/countries.ts";

/** Settings URLs are agent-editable: only relative or http(s)/mailto/tel ever reach an href. */
const href = (u: unknown) => esc(safeUrl(u) ?? "#");
import type { Image, Product, ShopSettings } from "./db.ts";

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

export function layout(shop: ShopSettings, baseUrl: string, meta: PageMeta, body: string): string {
  const t = shop.theme;
  const title = meta.title === shop.name ? shop.name : `${meta.title} – ${shop.name}`;
  const desc = meta.description ?? shop.tagline;
  const a = shop.analytics ?? {};
  return `<!doctype html>
<html lang="${esc(shop.locale)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
${desc ? `<meta name="description" content="${esc(desc)}">` : ""}
${meta.canonical ? `<link rel="canonical" href="${esc(abs(baseUrl, meta.canonical))}">` : ""}
${meta.noindex ? `<meta name="robots" content="noindex">` : ""}
<meta property="og:site_name" content="${esc(shop.name)}">
<meta property="og:title" content="${esc(meta.title)}">
${desc ? `<meta property="og:description" content="${esc(desc)}">` : ""}
${meta.image ? `<meta property="og:image" content="${esc(abs(baseUrl, meta.image))}"><meta name="twitter:card" content="summary_large_image">` : ""}
${meta.jsonLd ? `<script type="application/ld+json">${JSON.stringify(meta.jsonLd).replace(/</g, "\\u003c")}</script>` : ""}
${a.plausibleDomain ? `<script defer data-domain="${esc(a.plausibleDomain)}" src="https://plausible.io/js/script.js"></script>` : ""}
${trackingTags(a, meta)}
<style>
:root{--bg:${css(t.bg)};--fg:${css(t.fg)};--muted:${css(t.muted)};--accent:${css(t.accent)};--font:${css(t.font)};--hfont:${css(t.headingFont)}}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 var(--font)}
a{color:inherit}img{max-width:100%;display:block}
h1,h2,h3{font-family:var(--hfont);line-height:1.1;letter-spacing:-.02em}
.wrap{max-width:1200px;margin:0 auto;padding:0 20px}
.bar{background:var(--fg);color:var(--bg);text-align:center;font-size:13px;padding:8px}
header.site{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:18px 0}
header.site .logo{font-weight:700;font-size:20px;text-decoration:none;letter-spacing:-.02em}
header.site nav a{margin-left:18px;text-decoration:none}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:24px;margin:24px 0 64px}
.card{text-decoration:none}.card img{aspect-ratio:1;object-fit:cover;width:100%;background:#0000000a}
.card .t{margin-top:10px;font-weight:600}.card .p{color:var(--muted)}
.hero{padding:72px 0 40px}.hero h1{font-size:clamp(40px,7vw,88px);margin:0 0 12px}.hero p{font-size:20px;color:var(--muted);max-width:640px}
.product{display:grid;grid-template-columns:1.2fr 1fr;gap:48px;margin:24px 0 80px}
@media(max-width:800px){.product{grid-template-columns:1fr}}
.gallery{display:grid;gap:12px}.gallery img{width:100%;background:#0000000a}
.opt{margin:16px 0}.opt label{display:block;font-size:13px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin-bottom:6px}
.opt .choices{display:flex;flex-wrap:wrap;gap:8px}
.opt button{border:1px solid var(--fg);background:transparent;color:var(--fg);padding:8px 14px;border-radius:999px;cursor:pointer;font:inherit}
.opt button[aria-pressed=true]{background:var(--fg);color:var(--bg)}.opt button:disabled{opacity:.3;text-decoration:line-through}
.btn{display:inline-block;background:var(--accent);color:var(--bg);border:0;padding:14px 28px;border-radius:999px;font:inherit;font-weight:600;cursor:pointer;text-decoration:none}
.btn:disabled{opacity:.4;cursor:default}
.price{font-size:22px;margin:8px 0}.compare{text-decoration:line-through;color:var(--muted);margin-left:8px;font-size:16px}
.rte{max-width:720px}.rte img{margin:16px 0}
table.cart{width:100%;border-collapse:collapse}table.cart td{padding:12px 0;border-bottom:1px solid #0000001a;vertical-align:middle}
table.cart img{width:72px;height:72px;object-fit:cover}
input,select{font:inherit;padding:10px;border:1px solid #0000003a;border-radius:8px;background:#fff}
footer.site{border-top:1px solid #0000001a;padding:32px 0 48px;color:var(--muted);font-size:14px;display:flex;justify-content:space-between;flex-wrap:wrap;gap:16px}
footer.site a{margin-right:16px}
.muted{color:var(--muted)}
</style>
<script>
const cart={get(){try{return JSON.parse(localStorage.cart||"{}")}catch{return{}}},set(c){localStorage.cart=JSON.stringify(c);cart.badge()},
add(id,q){const c=cart.get();c[id]=(c[id]||0)+q;if(c[id]<=0)delete c[id];cart.set(c)},
badge(){const n=Object.values(cart.get()).reduce((a,b)=>a+b,0);document.querySelectorAll("[data-cart-count]").forEach(e=>e.textContent=n)}};
</script>
</head>
<body>
${shop.announcement ? `<div class="bar">${esc(shop.announcement)}</div>` : ""}
<div class="wrap">
<header class="site">
  <a class="logo" href="/">${esc(shop.name)}</a>
  <nav>${shop.nav.map((n) => `<a href="${href(n.url)}">${esc(n.title)}</a>`).join("")}<a href="/cart">Cart (<span data-cart-count>0</span>)</a></nav>
</header>
<main>${body}</main>
<footer class="site">
  <form data-subscribe style="margin-bottom:16px"><label>Get new designs by email <input type="email" name="email" required placeholder="you@example.com" autocomplete="email"></label><input name="website" tabindex="-1" autocomplete="off" style="position:absolute;left:-9999px" aria-hidden="true"> <button class="btn">Subscribe</button> <span class="muted" data-subscribe-msg></span></form>
  <script>document.querySelector("[data-subscribe]").onsubmit=async e=>{e.preventDefault();const f=e.target,m=f.querySelector("[data-subscribe-msg]");const r=await fetch("/api/subscribe",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({email:f.email.value,website:f.website.value})}).then(r=>r.json()).catch(()=>({error:"Network error"}));m.textContent=r.message||r.error||""}</script>
  <div>${shop.footerNav.map((n) => `<a href="${href(n.url)}">${esc(n.title)}</a>`).join("")}</div>
  <div>© ${new Date().getUTCFullYear()} ${esc(shop.name)}${Object.entries(shop.social)
    .map(([k, v]) => ` · <a href="${href(v)}" rel="me">${esc(k)}</a>`)
    .join("")}</div>
</footer>
</div>
<script>cart.badge()</script>
</body></html>`;
}

export function img(image: Image | undefined, alt: string, sizes = ""): string {
  if (!image) return `<div style="aspect-ratio:1;background:#0000000a"></div>`;
  return `<img src="${esc(mediaUrl(image.r2_key))}" alt="${esc(image.alt || alt)}" loading="lazy"${sizes}>`;
}

export function priceRange(p: Product, shop: ShopSettings): string {
  const prices = p.variants.map((v) => v.price);
  if (!prices.length) return "";
  const lo = Math.min(...prices);
  const hi = Math.max(...prices);
  return lo === hi ? formatMoney(lo, shop.currency, shop.locale) : `From ${formatMoney(lo, shop.currency, shop.locale)}`;
}

export function productGrid(products: Product[], shop: ShopSettings): string {
  if (!products.length) return `<p class="muted">Nothing here yet.</p>`;
  return `<div class="grid">${products
    .map(
      (p) => `<a class="card" href="/products/${esc(p.handle)}">${img(p.images[0], p.title)}<div class="t">${esc(p.title)}</div><div class="p">${priceRange(p, shop)}</div></a>`,
    )
    .join("")}</div>`;
}

export function homePage(shop: ShopSettings, products: Product[]): string {
  const h = shop.home;
  return `<section class="hero"><h1>${esc(h.heroTitle)}</h1>${h.heroText ? `<p>${esc(h.heroText)}</p>` : ""}</section>
${h.heroImage && safeUrl(h.heroImage, "image") ? `<img src="${esc(safeUrl(h.heroImage, "image"))}" alt="" style="width:100%;margin-bottom:32px">` : ""}
${productGrid(products, shop)}`;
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

export function productPage(p: Product, shop: ShopSettings): string {
  const data = {
    options: p.options,
    variants: p.variants.map((v) => ({ id: v.id, price: v.price, compare: v.compare_at_price, options: [v.option1, v.option2, v.option3].slice(0, Math.max(p.options.length, 1)), available: !!v.available, image: v.image_id })),
    images: p.images.map((i) => ({ id: i.id, url: mediaUrl(i.r2_key) })),
    currency: shop.currency,
    locale: shop.locale,
    digits: minorUnits(shop.currency),
  };
  const opts = p.options
    .map((name, i) => {
      const values = [...new Set(p.variants.map((v) => [v.option1, v.option2, v.option3][i]).filter(Boolean))] as string[];
      return `<div class="opt" data-opt="${i}"><label>${esc(name)}</label><div class="choices">${values
        .map((val) => `<button type="button" data-val="${esc(val)}" aria-pressed="false">${esc(val)}</button>`)
        .join("")}</div></div>`;
    })
    .join("");
  return `<div class="product">
  <div class="gallery">${p.images.map((i, n) => `<img id="img-${esc(i.id)}" src="${esc(mediaUrl(i.r2_key))}" alt="${esc(i.alt || p.title)}"${n ? ' loading="lazy"' : ""}>`).join("") || img(undefined, p.title)}</div>
  <div>
    <h1>${esc(p.title)}</h1>
    <div class="price"><span data-price>${priceRange(p, shop)}</span><span class="compare" data-compare></span></div>
    ${p.options.length && !(p.variants.length === 1 && p.variants[0].title === "Default") ? opts : ""}
    <button class="btn" data-add disabled>Add to cart</button>
    <p class="muted" data-msg></p>
    <div class="rte">${sanitizeHtml(p.description_html)}</div>
  </div>
</div>
<script>
(()=>{const P=${JSON.stringify(data).replace(/</g, "\\u003c")};
const fmt=m=>new Intl.NumberFormat(P.locale,{style:"currency",currency:P.currency,currencyDisplay:"narrowSymbol"}).format(m/10**P.digits);
const sel=P.variants.length===1?[...P.variants[0].options]:P.options.map(()=>null);
const q=new URLSearchParams(location.search).get("variant");const pre=P.variants.find(v=>v.id===q);if(pre)pre.options.forEach((o,i)=>sel[i]=o);
const add=document.querySelector("[data-add]");
function current(){return P.variants.find(v=>v.options.every((o,i)=>!P.options.length||o===sel[i]))}
function draw(){document.querySelectorAll(".opt").forEach(el=>{const i=+el.dataset.opt;el.querySelectorAll("button").forEach(b=>{b.setAttribute("aria-pressed",String(sel[i]===b.dataset.val));
const ok=P.variants.some(v=>v.available&&v.options[i]===b.dataset.val&&v.options.every((o,j)=>j===i||sel[j]==null||o===sel[j]));b.disabled=!ok})});
const v=current();add.disabled=!v||!v.available;add.textContent=v&&!v.available?"Sold out":"Add to cart";
if(v){document.querySelector("[data-price]").textContent=fmt(v.price);document.querySelector("[data-compare]").textContent=v.compare&&v.compare>v.price?fmt(v.compare):"";
if(v.image){const im=document.getElementById("img-"+v.image);if(im)im.parentNode.prepend(im)}}}
document.querySelectorAll(".opt button").forEach(b=>b.onclick=()=>{sel[+b.closest(".opt").dataset.opt]=b.dataset.val;draw()});
add.onclick=()=>{const v=current();if(!v)return;cart.add(v.id,1);document.querySelector("[data-msg]").innerHTML='Added. <a href="/cart">View cart</a>'};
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
  const opt = (c: string) => {
    let n = c;
    try {
      n = names.of(c) ?? c;
    } catch {}
    return `<option value="${esc(c)}">${esc(n)}</option>`;
  };
  return `<h1>Cart</h1>
<div data-cart-body><p class="muted">Loading…</p></div>
<div data-checkout style="display:none;margin:24px 0 80px">
  <p><label>Ship to <select data-country>${countries.map(opt).join("")}${hasRest ? `<option value="*">Somewhere else</option>` : ""}</select></label>
  ${hasRest ? `<select data-country-other style="display:none;margin-left:8px">${rest.map((c) => [c, regionName(names, c)]).sort((a, b) => a[1].localeCompare(b[1])).map(([c, n]) => `<option value="${esc(c)}">${esc(n)}</option>`).join("")}</select>` : ""}</p>
  <p><label>Discount code <input data-code autocomplete="off" maxlength="64" style="width:160px"></label></p>
  <button class="btn" data-go>Checkout</button> <span class="muted" data-err></span>
</div>
<script>
(async()=>{const body=document.querySelector("[data-cart-body]");
async function draw(){const c=cart.get();const ids=Object.keys(c);
if(!ids.length){body.innerHTML='<p class="muted">Your cart is empty. <a href="/collections/all">Keep shopping</a></p>';document.querySelector("[data-checkout]").style.display="none";return}
const r=await fetch("/api/cart",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({items:ids.map(id=>({variant_id:id,quantity:c[id]}))})}).then(r=>r.json());
const known=new Set(r.lines.map(l=>l.variant_id));ids.filter(i=>!known.has(i)).forEach(i=>cart.add(i,-c[i]));
const h=s=>String(s??"").replace(/[&<>"']/g,c=>"&#"+c.charCodeAt(0)+";");
body.innerHTML='<table class="cart">'+r.lines.map(l=>'<tr><td>'+(l.image?'<img src="'+h(l.image)+'" alt="">':'')+'</td><td><a href="/products/'+h(encodeURIComponent(l.handle))+'">'+h(l.title)+'</a><div class="muted">'+(l.variant_title==="Default"?"":h(l.variant_title))+'</div></td><td><button class="btn" style="padding:4px 12px" data-dec="'+h(l.variant_id)+'">−</button> '+h(l.quantity)+' <button class="btn" style="padding:4px 12px" data-inc="'+h(l.variant_id)+'">+</button></td><td style="text-align:right">'+h(l.line_total_formatted)+'</td></tr>').join("")+'</table><p style="text-align:right;font-size:20px">Subtotal '+h(r.subtotal_formatted)+'</p><p class="muted" style="text-align:right">Shipping and taxes calculated at checkout.</p>';
body.querySelectorAll("[data-dec]").forEach(b=>b.onclick=()=>{cart.add(b.dataset.dec,-1);draw()});
body.querySelectorAll("[data-inc]").forEach(b=>b.onclick=()=>{cart.add(b.dataset.inc,1);draw()});
document.querySelector("[data-checkout]").style.display=""}
const sel=document.querySelector("[data-country]"),other=document.querySelector("[data-country-other]");
if(sel&&other)sel.onchange=()=>other.style.display=sel.value==="*"?"":"none";
document.querySelector("[data-go]").onclick=async e=>{e.target.disabled=true;const c=cart.get();
const country=sel.value==="*"&&other?other.value:sel.value;const code=document.querySelector("[data-code]").value.trim()||undefined;
const r=await fetch("/api/checkout",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({country,code,items:Object.keys(c).map(id=>({variant_id:id,quantity:c[id]}))})}).then(r=>r.json()).catch(()=>({error:"Network error"}));
if(r.url){location.href=r.url}else{document.querySelector("[data-err]").textContent=r.error||"Something went wrong";e.target.disabled=false}};
draw()})();
</script>`;
}

export function richPage(title: string, html: string, extra = ""): string {
  return `<article class="rte" style="margin:24px 0 80px"><h1>${esc(title)}</h1>${extra}${sanitizeHtml(html)}</article>`;
}

export function notFound(): string {
  return `<section class="hero"><h1>Not found</h1><p>That page has wandered off. <a href="/">Back home</a></p></section>`;
}
