// Health sweep: the things that quietly go wrong in a shop nobody is watching. Run from cron;
// the owner gets one digest email when something needs them (again only if it changes, or
// daily while it persists). Also served at /api/admin/health, and a detail-free /healthz for
// an uptime monitor.
import { esc } from "../lib/util.ts";
import { all, first, getSetting, setSetting, shopSettings } from "./db.ts";
import type { Env } from "./env.ts";

export interface Problem {
  key: string;
  severity: "urgent" | "warn";
  message: string;
  orders?: number[];
}

const ago = (spec: string) => `strftime('%Y-%m-%dT%H:%M:%fZ','now','${spec}')`;

export async function healthChecks(env: Env): Promise<Problem[]> {
  const db = env.DB;
  const problems: Problem[] = [];
  const orders = async (key: string, severity: Problem["severity"], what: string, where: string) => {
    const rows = await all(db, `SELECT number FROM orders WHERE ${where} ORDER BY created_at LIMIT 20`);
    if (rows.length) problems.push({ key, severity, message: `${rows.length} order${rows.length > 1 ? "s" : ""} ${what}`, orders: rows.map((r) => r.number) });
  };
  await orders("unsent", "urgent", "paid more than 2 hours ago and not sent to Printful", `status IN ('paid','submitting') AND pod_order_id IS NULL AND updated_at < ${ago("-2 hours")}`);
  await orders("needs_action", "urgent", "need a decision (failed, on hold, or cancelled by Printful)", `status IN ('failed','on_hold','pod_cancelled')`);
  await orders("stale_drafts", "warn", "waiting as Printful drafts for over a day (confirm them, or turn on POD_AUTO_CONFIRM)", `status = 'fulfilling' AND pod_status = 'draft' AND COALESCE(livemode, 1) = 1 AND updated_at < ${ago("-1 day")}`);
  await orders("slow_production", "warn", "in production for over 10 days with no shipment", `status = 'fulfilling' AND COALESCE(pod_status,'') != 'draft' AND updated_at < ${ago("-10 days")}`);

  const webhookErrors = await first(db, `SELECT COUNT(*) AS n FROM events WHERE type IN ('webhook.error','webhook.mode_mismatch') AND ts >= ${ago("-1 day")}`);
  if (webhookErrors?.n) problems.push({ key: "webhooks", severity: "urgent", message: `${webhookErrors.n} webhook error(s) in the last day (see the journal)` });

  const agentErrors = await first(db, `SELECT COUNT(*) AS n FROM events WHERE (type = 'agent.error' OR (type = 'agent.run' AND summary LIKE '%Run failed:%')) AND ts >= ${ago("-1 day")}`);
  if (agentErrors?.n) problems.push({ key: "agent_errors", severity: "warn", message: `${agentErrors.n} agent run(s) failed in the last day` });
  const lastRun = await first(db, "SELECT MAX(ts) AS ts FROM events WHERE type = 'agent.run'");
  if (lastRun?.ts && lastRun.ts < new Date(Date.now() - 36 * 3600e3).toISOString()) problems.push({ key: "agent_silent", severity: "warn", message: `The agent hasn't run since ${lastRun.ts.slice(0, 16).replace("T", " ")} UTC (is autopilot on?)` });

  const oldApprovals = await first(db, `SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending' AND created_at < ${ago("-3 days")}`);
  if (oldApprovals?.n) problems.push({ key: "approvals", severity: "warn", message: `${oldApprovals.n} approval request(s) waiting for more than 3 days` });

  if (!env.STRIPE_WEBHOOK_SECRET && env.STRIPE_SECRET_KEY) problems.push({ key: "stripe_webhook", severity: "urgent", message: "Stripe is set up but its webhook secret isn't: paid orders won't be recorded. Run shopa setup." });
  if (!env.PRINTFUL_TOKEN) problems.push({ key: "printful", severity: "urgent", message: "PRINTFUL_TOKEN isn't set: paid orders can't be printed." });
  // Taking real money with no tax decision: receipts show no GST/VAT and nothing is collected.
  if (/^(sk|rk)_live_/.test(env.STRIPE_SECRET_KEY ?? "")) {
    const shop = await shopSettings(env);
    if (!shop.automaticTax && !shop.taxExempt) {
      problems.push({ key: "tax", severity: "warn", message: "Tax isn't decided: checkout charges no GST/VAT. If you're registered, turn on Stripe Tax (automaticTax, with your registrations added in Stripe); if you're not, set taxExempt so this stops." });
    }
  }
  if (!(env.RESEND_API_KEY && env.EMAIL_FROM && env.OWNER_EMAIL)) problems.push({ key: "alerts", severity: "warn", message: "Owner alerts are off (needs RESEND_API_KEY, EMAIL_FROM and OWNER_EMAIL): you won't hear about any of this by email." });
  return problems;
}

/** Email the owner a digest when the set of problems changes, or once a day while it persists. */
export async function healthAlert(env: Env, problems: Problem[], send: (subject: string, html: string) => Promise<void>) {
  const signature = problems.map((p) => `${p.key}:${(p.orders ?? []).join(",")}`).sort().join("|");
  const last = await getSetting<{ signature?: string; at?: string }>(env.DB, "health_alert", {});
  const dayOld = !last.at || Date.parse(last.at) < Date.now() - 23 * 3600e3;
  if (!problems.length || (signature === last.signature && !dayOld)) {
    if (!problems.length && last.signature) await setSetting(env.DB, "health_alert", {});
    return false;
  }
  const urgent = problems.filter((p) => p.severity === "urgent").length;
  const html = `<p>${urgent ? "Things need you:" : "Worth a look:"}</p><ul>${problems
    .map((p) => `<li>${p.severity === "urgent" ? "<b>" : ""}${esc(p.message)}${p.severity === "urgent" ? "</b>" : ""}${p.orders?.length ? ` (#${p.orders.join(", #")})` : ""}</li>`)
    .join("")}</ul><p>Details at /admin.</p>`;
  await send(`${urgent ? `${urgent} urgent: ` : ""}${problems[0].message}${problems.length > 1 ? ` (+${problems.length - 1} more)` : ""}`, html);
  await setSetting(env.DB, "health_alert", { signature, at: new Date().toISOString() });
  return true;
}
