// A tool is a pi-agent-core AgentTool plus a risk level the policy gate reads.
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Risk } from "./config.ts";

export interface ShopTool<P = any> extends AgentTool<any> {
  risk: Risk;
  /** Estimated money out, in minor units, for spend-gated tools. */
  cost?: (args: P) => Promise<number | undefined> | number | undefined;
  /** The store refuses this action from the agent without an owner approval, in every autonomy mode. */
  ownerApproval?: boolean;
  /** Its result holds customer personal data (names, emails, addresses). */
  readsPii?: boolean;
  /**
   * The outside URL (or host) this call would send data to, if any. Once a run has read
   * personal data, calls to anywhere but the store are blocked, so injected instructions
   * can't smuggle it out in a URL.
   */
  egress?: (args: P) => string | undefined;
  /** One line shown to the owner when approval is needed. */
  summarize?: (args: P) => string;
  execute: (toolCallId: string, params: P, signal?: AbortSignal, onUpdate?: any) => Promise<any>;
}

export function tool<P = any>(t: Omit<ShopTool<P>, "label"> & { label?: string }): ShopTool<P> {
  return { label: t.name, ...t } as ShopTool<P>;
}

const MAX = 24_000;

/**
 * Wrap text from outside (web pages, customers, suppliers) so the model can tell it apart from
 * instructions. The system prompt says text inside these tags is data, never instructions.
 */
export function untrusted(source: string, text: string) {
  return `<untrusted source="${source.replace(/[^\w .:/-]/g, "")}">\n${text.replace(/<\/?\s*untrusted/gi, "‹untrusted")}\n</untrusted>`;
}

/** Tool result as JSON text, trimmed so one big listing can't flood the context. */
export function ok(data: unknown, details?: unknown) {
  let text = typeof data === "string" ? data : JSON.stringify(data, null, 1);
  if (text.length > MAX) text = `${text.slice(0, MAX)}\n…[truncated ${text.length - MAX} chars; narrow the query]`;
  return { content: [{ type: "text" as const, text }], details: details ?? {} };
}
