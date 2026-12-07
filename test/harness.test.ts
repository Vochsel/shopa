import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { BUILTIN_SKILLS, runAgent, type RunOptions } from "../src/harness/agent.ts";
import { dueRoutines, tick } from "../src/harness/autopilot.ts";
import { DEFAULT_CONFIG, type ShopaConfig } from "../src/harness/config.ts";
import { importShopify, mapPrintful } from "../src/harness/importer.ts";
import { gate, runApproved } from "../src/harness/policy.ts";
import { loadSkills } from "../src/harness/skills.ts";
import { StoreClient } from "../src/harness/store-client.ts";
import { Printful } from "../src/lib/printful.ts";
import type { Env } from "../src/store/env.ts";
import { shopTools } from "../src/tools/index.ts";
import { ADMIN, admin, fakeInternet, makeEnv, seedTee, STORE } from "./helpers.ts";

let env: Env;
let net: ReturnType<typeof fakeInternet>;
let faux: ReturnType<typeof fauxProvider>;
let o: RunOptions;

function options(config: Partial<ShopaConfig> = {}): RunOptions {
  const models = createModels();
  models.setProvider(faux.provider);
  const loaded = { root: mkdtempSync(join(tmpdir(), "shopa-")), config: { ...DEFAULT_CONFIG, shop: "Unprompted", storeUrl: STORE, ...config }, brief: "Brand: dry AI humour.", env: process.env };
  const store = new StoreClient(STORE, ADMIN);
  const tenv = { ...process.env, RESEND_API_KEY: "re_test", EMAIL_FROM: "Shop <hi@shop.test>", PRINTFUL_TOKEN: "pf", STRIPE_SECRET_KEY: "sk_test" };
  return { loaded, models: models as any, store, tools: shopTools({ store, env: tenv, loaded, models: models as any, fetch }), model: `faux/${faux.getModel().id}` };
}

beforeEach(() => {
  env = makeEnv();
  net = fakeInternet(env);
  faux = fauxProvider();
  o = options();
});
afterEach(() => net.restore());

test("every built-in skill has a name and description", () => {
  const skills = loadSkills([BUILTIN_SKILLS]);
  assert.ok(skills.length >= 10);
  for (const s of skills) {
    assert.ok(s.description.length > 20, `${s.name} description`);
    assert.ok(s.body.length > 200, `${s.name} body`);
  }
});

