// Printful API client (v1 REST). fetch only, runs in Workers and Node.
// Docs: https://developers.printful.com/docs/

export interface PodRecipient {
  name: string;
  address1: string;
  address2?: string;
  city: string;
  state_code?: string;
  country_code: string;
  zip: string;
  email?: string;
  phone?: string;
}

export interface PodItem {
  variant_id: number | string; // Printful catalog variant id
  quantity: number;
  name?: string;
  retail_price?: string; // "55.00"
  files: { type?: string; url: string }[];
  options?: { id: string; value: unknown }[];
  external_id?: string;
}

export class PrintfulError extends Error {
  status: number;
  body: unknown;
  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export class Printful {
  private token: string;
  private storeId?: string;
  private base: string;
  constructor(token: string, storeId?: string, base = "https://api.printful.com") {
    this.token = token;
    this.storeId = storeId;
    this.base = base;
  }

  async request<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.token}` };
    if (this.storeId) headers["X-PF-Store-Id"] = this.storeId;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(`${this.base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok || (json.code && json.code >= 400)) {
      throw new PrintfulError(json?.error?.message ?? json?.result ?? `Printful ${res.status}`, res.status, json);
    }
    return json.result as T;
  }

  /** Create an order. confirm=false leaves it as a draft (no charge) until confirmOrder. */
  createOrder(order: { external_id?: string; shipping?: string; recipient: PodRecipient; items: PodItem[]; retail_costs?: Record<string, string> }, confirm = false) {
    return this.request("POST", `/orders?confirm=${confirm ? "true" : "false"}`, order);
  }
  confirmOrder(id: string | number) {
    return this.request("POST", `/orders/${id}/confirm`);
  }
  getOrder(id: string | number) {
    return this.request("GET", `/orders/${id}`);
  }
  cancelOrder(id: string | number) {
    return this.request("DELETE", `/orders/${id}`);
  }
  estimateCosts(order: { recipient: PodRecipient; items: PodItem[] }) {
    return this.request("POST", "/orders/estimate-costs", order);
  }
  shippingRates(recipient: Partial<PodRecipient>, items: { variant_id: number | string; quantity: number }[], currency?: string) {
    return this.request("POST", "/shipping/rates", { recipient, items, currency });
  }
  listStores() {
    return this.request("GET", "/stores");
  }
  /**
   * Sync products of the store. Platform-linked stores (Shopify, Etsy…, used for migration) are
   * served by the Ecommerce Platform Sync API (/sync/products); Manual Order / API stores by
   * /store/products. Try the platform endpoint first and fall back.
   */
  async listSyncProducts(offset = 0, limit = 100) {
    return this.syncRequest<any[]>(`products?offset=${offset}&limit=${limit}`);
  }
  async getSyncProduct(id: string | number) {
    return this.syncRequest<{ sync_product: any; sync_variants: any[] }>(`products/${id}`);
  }
  private async syncRequest<T>(path: string): Promise<T> {
    try {
      return await this.request<T>("GET", `/sync/${path}`);
    } catch (e) {
      if (e instanceof PrintfulError && e.status === 400) return this.request<T>("GET", `/store/${path}`);
      throw e;
    }
  }
  catalogProducts(categoryId?: number) {
    return this.request("GET", `/products${categoryId ? `?category_id=${categoryId}` : ""}`);
  }
  catalogProduct(id: number | string) {
    return this.request("GET", `/products/${id}`);
  }
  catalogVariant(id: number | string) {
    return this.request("GET", `/products/variant/${id}`);
  }
  printfiles(productId: number | string) {
    return this.request("GET", `/mockup-generator/printfiles/${productId}`);
  }
  createMockupTask(productId: number | string, body: { variant_ids: number[]; format?: "jpg" | "png"; files: { placement: string; image_url: string; position?: unknown }[] }) {
    return this.request<{ task_key: string }>("POST", `/mockup-generator/create-task/${productId}`, body);
  }
  mockupTask(taskKey: string) {
    return this.request<{ status: string; mockups?: { placement: string; variant_ids: number[]; mockup_url: string; extra?: { title: string; url: string }[] }[]; error?: string }>(
      "GET",
      `/mockup-generator/task?task_key=${encodeURIComponent(taskKey)}`,
    );
  }
  setWebhooks(url: string, types: string[]) {
    return this.request("POST", "/webhooks", { url, types });
  }
}
