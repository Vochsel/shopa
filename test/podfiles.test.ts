// Print files are private: never in public JSON, never at /media, only signed URLs for Printful.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { signStripePayload } from "../src/lib/stripe.ts";
import type { Env } from "../src/store/env.ts";
import { mediaKeyOf, signedFileUrl } from "../src/store/podfiles.ts";
import { admin, fakeInternet, makeEnv, STORE } from "./helpers.ts";

let env: Env;
let net: ReturnType<typeof fakeInternet>;
beforeEach(() => {
  env = makeEnv();
  net = fakeInternet(env);
});
afterEach(() => net.restore());

async function seedWithPrivateFiles() {
  await env.MEDIA.put("print-files/front.png", new Uint8Array([1, 2, 3]), { httpMetadata: { contentType: "image/png" } });
  await env.MEDIA.put("print-files/back.png", new Uint8Array([4, 5, 6]), { httpMetadata: { contentType: "image/png" } });
  return admin("POST", "/products", {
    handle: "secret-tee",
    title: "Secret Tee",
    status: "active",
    variants: [
      {
        price: 4900,
        pod_provider: "printful",
        pod_variant_id: "4012",
        // one host-free key, one absolute URL from an old workers.dev import
        pod_files: [{ type: "front", url: "/media/print-files/front.png" }, { type: "back", url: "https://shopa.old.workers.dev/media/print-files/back.png" }],
      },
    ],
  });
}

test("public product JSON has no print files or POD mapping", async () => {
  await seedWithPrivateFiles();
  for (const suffix of [".json", ".js"]) {
    const text = await (await fetch(`${STORE}/products/secret-tee${suffix}`)).text();
    assert.doesNotMatch(text, /pod_files|pod_variant_id|print-files|pod_options/, suffix);
  }
  assert.equal((await fetch(`${STORE}/media/print-files/front.png`)).status, 404);
});

test("orders hand Printful signed URLs on the current domain; the signature is checked", async () => {
  const p = await seedWithPrivateFiles();
  const c: any = await (await fetch(`${STORE}/api/checkout`, { method: "POST", body: JSON.stringify({ items: [{ variant_id: p.variants[0].id, quantity: 1 }], country: "AU" }) })).json();
  const o = await admin("GET", `/orders/${c.order_id}`);
  const session = { id: o.stripe_session_id, payment_status: "paid", metadata: { order_id: o.id }, amount_total: 5900, payment_intent: "pi_1", customer_details: { email: "a@b.test" }, collected_information: { shipping_details: { name: "A", address: { line1: "1 St", city: "Sydney", country: "AU", postal_code: "2000" } } } };
  const payload = JSON.stringify({ id: "evt_1", type: "checkout.session.completed", data: { object: session } });
  await fetch(`${STORE}/webhooks/stripe`, { method: "POST", headers: { "stripe-signature": await signStripePayload(payload, "whsec_test") }, body: payload });

  const files = net.calls.find((x) => x.url.startsWith("https://api.printful.com/orders?"))!.body.items[0].files;
  assert.equal(files.length, 2);
  for (const f of files) assert.match(f.url, /^https:\/\/shop\.test\/pod-files\/print-files\/(front|back)\.png\?exp=\d+&sig=[\w-]+$/);
  const ok = await fetch(files[0].url);
  assert.equal(ok.status, 200);
  assert.deepEqual([...new Uint8Array(await ok.arrayBuffer())], [1, 2, 3]);

  assert.equal((await fetch(files[0].url.replace(/sig=[\w-]{4}/, "sig=AAAA"))).status, 404, "tampered signature");
  assert.equal((await fetch(files[0].url.replace("front.png", "back.png"))).status, 404, "signature is per file");
  const expired = await signedFileUrl(env, STORE, "print-files/front.png", 1_000_000);
  assert.equal((await fetch(expired)).status, 404, "expired");
});

test("mediaKeyOf reads keys from relative and absolute media URLs only", () => {
  assert.equal(mediaKeyOf("/media/print-files/a.png"), "print-files/a.png");
  assert.equal(mediaKeyOf("https://old.workers.dev/media/print-files/a%20b.png"), "print-files/a b.png");
  assert.equal(mediaKeyOf("https://files.cdn.printful.com/x.png"), null);
});
