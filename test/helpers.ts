// Test doubles: D1 on node:sqlite, R2 in memory, and a fetch router that fakes
// Stripe, Printful, Resend and a Shopify store while sending store traffic to the Worker.
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { D1Like, D1Prepared, Env, R2Like } from "../src/store/env.ts";
import { handle } from "../src/store/index.ts";

const tick = () => new Promise<void>((r) => setImmediate(r));

export function d1(): D1Like {
  const db = new DatabaseSync(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(new URL(f, dir), "utf8"));
  const norm = (v: unknown) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);
  const prep = (sql: string, params: unknown[] = []): D1Prepared => ({
    bind: (...p) => prep(sql, p),
    // Real D1 is a network hop per query; yield so concurrent requests interleave like they do in production.
    all: async () => (await tick(), { results: db.prepare(sql).all(...(params.map(norm) as any[])) as any[] }),
    first: async () => (await tick(), (db.prepare(sql).get(...(params.map(norm) as any[])) as any) ?? null),
    run: async () => {
      await tick();
      const r = db.prepare(sql).run(...(params.map(norm) as any[]));
      return { results: [], meta: { changes: Number(r.changes) } };
    },
  });
  return { prepare: (sql) => prep(sql), batch: async (s) => Promise.all(s.map((x) => x.run())) };
}

export function r2(): R2Like & { objects: Map<string, { data: Uint8Array; type?: string }> } {
  const objects = new Map<string, { data: Uint8Array; type?: string }>();
  return {
    objects,
    async get(key) {
      const o = objects.get(key);
      if (!o) return null;
      return { body: new Blob([o.data as Uint8Array<ArrayBuffer>]).stream(), httpMetadata: { contentType: o.type }, arrayBuffer: async () => o.data.buffer as ArrayBuffer };
    },
    async put(key, value, opts) {
      const data = typeof value === "string" ? new TextEncoder().encode(value) : value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBuffer);
      objects.set(key, { data, type: opts?.httpMetadata?.contentType });
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

export const STORE = "https://shop.test";
export const ADMIN = "test-admin-token";
export const AGENT = "test-agent-token";

export function makeEnv(over: Partial<Env> = {}): Env {
  return {
    DB: d1(),
    MEDIA: r2(),
    SHOP_NAME: "Unprompted",
    CURRENCY: "AUD",
    PUBLIC_URL: STORE,
    ADMIN_TOKEN: ADMIN,
    AGENT_TOKEN: AGENT,
    STRIPE_SECRET_KEY: "sk_test_x",
    STRIPE_WEBHOOK_SECRET: "whsec_test",
    PRINTFUL_TOKEN: "pf_test",
    PRINTFUL_STORE_ID: "999",
    PRINTFUL_WEBHOOK_SECRET: "pfhook",
    RESEND_API_KEY: "re_test",
    EMAIL_FROM: "Unprompted <orders@shop.test>",
    OWNER_EMAIL: "owner@shop.test",
    POD_AUTO_CONFIRM: "true",
    ...over,
  };
}

export interface Call {
  method: string;
  url: string;
  body: any;
  headers: Record<string, string>;
}

/** Install a fake global fetch. Returns recorded third-party calls. */
export function fakeInternet(env: Env, extra: (url: URL, init: RequestInit | undefined) => Response | Promise<Response> | undefined = () => undefined) {
  const calls: Call[] = [];
  const pfOrders = new Map<string, any>();
  const real = globalThis.fetch;
  const fake = async (input: any, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    if (url.origin === STORE) return handle(req, env);
    const raw = req.method === "GET" ? "" : await req.clone().text();
    let body: any = raw;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      body = Object.fromEntries(new URLSearchParams(raw));
    }
    calls.push({ method: req.method, url: req.url, body, headers: Object.fromEntries(req.headers) });
    const custom = await extra(url, init);
    if (custom) return custom;
    if (url.host === "api.stripe.com") {
      if (url.pathname === "/v1/checkout/sessions") {
        const sid = `cs_test_${crypto.randomUUID().slice(0, 8)}`;
        return Response.json({ id: sid, url: `https://checkout.stripe.com/c/pay/${sid}` });
      }
      if (url.pathname === "/v1/refunds") return Response.json({ id: "re_1", amount: Number(body.amount ?? 5500) });
      return Response.json({});
    }
    if (url.host === "api.printful.com") {
      const m = /^\/orders\/@(.+)$/.exec(url.pathname);
      if (m && req.method === "GET") {
        const o = pfOrders.get(m[1]);
        return o ? Response.json({ code: 200, result: o }) : Response.json({ code: 404, error: { message: "Not found" } }, { status: 404 });
      }
      if (url.pathname === "/orders" && req.method === "POST") {
        const o = { id: 5550000 + pfOrders.size, external_id: body.external_id, status: url.searchParams.get("confirm") === "true" ? "pending" : "draft", costs: { total: "21.40" } };
        pfOrders.set(body.external_id, o);
        return Response.json({ code: 200, result: o });
      }
      return Response.json({ code: 200, result: {} });
    }
    if (url.host === "api.resend.com") return Response.json({ id: `email_${calls.length}` });
    if (url.host === "img.test") return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), { headers: { "content-type": "image/png" } });
    return new Response("not mocked", { status: 599 });
  };
  globalThis.fetch = fake as typeof fetch;
  return { calls, pfOrders, restore: () => (globalThis.fetch = real), fetch: fake as typeof fetch };
}

export async function admin(method: string, path: string, body?: unknown) {
  const res = await fetch(`${STORE}/api/admin${path}`, { method, headers: { Authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return res.json() as Promise<any>;
}

export async function seedTee() {
  return admin("POST", "/products", {
    handle: "human-in-the-loop-tee",
    title: "Human in the Loop Tee",
    description_html: "<p>Heavyweight cotton.</p><script>alert(1)</script>",
    product_type: "T-Shirt",
    tags: ["design-001", "printful"],
    options: ["Colour", "Size"],
    status: "active",
    variants: [
      { option1: "Black", option2: "M", price: 4900, pod_provider: "printful", pod_variant_id: "4017", pod_files: [{ type: "front", url: "https://img.test/design.png" }] },
      { option1: "Black", option2: "L", price: 4900, pod_provider: "printful", pod_variant_id: "4018", pod_files: [{ type: "front", url: "https://img.test/design.png" }] },
      { option1: "White", option2: "M", price: 5400, available: false, pod_provider: "printful", pod_variant_id: "4011", pod_files: [{ type: "front", url: "https://img.test/design.png" }] },
    ],
  });
}
