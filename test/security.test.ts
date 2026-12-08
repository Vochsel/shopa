// Untrusted HTML, media and settings URLs share an origin with /admin: none of them may run script.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { safeUrl, sanitizeHtml } from "../src/lib/util.ts";
import type { Env } from "../src/store/env.ts";
import { admin, fakeInternet, makeEnv, STORE } from "./helpers.ts";

let env: Env;
let net: ReturnType<typeof fakeInternet>;
beforeEach(() => {
  env = makeEnv();
  net = fakeInternet(env);
});
afterEach(() => net.restore());

const BYPASSES = [
  `<img/src=x/onerror=alert(1)>`,
  `<img src=x onerror=alert(1)>`,
  `<a href=javascript:alert(1)>x</a>`,
  `<a href="jav&#x61;script:alert(1)">x</a>`,
  `<a href="&#106;avascript:alert(1)">x</a>`,
  `<a href="java&Tab;script:alert(1)">x</a>`,
  `<a href=" javascript:alert(1)">x</a>`,
  `<a href="JaVaScRiPt:alert(1)">x</a>`,
  `<a href="data:text/html,<script>alert(1)</script>">x</a>`,
  `<base href="https://evil.example/">`,
  `<form action="https://evil.example"><input name="card"><button>Pay</button></form>`,
  `<script>alert(1)</script>`,
  `<scr<script>ipt>alert(1)</script>`,
  `<svg onload=alert(1)><script>alert(1)</script></svg>`,
  `<iframe src="https://evil.example"></iframe>`,
  `<meta http-equiv="refresh" content="0;url=https://evil.example">`,
  `<style>body{display:none}</style>`,
  `<div style="background:url(https://evil.example/x)">x</div>`,
  `<p data-cart-count="1" id="cart">x</p>`,
  `</div></main><p>escape the container</p>`,
];

test("sanitizeHtml: known bypasses produce nothing executable", () => {
  for (const x of BYPASSES) {
    const out = sanitizeHtml(x);
    assert.doesNotMatch(out, /<(script|svg|iframe|base|form|input|meta|style)\b/i, `${x} -> ${out}`);
    assert.doesNotMatch(out, /\son\w+=|javascript:|data:|style=|data-cart|id=/i, `${x} -> ${out}`);
  }
  assert.equal(sanitizeHtml(`</div></main><p>escape the container</p>`), "<p>escape the container</p>", "never closes tags it didn't open");
});

test("sanitizeHtml keeps ordinary product copy", () => {
  const html = `<p>Heavyweight <strong>cotton</strong> &amp; a <a href="/pages/size-guide">size guide</a>.</p><ul><li>One</li></ul><img src="https://cdn.shopify.com/a.jpg?v=1&amp;w=2" alt="Front">`;
  assert.equal(sanitizeHtml(html), `<p>Heavyweight <strong>cotton</strong> &amp; a <a href="/pages/size-guide">size guide</a>.</p><ul><li>One</li></ul><img src="https://cdn.shopify.com/a.jpg?v=1&amp;w=2" alt="Front">`);
  assert.equal(sanitizeHtml(`<a href="https://x.test" target="_blank">x</a>`), `<a href="https://x.test" target="_blank" rel="noopener noreferrer">x</a>`);
});

test("safeUrl allows relative and http(s) only (plus mailto/tel for links)", () => {
  assert.equal(safeUrl("/collections/all"), "/collections/all");
  assert.equal(safeUrl("https://instagram.com/x"), "https://instagram.com/x");
  assert.equal(safeUrl("mailto:hi@shop.test"), "mailto:hi@shop.test");
  assert.equal(safeUrl("mailto:hi@shop.test", "image"), null);
  for (const bad of ["javascript:alert(1)", " javascript:alert(1)", "jav&#x61;script:x", "vbscript:x", "data:text/html,x"]) assert.equal(safeUrl(bad), null, bad);
});

test("media can't be used to serve script on the store origin", async () => {
  const put = (type: string, body: string) => fetch(`${STORE}/api/admin/media/x/evil`, { method: "PUT", headers: { Authorization: "Bearer test-admin-token", "content-type": type }, body });
  assert.equal((await put("text/html", "<script>alert(1)</script>")).status, 415);
  assert.equal((await put("image/svg+xml", `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`)).status, 200);
  const svg = await fetch(`${STORE}/media/x/evil`);
  assert.match(svg.headers.get("content-security-policy") ?? "", /sandbox/);
  assert.equal(svg.headers.get("x-content-type-options"), "nosniff");

  // Anything stored before this check (or put straight into R2) downloads instead of rendering.
  await env.MEDIA.put("legacy/page", "<script>alert(1)</script>", { httpMetadata: { contentType: "text/html" } });
  const legacy = await fetch(`${STORE}/media/legacy/page`);
  assert.equal(legacy.headers.get("content-type"), "application/octet-stream");
  assert.equal(legacy.headers.get("content-disposition"), "attachment");

  const http = await admin("POST", "/media/fetch", { url: "http://img.test/a.png" });
  assert.match(http.error, /https/);
});

test("shop settings refuse javascript: URLs, and old ones never render", async () => {
  const bad = await admin("PUT", "/settings/shop", { value: { nav: [{ title: "Shop", url: "javascript:alert(1)" }] } });
  assert.match(bad.error, /unsafe URLs/);
  assert.deepEqual(await admin("PUT", "/settings/shop", { value: { nav: [{ title: "Shop", url: "/collections/all" }] } }).then((r) => r.ok), true);
  await env.DB.prepare("UPDATE settings SET value = ? WHERE key = 'shop'").bind(JSON.stringify({ nav: [{ title: "Bad", url: "javascript:alert(1)" }], social: { x: "javascript:alert(2)" } })).run();
  const page = await (await fetch(`${STORE}/`)).text();
  assert.doesNotMatch(page, /javascript:alert/);
});