test("agent acts on the store; publish actions wait for the owner, then run once approved", async () => {
  await admin("POST", "/customers", [{ email: "fan@example.com", accepts_marketing: true }, { email: "nope@example.com", accepts_marketing: false }]);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("read_skill", { name: "launch-product" })], { stopReason: "toolUse" }),
    fauxAssistantMessage(
      [
        fauxToolCall("save_product", {
          title: "Em Dash Removal Club Tee",
          handle: "em-dash-removal-club-tee",
          options: ["Size"],
          status: "active",
          variants: [{ option1: "M", price: 4900, pod_provider: "printful", pod_variant_id: "4012", pod_files: [{ type: "front", url: "https://img.test/em.png" }] }],
        }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage([fauxToolCall("send_email_campaign", { subject: "New: Em Dash Removal Club", html: "<p>It's here.</p>" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("Launched the tee. The email is waiting for your OK.")]),
  ]);
  const r = await runAgent("Launch the em dash tee and tell subscribers", o);
  assert.equal(r.text, "Launched the tee. The email is waiting for your OK.");
  assert.ok(r.toolCalls.some((c) => c.name === "send_email_campaign" && c.blocked));

  // the write went through
  const page = await (await fetch(`${STORE}/products/em-dash-removal-club-tee`)).text();
  assert.match(page, /Em Dash Removal Club Tee/);
  // the publish didn't
  assert.equal(net.calls.filter((c) => c.url === "https://api.resend.com/emails").length, 0);
  const [pending] = await admin("GET", "/approvals?status=pending");
  assert.equal(pending.tool, "send_email_campaign");
  assert.match(pending.summary, /all subscribers/);

  // the model saw why it was blocked
  const toolResult = r.messages.find((m: any) => m.role === "toolResult" && m.toolName === "send_email_campaign");
  assert.match(JSON.stringify(toolResult.content), /Queued for the owner's approval/);

  // owner approves; the next tick runs it exactly as asked, only to opted-in people
  await admin("POST", `/approvals/${pending.id}`, { status: "approved" });
  await runApproved(o.tools, o.store);
  const sent = net.calls.filter((c) => c.url === "https://api.resend.com/emails");
  assert.deepEqual(
    sent.map((s) => s.body.to),
    ["fan@example.com"],
  );
  assert.match(sent[0].body.html, /unsubscribe\?e=fan%40example\.com/);
  assert.equal((await admin("GET", "/approvals?status=executed")).length, 1);
  await runApproved(o.tools, o.store);
  assert.equal(net.calls.filter((c) => c.url === "https://api.resend.com/emails").length, 1, "never runs twice");

  const events = await admin("GET", "/events?limit=50");
  assert.ok(events.some((e: any) => e.type === "agent.run"));
});

test("policy: observe blocks writes; auto allows spend within budget and asks above it", async () => {
  const save = o.tools.find((t) => t.name === "save_product")!;
  const refund = o.tools.find((t) => t.name === "refund_order")!;
  const ads = o.tools.find((t) => t.name === "meta_ads_set_status")!;
  const cfg = (c: Partial<ShopaConfig>) => ({ ...DEFAULT_CONFIG, ...c });

  assert.equal((await gate(save, {}, cfg({ autonomy: "observe" }), o.store)).allow, false);
  assert.equal((await gate(save, {}, cfg({ autonomy: "assist" }), o.store)).allow, true);
  assert.equal((await gate(refund, { id: "x", amount: 100 }, cfg({ autonomy: "assist" }), o.store)).allow, false);

  const auto = cfg({ autonomy: "auto", budget: { maxPerAction: 5000, maxPerDay: 6000 } });
  assert.equal((await gate(refund, { id: "x", amount: 4000 }, auto, o.store)).allow, true);
  assert.equal((await gate(refund, { id: "x", amount: 9000 }, auto, o.store)).allow, false, "over per-action cap");
  await o.store.event("spend", "earlier", { amount: 4000 });
  assert.equal((await gate(refund, { id: "x", amount: 3000 }, auto, o.store)).allow, false, "over daily cap");
  assert.equal((await gate(ads, { object_id: "1", status: "PAUSED" }, auto, o.store)).allow, true, "pausing is free");
  assert.equal((await gate(save, {}, cfg({ autonomy: "auto", alwaysAsk: ["save_product"] }), o.store)).allow, false);

  // duplicate requests don't pile up
  await gate(refund, { id: "y", amount: 1 }, cfg({}), o.store);
  await gate(refund, { id: "y", amount: 1 }, cfg({}), o.store);
  const pending = (await admin("GET", "/approvals?status=pending")).filter((a: any) => a.args.includes('"y"'));
  assert.equal(pending.length, 1);
});

test("autopilot runs due routines once and records when", async () => {
  o = options({ routines: [{ name: "ops", every: "1h", prompt: "check" }, { name: "review", every: "7d", prompt: "review" }] });
  assert.deepEqual((await dueRoutines(o)).map((r) => r.name), ["ops", "review"]);
  faux.setResponses([fauxAssistantMessage([fauxText("All clear.")]), fauxAssistantMessage([fauxText("Review done.")])]);
  const r = await tick(o);
  assert.deepEqual(r.ran, ["ops", "review"]);
  assert.deepEqual(await dueRoutines(o), []);
  assert.deepEqual((await dueRoutines(o, Date.now() + 2 * 3_600_000)).map((x) => x.name), ["ops"]);
});

test("Shopify + Printful migration keeps handles, prices, images and print files", async () => {
  const shopify = {
    products: [
      {
        id: 111,
        handle: "meat-proxy-old-english-heavy-tee",
        title: "Meat Proxy Old English Heavy Tee",
        body_html: "<p>Heavy.</p>",
        vendor: "unprompted",
        product_type: "T-Shirt",
        tags: ["design-866", "printful"],
        options: [{ name: "Colour" }, { name: "Size" }],
        variants: [
          { id: 9001, title: "Black / M", option1: "Black", option2: "M", option3: null, sku: "MP-B-M", price: "55.00", compare_at_price: null, available: true, grams: 300, featured_image: { id: 71 } },
          { id: 9002, title: "Black / 3XL", option1: "Black", option2: "3XL", option3: null, sku: "MP-B-3XL", price: "63.00", compare_at_price: "70.00", available: true, grams: 330, featured_image: null },
        ],
        images: [
          { id: 71, src: "https://img.test/a.jpg?v=1", position: 1, alt: null },
          { id: 72, src: "https://img.test/b.png", position: 2, alt: "back" },
        ],
      },
      { id: 222, handle: "human-in-the-loop-mug", title: "Human in the Loop Mug", body_html: "", vendor: "unprompted", product_type: "Mug", tags: [], options: [{ name: "Title" }], variants: [{ id: 9101, title: "Default Title", option1: "Default Title", price: "29.00", available: true }], images: [] },
    ],
  };
  net.restore();
  net = fakeInternet(env, (url) => {
    if (url.host === "old.test" && url.pathname === "/products.json") return Response.json(url.searchParams.get("page") === "1" ? shopify : { products: [] });
    if (url.host === "old.test" && url.pathname === "/collections.json") return Response.json({ collections: [{ handle: "tees", title: "Tees", body_html: "" }, { handle: "all", title: "All" }] });
    if (url.host === "old.test" && url.pathname === "/collections/tees/products.json") return Response.json({ products: [{ handle: "meat-proxy-old-english-heavy-tee" }] });
    if (url.host === "api.printful.com" && url.pathname === "/store/products") return Response.json({ code: 200, result: url.searchParams.get("offset") === "0" ? [{ id: 1, name: "Meat Proxy Tee" }] : [] });
    if (url.host === "api.printful.com" && url.pathname === "/store/products/1")
      return Response.json({
        code: 200,
        result: {
          sync_product: { id: 1 },
          sync_variants: [
            { external_id: "9001", variant_id: 4017, name: "Black / M", files: [{ id: 5, type: "default", url: "https://img.test/print.png" }, { type: "preview", url: "https://img.test/p.jpg" }], options: [] },
            { external_id: "9002", variant_id: 4020, name: "Black / 3XL", files: [{ id: 5, type: "default", url: "https://img.test/print.png" }], options: [{ id: "stitch_color", value: "black" }] },
          ],
        },
      });
    return undefined;
  });
  const store = new StoreClient(STORE, ADMIN);
  const report = await importShopify(store, { domain: "old.test", currency: "AUD" });
  assert.equal(report.products, 2);
  assert.equal(report.images, 2);
  assert.equal(report.collections, 1);
  const again = await importShopify(store, { domain: "old.test", currency: "AUD" });
  assert.equal(again.products, 2, "re-runnable");

  const tee = await admin("GET", "/products/meat-proxy-old-english-heavy-tee");
  assert.equal(tee.variants.length, 2, "no duplicate variants after re-run");
  assert.equal(tee.images.length, 2, "no duplicate images after re-run");
  assert.deepEqual(tee.options, ["Colour", "Size"]);
  assert.equal(tee.variants[0].price, 5500);
  assert.equal(tee.variants[1].compare_at_price, 7000);
  assert.equal(tee.variants[0].image_id, "img_sh71");
  const mug = await admin("GET", "/products/human-in-the-loop-mug");
  assert.deepEqual(mug.options, []);
  assert.equal(mug.variants[0].title, "Default");

  const m = await mapPrintful(store, new Printful("pf"));
  assert.equal(m.mapped, 2);
  const mapped = await admin("GET", "/products/meat-proxy-old-english-heavy-tee");
  assert.equal(mapped.variants[1].pod_variant_id, "4020");
  assert.equal(mapped.variants[1].pod_files.length, 1, "preview files are skipped");
  assert.match(mapped.variants[1].pod_files[0].url, /^https:\/\/shop\.test\/media\/print-files\/5\.png$/, "print files copied to our bucket");
  assert.deepEqual(mapped.variants[1].pod_options, [{ id: "stitch_color", value: "black" }]);
  assert.equal(mapped.variants[0].sku, "MP-B-M", "unrelated fields survive the mapping update");

  // old Shopify URLs keep working
  assert.equal((await fetch(`${STORE}/products/meat-proxy-old-english-heavy-tee`)).status, 200);
  assert.match(await (await fetch(`${STORE}/collections/tees`)).text(), /Meat Proxy/);
});

test("tool output is trimmed and a bad tool call doesn't crash the run", async () => {
  await seedTee();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("get_order", { id: "does-not-exist" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("That order doesn't exist.")]),
  ]);
  const r = await runAgent("look up order x", o);
  assert.equal(r.text, "That order doesn't exist.");
  assert.ok(r.toolCalls.some((c) => c.name === "get_order" && c.error));
});
