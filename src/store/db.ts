import type { D1Like, Env } from "./env.ts";
import { parseJson } from "../lib/util.ts";

export interface Product {
  id: string;
  handle: string;
  title: string;
  description_html: string;
  product_type: string;
  vendor: string;
  tags: string[];
  options: string[];
  status: "draft" | "active" | "archived";
  seo_title: string | null;
  seo_description: string | null;
  source: string | null;
  position: number;
  created_at: string;
  updated_at: string;
  variants: Variant[];
  images: Image[];
}
export interface Variant {
  id: string;
  product_id: string;
  title: string;
  sku: string | null;
  price: number;
  compare_at_price: number | null;
  option1: string | null;
  option2: string | null;
  option3: string | null;
  position: number;
  available: number;
  weight_grams: number | null;
  image_id: string | null;
  pod_provider: string | null;
  pod_variant_id: string | null;
  pod_files: { type?: string; url: string }[];
  pod_options: { id: string; value: unknown }[];
  source: string | null;
}
export interface Image {
  id: string;
  product_id: string | null;
  r2_key: string;
  alt: string;
  position: number;
  kind: string;
  width: number | null;
  height: number | null;
}

export async function all<T = any>(db: D1Like, sql: string, ...params: unknown[]): Promise<T[]> {
  return (await db.prepare(sql).bind(...params).all<T>()).results ?? [];
}
export async function first<T = any>(db: D1Like, sql: string, ...params: unknown[]): Promise<T | null> {
  return db.prepare(sql).bind(...params).first<T>();
}
export async function run(db: D1Like, sql: string, ...params: unknown[]) {
  return db.prepare(sql).bind(...params).run();
}

function hydrateVariant(v: any): Variant {
  return { ...v, pod_files: parseJson(v.pod_files, []), pod_options: parseJson(v.pod_options, []) };
}

export async function loadProducts(db: D1Like, where = "status = 'active'", ...params: unknown[]): Promise<Product[]> {
  const rows = await all(db, `SELECT * FROM products WHERE ${where} ORDER BY position, created_at DESC`, ...params);
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const marks = ids.map(() => "?").join(",");
  const variants = await all(db, `SELECT * FROM variants WHERE product_id IN (${marks}) ORDER BY position`, ...ids);
  const images = await all<Image>(db, `SELECT * FROM images WHERE product_id IN (${marks}) ORDER BY position`, ...ids);
  return rows.map((r) => ({
    ...r,
    tags: parseJson(r.tags, []),
    options: parseJson(r.options, []),
    variants: variants.filter((v) => v.product_id === r.id).map(hydrateVariant),
    images: images.filter((i) => i.product_id === r.id),
  }));
}

export async function loadProduct(db: D1Like, handleOrId: string, includeDrafts = false): Promise<Product | null> {
  const status = includeDrafts ? "" : " AND status = 'active'";
  const [p] = await loadProducts(db, `(handle = ? OR id = ?)${status}`, handleOrId, handleOrId);
  return p ?? null;
}

/** What the public may see of a product: no print-on-demand mapping, print files or import ids. */
export function publicProduct(p: Product) {
  const { source: _s, ...rest } = p;
  return { ...rest, variants: p.variants.map(({ pod_provider: _a, pod_variant_id: _b, pod_files: _c, pod_options: _d, source: _e, ...v }) => v) };
}

export async function getSetting<T>(db: D1Like, key: string, fallback: T): Promise<T> {
  const row = await first<{ value: string }>(db, "SELECT value FROM settings WHERE key = ?", key);
  return row ? parseJson(row.value, fallback) : fallback;
}
export async function setSetting(db: D1Like, key: string, value: unknown) {
  await run(db, "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, JSON.stringify(value));
}

export async function logEvent(db: D1Like, type: string, summary: string, data: unknown = {}, actor = "store") {
  await run(db, "INSERT INTO events (actor, type, summary, data) VALUES (?, ?, ?, ?)", actor, type, summary, JSON.stringify(data));
}

export interface ShippingRate {
  id: string;
  name: string;
  amount: number; // minor units
  countries: string[]; // ISO-2, or ["*"] for rest of world
  min_days?: number;
  max_days?: number;
  free_over?: number; // free shipping when the subtotal after discounts >= this
  /** Charge Printful's STANDARD rate for the cart instead of `amount` (which stays the fallback). */
  from_printful?: { markup_pct?: number; add?: number; round_to?: number };
}

export interface ShopSettings {
  name: string;
  currency: string;
  locale: string;
  tagline: string;
  announcement: string;
  theme: { bg: string; fg: string; muted: string; accent: string; font: string; headingFont: string };
  shipping: ShippingRate[];
  automaticTax: boolean;
  /** Owner's decision that the shop isn't registered for GST/VAT, so no tax is charged. */
  taxExempt?: boolean;
  social: Record<string, string>;
  nav: { title: string; url: string }[];
  footerNav: { title: string; url: string }[];
  home: { heroTitle: string; heroText: string; heroImage?: string; featuredCollection?: string };
  analytics?: { plausibleDomain?: string; metaPixelId?: string; googleTagId?: string };
}

export async function shopSettings(env: Env): Promise<ShopSettings> {
  const s = await getSetting<Partial<ShopSettings>>(env.DB, "shop", {});
  const currency = (s.currency ?? env.CURRENCY ?? "USD").toUpperCase();
  return {
    name: s.name ?? env.SHOP_NAME ?? "Shop",
    currency,
    locale: s.locale ?? "en-AU",
    tagline: s.tagline ?? "",
    announcement: s.announcement ?? "",
    theme: { bg: "#f6f4ef", fg: "#111111", muted: "#6b6b6b", accent: "#111111", font: "ui-sans-serif, system-ui, -apple-system, 'Helvetica Neue', Arial, sans-serif", headingFont: "ui-sans-serif, system-ui, -apple-system, 'Helvetica Neue', Arial, sans-serif", ...(s.theme ?? {}) },
    shipping: s.shipping ?? [{ id: "standard", name: "Standard shipping", amount: 1000, countries: ["*"], min_days: 5, max_days: 12 }],
    automaticTax: s.automaticTax ?? false,
    taxExempt: s.taxExempt ?? false,
    social: s.social ?? {},
    nav: s.nav ?? [
      { title: "Shop", url: "/collections/all" },
      { title: "About", url: "/pages/about" },
    ],
    footerNav: s.footerNav ?? [
      { title: "Shipping", url: "/pages/shipping" },
      { title: "Returns", url: "/pages/returns" },
      { title: "Contact", url: "/pages/contact" },
    ],
    home: { heroTitle: s.home?.heroTitle ?? s.name ?? env.SHOP_NAME ?? "Shop", heroText: s.home?.heroText ?? s.tagline ?? "", ...(s.home ?? {}) },
    analytics: s.analytics,
  };
}

export function ratesForCountry(rates: ShippingRate[], country: string): ShippingRate[] {
  const exact = rates.filter((r) => r.countries.includes(country.toUpperCase()));
  return exact.length ? exact : rates.filter((r) => r.countries.includes("*"));
}
