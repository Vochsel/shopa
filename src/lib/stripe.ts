// Minimal Stripe REST client. fetch + WebCrypto only, so it runs in Workers and Node.

export type StripeParams = Record<string, unknown>;

/** Encode nested objects/arrays the way Stripe expects: a[b][0][c]=v */
export function formEncode(params: StripeParams, prefix = ""): string {
  const parts: string[] = [];
  const walk = (value: unknown, key: string) => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) value.forEach((v, i) => walk(v, `${key}[${i}]`));
    else if (typeof value === "object") for (const [k, v] of Object.entries(value)) walk(v, key ? `${key}[${k}]` : k);
    else parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  };
  walk(params, prefix);
  return parts.join("&");
}

export class StripeError extends Error {
  status: number;
  body: unknown;
  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export class Stripe {
  private key: string;
  private base: string;
  constructor(key: string, base = "https://api.stripe.com/v1") {
    this.key = key;
    this.base = base;
  }

  async request<T = any>(method: "GET" | "POST" | "DELETE", path: string, params?: StripeParams, idempotencyKey?: string): Promise<T> {
    const body = params ? formEncode(params) : "";
    const url = method === "GET" && body ? `${this.base}${path}?${body}` : `${this.base}${path}`;
    const headers: Record<string, string> = { Authorization: `Bearer ${this.key}` };
    if (method !== "GET") headers["Content-Type"] = "application/x-www-form-urlencoded";
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    const res = await fetch(url, { method, headers, body: method === "GET" ? undefined : body });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new StripeError(json?.error?.message ?? `Stripe ${res.status}`, res.status, json);
    return json as T;
  }

  createCheckoutSession(params: StripeParams, idempotencyKey?: string) {
    return this.request("POST", "/checkout/sessions", params, idempotencyKey);
  }
  getCheckoutSession(id: string) {
    return this.request("GET", `/checkout/sessions/${id}`, { expand: ["total_details.breakdown"] });
  }
  refund(paymentIntent: string, amount?: number, reason?: string, idempotencyKey?: string) {
    return this.request("POST", "/refunds", { payment_intent: paymentIntent, amount, reason }, idempotencyKey);
  }
  balance() {
    return this.request("GET", "/balance");
  }
  listBalanceTransactions(params: StripeParams = { limit: 100 }) {
    return this.request("GET", "/balance_transactions", params);
  }
  createCoupon(params: StripeParams) {
    return this.request("POST", "/coupons", params);
  }
  createPromotionCode(params: StripeParams) {
    return this.request("POST", "/promotion_codes", params);
  }
  listPromotionCodes(params: StripeParams = { limit: 100, active: true }) {
    return this.request("GET", "/promotion_codes", params);
  }
}

const enc = new TextEncoder();

function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function hmacSha256Hex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(payload)));
}

/** Verify a Stripe-Signature header (t=...,v1=...). Returns the parsed event or throws. */
export async function verifyStripeWebhook(payload: string, header: string | null, secret: string, toleranceSec = 300, now = Date.now()): Promise<any> {
  if (!header) throw new Error("missing Stripe-Signature");
  const parts = Object.fromEntries(
    header.split(",").map((p) => {
      const i = p.indexOf("=");
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    }),
  );
  const signatures = header
    .split(",")
    .filter((p) => p.trim().startsWith("v1="))
    .map((p) => p.trim().slice(3));
  const t = Number(parts.t);
  if (!t || signatures.length === 0) throw new Error("malformed Stripe-Signature");
  if (Math.abs(now / 1000 - t) > toleranceSec) throw new Error("Stripe signature timestamp outside tolerance");
  const expected = await hmacSha256Hex(secret, `${t}.${payload}`);
  if (!signatures.some((s) => timingSafeEqual(s, expected))) throw new Error("bad Stripe signature");
  return JSON.parse(payload);
}

/** For tests and local tools: build a valid Stripe-Signature header. */
export async function signStripePayload(payload: string, secret: string, t = Math.floor(Date.now() / 1000)): Promise<string> {
  return `t=${t},v1=${await hmacSha256Hex(secret, `${t}.${payload}`)}`;
}
