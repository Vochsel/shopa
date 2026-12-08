// HTTP client for the store's admin API. The harness only talks to the store through this,
// so the agent can run anywhere: a laptop, a VPS, a GitHub Action.
import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The owner-approved request currently being executed. Requests made inside
 * `withApproval(id, fn)` carry it in X-Shopa-Approval, which the store requires for
 * money endpoints (refunds, confirming print orders, shipping/tax settings).
 */
const approvalScope = new AsyncLocalStorage<string>();
export const withApproval = <T>(approvalId: string, fn: () => Promise<T>) => approvalScope.run(approvalId, fn);

export class StoreClient {
  baseUrl: string;
  private token: string;
  private fetchFn: typeof fetch;
  constructor(baseUrl: string, token: string, fetchFn: typeof fetch = fetch) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.token = token;
    this.fetchFn = fetchFn;
  }

  async req<T = any>(method: string, path: string, body?: unknown, raw?: { data: ArrayBuffer | Uint8Array; contentType: string }): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.token}` };
    const approval = approvalScope.getStore();
    if (approval) headers["X-Shopa-Approval"] = approval;
    let payload: BodyInit | undefined;
    if (raw) {
      headers["Content-Type"] = raw.contentType;
      payload = raw.data as any;
    } else if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await this.fetchFn(`${this.baseUrl.replace(/\/$/, "")}/api/admin${path}`, { method, headers, body: payload });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok || json?.error) throw new Error(`store ${method} ${path}: ${json?.error ?? res.status}`);
    return json as T;
  }
  get<T = any>(path: string) {
    return this.req<T>("GET", path);
  }
  post<T = any>(path: string, body?: unknown) {
    return this.req<T>("POST", path, body ?? {});
  }
  put<T = any>(path: string, body?: unknown) {
    return this.req<T>("PUT", path, body ?? {});
  }
  patch<T = any>(path: string, body?: unknown) {
    return this.req<T>("PATCH", path, body ?? {});
  }
  del<T = any>(path: string) {
    return this.req<T>("DELETE", path);
  }
  upload(key: string, data: ArrayBuffer | Uint8Array, contentType: string) {
    return this.req<{ key: string; url: string }>("PUT", `/media/${key.split("/").map(encodeURIComponent).join("/")}`, undefined, { data, contentType });
  }
  event(type: string, summary: string, data: unknown = {}) {
    return this.post("/events", { type, summary, data, actor: "agent" }).catch(() => undefined);
  }
}
