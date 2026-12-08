// The policy gate: decides, per tool call, whether the agent may act alone or must ask.
//
//   observe : read only
//   assist  : read + write freely; publish (emails, discounts, MCP) and spend need approval   [default]
//   auto    : read + write + publish freely; spend allowed within budget caps, else approval
import type { ShopaConfig } from "./config.ts";
import { withApproval, type StoreClient } from "./store-client.ts";
import type { ShopTool } from "./tool.ts";

export type Decision = { allow: true; cost?: number } | { allow: false; reason: string };

function sameArgs(a: string, b: unknown) {
  try {
    return JSON.stringify(JSON.parse(a)) === JSON.stringify(b);
  } catch {
    return false;
  }
}

export async function spentToday(store: StoreClient): Promise<number> {
  const rows: any[] = await store.post("/query", {
    sql: "SELECT COALESCE(SUM(CAST(json_extract(data, '$.amount') AS INTEGER)), 0) AS spent FROM events WHERE type = 'spend' AND ts >= strftime('%Y-%m-%dT00:00:00Z','now')",
  });
  return Number(rows[0]?.spent ?? 0);
}

export async function gate(tool: ShopTool, args: any, config: ShopaConfig, store: StoreClient): Promise<Decision> {
  const risk = tool.risk;
  if (risk === "read") return { allow: true };
  if (config.autonomy === "observe") {
    return { allow: false, reason: "Observe mode: you can't change anything. Describe what you would do in your report instead." };
  }
  // ownerApproval tools are checked by the store itself, so they always go through the queue.
  const forced = config.alwaysAsk.includes(tool.name) || tool.ownerApproval === true;
  if (!forced && risk === "write") return { allow: true };
  if (!forced && risk === "publish" && config.autonomy === "auto") return { allow: true };

  const cost = risk === "spend" && tool.cost ? await Promise.resolve(tool.cost(args)).catch(() => undefined) : undefined;
  if (!forced && risk === "spend" && config.autonomy === "auto" && cost !== undefined) {
    if (cost === 0) return { allow: true, cost };
    const today = await spentToday(store).catch(() => Number.POSITIVE_INFINITY);
    if (cost <= config.budget.maxPerAction && today + cost <= config.budget.maxPerDay) return { allow: true, cost };
  }

  // Needs the owner. Reuse a matching pending request instead of piling up duplicates.
  const pending: any[] = await store.get("/approvals?status=pending").catch(() => []);
  const dupe = pending.find((p) => p.tool === tool.name && sameArgs(p.args, args));
  const summary = tool.summarize?.(args) ?? `${tool.name} ${JSON.stringify(args).slice(0, 160)}`;
  const approvalId = dupe?.id ?? (await store.post("/approvals", { tool: tool.name, args, summary, cost, reason: `risk: ${risk}${forced ? " (always ask)" : ""}` })).id;
  return {
    allow: false,
    reason: `Queued for the owner's approval (${approvalId}): "${summary}". It runs automatically once approved. Don't retry it; carry on with other work and mention it in your report.`,
  };
}

/**
 * Run owner-approved actions exactly as the agent asked for them, each at most once: an
 * approval is claimed (approved -> executing) on the store before it runs, so overlapping
 * runners (autopilot, a CI tick, `shopa approvals`) can't both execute it.
 */
export async function runApproved(tools: ShopTool[], store: StoreClient, log: (s: string) => void = () => {}) {
  const approved: any[] = await store.get("/approvals?status=approved");
  for (const a of approved) {
    const claimed = await store.post(`/approvals/${a.id}/claim`).then(
      () => true,
      () => false,
    );
    if (!claimed) continue; // someone else got it
    if (a.tool === "ask_owner") {
      await store.post(`/approvals/${a.id}`, { status: "executed", result: { answer: "yes" } });
      continue;
    }
    const t = tools.find((x) => x.name === a.tool);
    if (!t) {
      await store.post(`/approvals/${a.id}`, { status: "failed", result: { error: `unknown tool ${a.tool}` } });
      continue;
    }
    const args = JSON.parse(a.args || "{}");
    try {
      const r = await withApproval(a.id, () => t.execute(`approved-${a.id}`, args));
      const text = r?.content?.find((c: any) => c.type === "text")?.text ?? "";
      if (a.cost) await store.event("spend", `Approved spend: ${a.summary}`, { amount: a.cost, approval: a.id });
      await store.post(`/approvals/${a.id}`, { status: "executed", result: { ok: true, output: text.slice(0, 2000) } });
      await store.event("approval.executed", a.summary, { id: a.id });
      log(`✓ ran approved: ${a.summary}`);
    } catch (e: any) {
      await store.post(`/approvals/${a.id}`, { status: "failed", result: { error: e.message } }).catch(() => {});
      await store.event("approval.failed", `${a.summary}: ${e.message}`, { id: a.id });
      log(`✗ approved action failed: ${a.summary}: ${e.message}`);
    }
  }
}
