// Shopify migration (issue #12): rate limits, Dev Dashboard credentials, policies.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { importShopify, shopifyAdmin } from "../src/harness/importer.ts";
import { StoreClient } from "../src/harness/store-client.ts";
import type { Env } from "../src/store/env.ts";
import { ADMIN, fakeInternet, makeEnv, STORE } from "./helpers.ts";

let env: Env;
let net: ReturnType<typeof fakeInternet>;
let limited = 0;
const product = { id: 1, handle: "tee", title: "Tee", body_html: "", product_type: "", vendor: "", tags: [], options: [{ name: "Title" }], images: [], variants: [{ id: 11, title: "Default Title", price: "49.00", available: true, option1: "Default Title" }] };
beforeEach(() => {
  env = makeEnv();
  limited = 0;
  net = fakeInternet(env, (url, init) => {
    if (url.host === "old.example" && url.pathname === "/products.json") {
      if (limited-- > 0) return new Response("slow down", { status: 429, headers: { "retry-after": "60" } });
      return Response.json({ products: url.searchParams.get("page") === "1" ? [product] : [] });
    }
    if (url.host === "old.example" && url.pathname === "/collections.json") return Response.json({ collections: [] });
    if (url.host === "old.myshopify.com" && url.pathname === "/admin/oauth/access_token") {
      const form = new URLSearchParams(String(init?.body));
      if (form.get("client_id") === "not-installed") return Response.json({ error: "app_not_installed" }, { status: 400 });
      assert.equal(form.get("grant_type"), "client_credentials");
      return Response.json({ access_token: "shpat_minted", scope: "read_products,read_content,read_customers", expires_in: 86399 });
    }
    if (url.host === "old.myshopify.com" && url.pathname.startsWith("/admin/api/")) {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers["X-Shopify-Access-Token"] !== "shpat_minted") return new Response("[API] Invalid API key or access token", { status: 401 });
      const what = url.pathname.split("/").pop();
      if (what === "policies.json") return Response.json({ policies: [{ title: "Refund policy", handle: "refund-policy", body: "<p>Misprints replaced.</p>" }, { title: "Empty", handle: "empty", body: "" }] });
      if (what === "customers.json") return Response.json({ customers: [{ email: "fan@example.com", first_name: "Fan", email_marketing_consent: { state: "subscribed" } }] });
      return Response.json({ pages: [], blogs: [], redirects: [] });
    }
    return undefined;
  });
});
afterEach(() => net.restore());

const store = () => new StoreClient(STORE, ADMIN);

test("rate limits are waited out (Retry-After honoured), within a total cap", async () => {
  limited = 2;
  const waits: number[] = [];
  const r = await importShopify(store(), { domain: "old.example", currency: "AUD", sleep: async (ms) => void waits.push(ms) });
  assert.equal(r.products, 1);
  assert.deepEqual(waits, [60_000, 60_000]);

  limited = 5;
  await assert.rejects(importShopify(store(), { domain: "old.example", currency: "AUD", sleep: async () => {}, maxWaitMs: 120_000 }), /still rate-limited/);
});

test("Dev Dashboard client credentials mint a token on the myshopify domain; missing scopes are reported", async () => {
  const creds = { SHOPIFY_STORE: "old.myshopify.com", SHOPIFY_CLIENT_ID: "id", SHOPIFY_CLIENT_SECRET: "secret" };
  const admin = await shopifyAdmin(creds, "old.example");
  assert.deepEqual(admin, { token: "shpat_minted", shop: "old.myshopify.com", scopes: ["read_products", "read_content", "read_customers"] });

  const r = await importShopify(store(), { domain: "old.example", currency: "AUD", admin, sleep: async () => {} });
  assert.equal(r.policies, 1, "empty policies are skipped");
  assert.equal(r.customers, 1);
  assert.ok(r.warnings.some((w) => /missing scopes: read_online_store_navigation, read_legal_policies/.test(w)));

  const page = await fetch(`${STORE}/pages/refund-policy`);
  assert.match(await page.text(), /Misprints replaced/);
  const old = await fetch(`${STORE}/policies/refund-policy`, { redirect: "manual" });
  assert.equal(old.status, 301);
  assert.equal(old.headers.get("location"), `${STORE}/pages/refund-policy`);
});

test("clear errors: app not installed, no myshopify domain", async () => {
  await assert.rejects(shopifyAdmin({ SHOPIFY_STORE: "old.myshopify.com", SHOPIFY_CLIENT_ID: "not-installed", SHOPIFY_CLIENT_SECRET: "s" }, "old.example"), /isn't installed on old\.myshopify\.com/);
  await assert.rejects(shopifyAdmin({ SHOPIFY_CLIENT_ID: "id", SHOPIFY_CLIENT_SECRET: "s" }, "old.example"), /SHOPIFY_STORE/);
  assert.equal(await shopifyAdmin({}, "old.example"), undefined);
  assert.deepEqual(await shopifyAdmin({ SHOPIFY_ADMIN_TOKEN: "shpat_legacy", SHOPIFY_STORE: "old.myshopify.com" }, "old.example"), { token: "shpat_legacy", shop: "old.myshopify.com" });
});
