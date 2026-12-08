// Print files are the original artwork: never public. They live in R2 under `print-files/`,
// which /media refuses to serve, and are handed to Printful as signed, expiring URLs built
// from the store's *current* public URL at the moment an order is submitted. Variants store
// `/media/<key>` (or, from older imports, an absolute URL whose path is /media/<key>), so a
// domain move never leaves print files pointing at a dead host.
import type { Env } from "./env.ts";

export const PRIVATE_PREFIX = "print-files/";
const MONTH = 30 * 24 * 3600;

/** The R2 key behind a media URL, whatever host it was written with. */
export function mediaKeyOf(url: string): string | null {
  const path = /^https?:\/\//i.test(url) ? safePath(url) : url;
  return path?.startsWith("/media/") ? decodeURIComponent(path.slice(7)) : null;
}
function safePath(url: string): string | null {
  try {
    return new URL(url).pathname;
  } catch {
    return null;
  }
}

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(`shopa-pod-files:${secret}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
  return btoa(String.fromCharCode(...sig)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const secretOf = (env: Env) => env.MEDIA_SIGNING_KEY || env.ADMIN_TOKEN || "";

/**
 * A signed URL for one media key. The expiry is bucketed by month so every order in the
 * same month uses the same URL (Printful's file library dedupes by URL).
 */
export async function signedFileUrl(env: Env, base: string, key: string, nowSec = Math.floor(Date.now() / 1000)): Promise<string> {
  const secret = secretOf(env);
  if (!secret) throw new Error("set MEDIA_SIGNING_KEY (or ADMIN_TOKEN) to hand print files to Printful");
  const exp = (Math.floor(nowSec / MONTH) + 2) * MONTH; // 30-60 days from now
  const path = key.split("/").map(encodeURIComponent).join("/");
  return `${base}/pod-files/${path}?exp=${exp}&sig=${await hmac(secret, `${key}\n${exp}`)}`;
}

export async function verifyFileUrl(env: Env, key: string, exp: string | null, sig: string | null): Promise<boolean> {
  const secret = secretOf(env);
  if (!secret || !exp || !sig || !/^\d+$/.test(exp) || Number(exp) < Date.now() / 1000) return false;
  const want = await hmac(secret, `${key}\n${exp}`);
  if (want.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

/** Turn stored print-file references into URLs Printful can download right now. */
export async function resolvePodFiles(env: Env, base: string, files: { type?: string; url: string }[]) {
  return Promise.all(
    (files ?? []).map(async (f) => {
      const key = mediaKeyOf(f.url);
      return key ? { ...f, url: await signedFileUrl(env, base, key) } : f;
    }),
  );
}

/** GET /pod-files/<key>?exp&sig */
export async function servePodFile(env: Env, key: string, url: URL): Promise<Response> {
  if (!(await verifyFileUrl(env, key, url.searchParams.get("exp"), url.searchParams.get("sig")))) return new Response("not found", { status: 404 });
  const obj = await env.MEDIA.get(key);
  if (!obj) return new Response("not found", { status: 404 });
  return new Response(obj.body, {
    headers: {
      "content-type": obj.httpMetadata?.contentType ?? "application/octet-stream",
      "content-disposition": "attachment",
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
      "x-robots-tag": "noindex",
    },
  });
}
