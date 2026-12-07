// Autopilot: run routines on their schedule and carry out owner-approved actions.
// State lives in the store (settings.autopilot), so `shopa tick` can run from cron,
// a GitHub Action or a laptop and they all agree on what's due.
import { everyToMs, type Routine } from "./config.ts";
import { runAgent, type RunOptions } from "./agent.ts";
import { runApproved } from "./policy.ts";

export async function dueRoutines(o: RunOptions, now = Date.now()): Promise<Routine[]> {
  const last: Record<string, string> = (await o.store.get("/settings/autopilot").catch(() => null)) ?? {};
  return o.loaded.config.routines.filter((r) => !last[r.name] || now - Date.parse(last[r.name]) >= everyToMs(r.every) - 60_000);
}

export async function tick(o: RunOptions, only?: string): Promise<{ ran: string[] }> {
  const log = o.onOutput ?? (() => {});
  await runApproved(o.tools, o.store, (s) => log(`${s}\n`));
  const routines = only ? o.loaded.config.routines.filter((r) => r.name === only) : await dueRoutines(o);
  const ran: string[] = [];
  for (const r of routines) {
    log(`\n=== ${r.name} ===\n`);
    // Record the start first so a crash doesn't make it re-run in a tight loop.
    const last: Record<string, string> = (await o.store.get("/settings/autopilot").catch(() => null)) ?? {};
    await o.store.put("/settings/autopilot", { value: { ...last, [r.name]: new Date().toISOString() } });
    try {
      const res = await runAgent(r.prompt, { ...o, label: r.name });
      log(`\n--- ${r.name}: ${res.turns} turns, ${res.toolCalls.length} tool calls, $${res.usage.cost.toFixed(3)} (${res.model})\n`);
    } catch (e: any) {
      log(`\n✗ ${r.name} failed: ${e.message}\n`);
      await o.store.event("agent.error", `${r.name} failed: ${e.message}`);
    }
    ran.push(r.name);
  }
  return { ran };
}

export async function autopilot(o: RunOptions, pollMs = 60_000) {
  const log = o.onOutput ?? (() => {});
  log(`autopilot on: ${o.loaded.config.routines.map((r) => `${r.name} every ${r.every}`).join(", ")} (autonomy: ${o.loaded.config.autonomy})\n`);
  for (;;) {
    try {
      await tick(o);
    } catch (e: any) {
      log(`tick failed: ${e.message}\n`);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
