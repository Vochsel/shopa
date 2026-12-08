// Order state machine. Every status change goes through `transition`, a single
// compare-and-set UPDATE, so two concurrent webhooks / cron runs / agent calls can
// never both win the same transition. Statuses are documented in migrations/0002.
import { run } from "./db.ts";
import type { D1Like } from "./env.ts";

export type OrderStatus =
  | "pending"
  | "checkout_failed"
  | "payment_failed"
  | "cancelled"
  | "paid"
  | "submitting"
  | "failed"
  | "on_hold"
  | "fulfilling"
  | "pod_cancelled"
  | "shipped"
  | "delivered"
  | "refunded";

/** Paid orders whose money is still with us (revenue). */
export const REVENUE_STATUSES: OrderStatus[] = ["paid", "submitting", "failed", "on_hold", "fulfilling", "shipped", "delivered"];
/** Paid orders that may be (re)sent to print-on-demand when they have no POD order yet. */
export const FULFILLABLE: OrderStatus[] = ["paid", "failed", "on_hold"];
/** Statuses the owner or agent may set by hand, and where from. */
export const MANUAL_TRANSITIONS: Partial<Record<OrderStatus, OrderStatus[]>> = {
  delivered: ["shipped"],
  cancelled: ["pending", "paid", "failed", "on_hold"],
};

const now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

/**
 * Move an order from one of `from` to `to`, setting `patch` columns in the same statement.
 * Returns true only for the caller that actually made the change.
 */
export async function transition(db: D1Like, orderId: string, from: OrderStatus[], to: OrderStatus, patch: Record<string, unknown> = {}): Promise<boolean> {
  const cols = Object.keys(patch);
  for (const c of cols) if (!/^[a-z_]+$/.test(c)) throw new Error(`bad column ${c}`);
  const set = ["status = ?", ...cols.map((c) => `${c} = ?`), `updated_at = ${now}`].join(", ");
  const r = await run(db, `UPDATE orders SET ${set} WHERE id = ? AND status IN (${from.map(() => "?").join(",")})`, to, ...cols.map((c) => patch[c]), orderId, ...from);
  return changes(r) === 1;
}

export function changes(r: { meta?: any }): number {
  return Number(r?.meta?.changes ?? 0);
}

/**
 * Record a webhook delivery. Returns false if this event was already processed (or is
 * being processed right now by another delivery). Call `forgetWebhook` if handling fails
 * so the provider's retry gets processed.
 */
export async function claimWebhook(db: D1Like, provider: string, eventId: string): Promise<boolean> {
  const r = await run(db, "INSERT INTO webhook_events (provider, event_id) VALUES (?, ?) ON CONFLICT DO NOTHING", provider, eventId);
  return changes(r) === 1;
}
export async function forgetWebhook(db: D1Like, provider: string, eventId: string) {
  await run(db, "DELETE FROM webhook_events WHERE provider = ? AND event_id = ?", provider, eventId);
}
