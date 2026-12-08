// Meta (Facebook/Instagram) Marketing API, the minimum needed to run sales campaigns.
// Everything is created PAUSED; turning spend on is a separate, approval-gated call.

export class MetaAds {
  private token: string;
  private adAccountId: string; // without "act_"
  private version: string;
  constructor(token: string, adAccountId: string, version = "v24.0") {
    this.token = token;
    this.adAccountId = adAccountId;
    this.version = version;
  }

  private async call<T = any>(method: "GET" | "POST", path: string, params: Record<string, unknown> = {}): Promise<T> {
    const url = new URL(`https://graph.facebook.com/${this.version}/${path}`);
    const body = new URLSearchParams();
    const target = method === "GET" ? url.searchParams : body;
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined) continue;
      target.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
    }
    target.set("access_token", this.token);
    const res = await fetch(url, { method, body: method === "POST" ? body : undefined });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok || json.error) throw new Error(`Meta ${res.status}: ${json?.error?.message ?? JSON.stringify(json)}`);
    return json;
  }

  /** Upload an image by URL-fetched bytes; returns the image hash for creatives. */
  async uploadImage(bytesBase64: string): Promise<string> {
    const r = await this.call("POST", `act_${this.adAccountId}/adimages`, { bytes: bytesBase64 });
    const first: any = Object.values(r.images ?? {})[0];
    return first.hash;
  }

  /**
   * One-shot sales campaign: campaign -> ad set -> creative -> ad, all PAUSED.
   * dailyBudget is in the ad account's minor units.
   */
  async createPausedCampaign(o: {
    name: string;
    dailyBudget: number;
    pageId: string;
    instagramActorId?: string;
    link: string;
    message: string;
    headline: string;
    imageHash: string;
    countries: string[];
    ageMin?: number;
    ageMax?: number;
    pixelId?: string;
  }) {
    const campaign = await this.call("POST", `act_${this.adAccountId}/campaigns`, {
      name: o.name,
      objective: o.pixelId ? "OUTCOME_SALES" : "OUTCOME_TRAFFIC",
      status: "PAUSED",
      special_ad_categories: [],
    });
    const adset = await this.call("POST", `act_${this.adAccountId}/adsets`, {
      name: `${o.name} / ad set`,
      campaign_id: campaign.id,
      daily_budget: o.dailyBudget,
      billing_event: "IMPRESSIONS",
      optimization_goal: o.pixelId ? "OFFSITE_CONVERSIONS" : "LINK_CLICKS",
      bid_strategy: "LOWEST_COST_WITHOUT_CAP",
      promoted_object: o.pixelId ? { pixel_id: o.pixelId, custom_event_type: "PURCHASE" } : undefined,
      targeting: { geo_locations: { countries: o.countries }, age_min: o.ageMin ?? 18, age_max: o.ageMax ?? 65 },
      status: "PAUSED",
    });
    const creative = await this.call("POST", `act_${this.adAccountId}/adcreatives`, {
      name: `${o.name} / creative`,
      object_story_spec: {
        page_id: o.pageId,
        instagram_actor_id: o.instagramActorId,
        link_data: { link: o.link, message: o.message, name: o.headline, image_hash: o.imageHash, call_to_action: { type: "SHOP_NOW" } },
      },
    });
    const ad = await this.call("POST", `act_${this.adAccountId}/ads`, {
      name: `${o.name} / ad`,
      adset_id: adset.id,
      creative: { creative_id: creative.id },
      status: "PAUSED",
    });
    return { campaignId: campaign.id, adsetId: adset.id, creativeId: creative.id, adId: ad.id };
  }

  /**
   * What an object will really spend per day once active, in minor units: its own daily budget
   * (campaign budget optimisation or ad set), else the sum of its ad sets', else its ad set's.
   * Lifetime budgets count in full. Used for approval estimates, never the agent's own number.
   */
  async dailyBudgetOf(objectId: string): Promise<number> {
    const own: any = await this.call("GET", objectId, { fields: "daily_budget,lifetime_budget" }).catch(() => null);
    const n = (x: any) => Number(x ?? 0) || 0;
    if (own && (n(own.daily_budget) || n(own.lifetime_budget))) return n(own.daily_budget) || n(own.lifetime_budget);
    const sets: any = await this.call("GET", `${objectId}/adsets`, { fields: "daily_budget,lifetime_budget", limit: 100 }).catch(() => null);
    if (sets?.data?.length) return sets.data.reduce((t: number, a: any) => t + (n(a.daily_budget) || n(a.lifetime_budget)), 0);
    const ad: any = await this.call("GET", objectId, { fields: "adset_id" });
    if (!ad?.adset_id) throw new Error(`can't find a budget for ${objectId}`);
    return this.dailyBudgetOf(ad.adset_id);
  }

  setStatus(objectId: string, status: "ACTIVE" | "PAUSED") {
    return this.call("POST", objectId, { status });
  }

  insights(level: "account" | "campaign" = "campaign", datePreset = "last_7d") {
    return this.call("GET", `act_${this.adAccountId}/insights`, {
      level,
      date_preset: datePreset,
      fields: "campaign_id,campaign_name,spend,impressions,clicks,ctr,cpc,actions,action_values,purchase_roas",
    });
  }

  listCampaigns() {
    return this.call("GET", `act_${this.adAccountId}/campaigns`, { fields: "id,name,status,daily_budget,effective_status", limit: 100 });
  }
}
