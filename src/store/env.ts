// Minimal structural types for the Cloudflare bindings we use, so the store
// also runs under Node tests with a node:sqlite-backed D1 and an in-memory R2.

export interface D1Result<T = any> {
  results: T[];
  meta?: any;
}
export interface D1Prepared {
  bind(...values: unknown[]): D1Prepared;
  all<T = any>(): Promise<D1Result<T>>;
  first<T = any>(): Promise<T | null>;
  run(): Promise<D1Result>;
}
export interface D1Like {
  prepare(sql: string): D1Prepared;
  batch(statements: D1Prepared[]): Promise<D1Result[]>;
  exec?(sql: string): Promise<unknown>;
}

export interface R2ObjectLike {
  body: ReadableStream | null;
  httpEtag?: string;
  httpMetadata?: { contentType?: string; cacheControl?: string };
  arrayBuffer(): Promise<ArrayBuffer>;
}
export interface R2Like {
  get(key: string): Promise<R2ObjectLike | null>;
  put(key: string, value: ArrayBuffer | Uint8Array | ReadableStream | string, opts?: { httpMetadata?: { contentType?: string; cacheControl?: string } }): Promise<unknown>;
  delete(key: string): Promise<void>;
}

export interface Env {
  DB: D1Like;
  MEDIA: R2Like;
  // vars
  SHOP_NAME?: string;
  CURRENCY?: string; // ISO code, e.g. AUD
  PUBLIC_URL?: string; // https://unprompted.clothing
  POD_AUTO_CONFIRM?: string; // "true" lets paid orders go straight to production (charges the POD wallet)
  EMAIL_FROM?: string; // "Unprompted <orders@unprompted.clothing>"
  OWNER_EMAIL?: string; // gets approval + failure alerts
  // secrets
  ADMIN_TOKEN?: string; // the owner: dashboard + full admin API
  AGENT_TOKEN?: string; // the agent: admin API without approving its own requests
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  PRINTFUL_TOKEN?: string;
  PRINTFUL_STORE_ID?: string;
  PRINTFUL_WEBHOOK_SECRET?: string;
  RESEND_API_KEY?: string;
  MEDIA_SIGNING_KEY?: string; // signs print-file URLs for Printful (falls back to ADMIN_TOKEN)
}
