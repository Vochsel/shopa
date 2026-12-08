// Health sweep: stuck orders and silent failures reach the owner, once, not every 30 minutes.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { cron } from "../src/store/commerce.ts";
import { run } from "../src/store/db.ts";
import type { Env } from "../src/store/env.ts";
import { healthChecks } from "../src/store/health.ts";
import { admin, fakeInternet, makeEnv, STORE } from "./helpers.ts";

let env: Env;
let net: ReturnType<typeof fakeInternet>;
beforeEach(() => {
  env = makeEnv();
  net = fakeInternet(env);
});
afterEach(() => net.restore());

const ownerMails = () => net.calls.filter((c) => c.url === "https://api.resend.com/emails" && c.body.to === "owner@shop.test");

async function order(number: number, status: string, hoursAgo: number, extra = "") {
  const ts = new Date(Date.now() - hoursAgo * 3600e3).toISOString();
  await run(env.DB, `INSERT INTO orders (id, number, status, email, currency, subtotal, shipping_total, tax_total, total, items, created_at, updated_at${extra ? ", pod_status" : ""}) VALUES (?, ?, ?, 'a@b.test', 'AUD', 5000, 900, 0, 5900, '[]', ?, ?${extra ? ", ?" : ""})`, `ord_${number}`, number, status, ts, ts, ...(extra ? [extra] : []));
}

test("a healthy shop has no problems and sends nothing", async () => {
  assert.deepEqual(await healthChecks(env), []);
  await cron(env);
  assert.equal(ownerMails().length, 0);
});

test("stuck and failed orders are reported, with order numbers", async () => {
  await order(1001, "paid", 3);
  await order(1002, "failed", 1);
  await order(1003, "fulfilling", 30, "draft");
  await order(1004, "paid", 0.5); // too fresh to worry about
  const p = await healthChecks(env);
  assert.deepEqual(p.find((x) => x.key === "unsent")?.orders, [1001]);
  assert.deepEqual(p.find((x) => x.key === "needs_action")?.orders, [1002]);
  assert.deepEqual(p.find((x) => x.key === "stale_drafts")?.orders, [1003]);
  assert.deepEqual((await admin("GET", "/health")).problems.map((x: any) => x.key).sort(), ["needs_action", "stale_drafts", "unsent"]);
});

test("the owner gets one digest; the same problems don't re-alert every cron run, new ones do", async () => {
  env.PRINTFUL_TOKEN = undefined; // keep cron from fulfilling the paid order
  await order(2001, "failed", 1);
  await cron(env);
  await cron(env);
  assert.equal(ownerMails().length, 1);
  assert.match(ownerMails()[0].body.subject, /urgent/);
  await order(2002, "on_hold", 1);
  await cron(env);
  assert.equal(ownerMails().length, 2, "a new problem alerts again");
});

test("/healthz answers without details", async () => {
  const r = await fetch(`${STORE}/healthz`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
});
