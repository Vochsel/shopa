// Product shots and artwork: generate or edit images, then store them on the shop.
import { arr, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { ok, tool } from "../harness/tool.ts";
import { splitSpec } from "../harness/models.ts";
import { safeFetch } from "../lib/safe-fetch.ts";
import type { ToolContext } from "./context.ts";

interface Img {
  data: string; // base64
  mimeType: string;
}

const ASPECTS = ["1:1", "4:5", "3:4", "2:3", "9:16", "16:9", "3:2", "4:3"] as const;

/** Store media is fetched directly; anything else goes through safeFetch. */
export async function loadImage(ctx: ToolContext, url: string): Promise<Img> {
  const full = url.startsWith("/") ? `${ctx.store.baseUrl}${url}` : url;
  const ours = isStoreUrl(ctx, full);
  const res = ours ? await ctx.fetch(full) : await safeFetch(full, { fetch: ctx.fetch, resolve: ctx.resolve, maxBytes: 20_000_000 });
  if (!res.ok) throw new Error(`could not load ${url}: ${res.status}`);
  return { data: Buffer.from(await res.arrayBuffer()).toString("base64"), mimeType: res.headers.get("content-type")?.split(";")[0] ?? "image/png" };
}

export function isStoreUrl(ctx: ToolContext, url: string) {
  try {
    return new URL(url, ctx.store.baseUrl).host === new URL(ctx.store.baseUrl).host;
  } catch {
    return false;
  }
}

const firstOutside = (ctx: ToolContext, urls: (string | undefined)[]) => urls.find((u) => u && !u.startsWith("/") && !isStoreUrl(ctx, u));

function pickImageModel(ctx: ToolContext): string {
  const c = ctx.loaded.config.imageModel;
  if (c) return c;
  if (ctx.env.GEMINI_API_KEY) return "google/gemini-3-pro-image-preview";
  if (ctx.env.OPENAI_API_KEY) return "openai/gpt-image-1";
  if (ctx.env.OPENROUTER_API_KEY) return "openrouter/google/gemini-3-pro-image";
  throw new Error("No image model: set imageModel in shopa.json and GEMINI_API_KEY, OPENAI_API_KEY or OPENROUTER_API_KEY in .env");
}

async function generate(ctx: ToolContext, prompt: string, refs: Img[], aspect: string): Promise<Img> {
  const [provider, model] = splitSpec(pickImageModel(ctx));
  if (provider === "google") {
    const res = await ctx.fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": ctx.env.GEMINI_API_KEY ?? "" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }, ...refs.map((r) => ({ inlineData: { mimeType: r.mimeType, data: r.data } }))] }],
        generationConfig: { responseModalities: ["IMAGE"], imageConfig: { aspectRatio: aspect } },
      }),
    });
    const json: any = await res.json();
    if (!res.ok) throw new Error(`Gemini ${res.status}: ${json?.error?.message}`);
    const part = json.candidates?.[0]?.content?.parts?.find((p: any) => p.inlineData);
    if (!part) throw new Error(`Gemini returned no image: ${JSON.stringify(json).slice(0, 300)}`);
    return { data: part.inlineData.data, mimeType: part.inlineData.mimeType };
  }
  if (provider === "openai") {
    const size = aspect === "1:1" ? "1024x1024" : ["16:9", "3:2", "4:3"].includes(aspect) ? "1536x1024" : "1024x1536";
    let res: Response;
    if (refs.length) {
      const form = new FormData();
      form.set("model", model);
      form.set("prompt", prompt);
      form.set("size", size);
      refs.forEach((r, i) => form.append("image[]", new Blob([Buffer.from(r.data, "base64")], { type: r.mimeType }), `ref${i}.${r.mimeType.split("/")[1]}`));
      res = await ctx.fetch("https://api.openai.com/v1/images/edits", { method: "POST", headers: { Authorization: `Bearer ${ctx.env.OPENAI_API_KEY}` }, body: form });
    } else {
      res = await ctx.fetch("https://api.openai.com/v1/images/generations", {
        method: "POST",
        headers: { Authorization: `Bearer ${ctx.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model, prompt, size, n: 1 }),
      });
    }
    const json: any = await res.json();
    if (!res.ok) throw new Error(`OpenAI images ${res.status}: ${json?.error?.message}`);
    return { data: json.data[0].b64_json, mimeType: "image/png" };
  }
  // Anything else goes through pi-ai's image catalog (OpenRouter, Radius, ...).
  const m = ctx.models.getModelOfType("image", provider, model);
  if (!m) throw new Error(`unknown image model ${provider}/${model}`);
  const r: any = await ctx.models.generateImages(m, { input: [{ type: "text", text: prompt }, ...refs.map((x) => ({ type: "image" as const, ...x }))] }, { aspectRatio: aspect } as any);
  const img = r.output?.find((b: any) => b.type === "image");
  if (!img) throw new Error(`image model returned nothing: ${r.errorMessage ?? r.stopReason}`);
  return { data: img.data, mimeType: img.mimeType };
}

export function creativeTools(ctx: ToolContext) {
  return [
    tool({
      name: "generate_image",
      risk: "write",
      description:
        "Make a product shot, lifestyle photo, ad creative or artwork with an image model. Pass reference_images (store /media/ paths or URLs: mockups, flat-lays, the design) so the product stays accurate; describe scene, model, lighting, framing. Saves to the store and can attach to a product. You get the image back to check it: regenerate if the product is wrong (misspelt text, changed design).",
      parameters: obj({
        prompt: str(),
        reference_images: opt(arr(str())),
        aspect_ratio: opt(oneOf(ASPECTS)),
        attach_to_product: opt(str({ description: "Shop product id/handle" })),
        kind: opt(oneOf(["lifestyle", "product", "design", "content", "ad"])),
        alt: opt(str()),
      }),
      egress: (p: any) => firstOutside(ctx, p.reference_images ?? []),
      execute: async (_id, p) => {
        const refs = await Promise.all((p.reference_images ?? []).slice(0, 4).map((u: string) => loadImage(ctx, u)));
        const img = await generate(ctx, p.prompt, refs, p.aspect_ratio ?? "4:5");
        const ext = img.mimeType.split("/")[1] ?? "png";
        const key = `generated/${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID().slice(0, 8)}.${ext}`;
        const up = await ctx.store.upload(key, Buffer.from(img.data, "base64"), img.mimeType);
        let image_id: string | undefined;
        if (p.attach_to_product) {
          const product: any = await ctx.store.get(`/products/${encodeURIComponent(p.attach_to_product)}`);
          image_id = (await ctx.store.post("/images", { product_id: product.id, r2_key: up.key, alt: p.alt ?? product.title, position: 20, kind: p.kind ?? "lifestyle" })).id;
        }
        const content: any[] = [{ type: "text", text: JSON.stringify({ url: up.url, image_id }) }];
        if (img.data.length < 4_500_000) content.push({ type: "image", data: img.data, mimeType: img.mimeType });
        return { content, details: { url: up.url } };
      },
    }),
    tool({
      name: "view_image",
      risk: "read",
      description: "Look at an image (store /media/ path or URL) to check quality, read a design, or compare shots.",
      parameters: obj({ url: str() }),
      egress: (p: any) => firstOutside(ctx, [p.url]),
      execute: async (_id, p) => {
        const img = await loadImage(ctx, p.url);
        if (img.data.length > 4_500_000) return ok("Image too large to view (over ~3MB).");
        return { content: [{ type: "image", data: img.data, mimeType: img.mimeType }], details: {} };
      },
    }),
  ];
}
