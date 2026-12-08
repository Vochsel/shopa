// Outbound fetches of URLs that came from the agent, a customer or a web page (issue #7).
// https only; no private, loopback, link-local or metadata addresses; every redirect hop is
// re-checked; the body is capped while it streams. Runs in Workers and Node. In Node, pass
// `resolve` (DNS lookup) so hostnames that point at private addresses are caught too.
// (A rebinding DNS server can still answer differently at connect time; this closes the
// easy paths, the Worker can't reach private networks at all.)

export interface SafeFetchOptions {
  fetch?: typeof fetch;
  resolve?: (host: string) => Promise<string[]>;
  maxBytes?: number;
  maxRedirects?: number;
  init?: RequestInit;
}

export class UnsafeUrlError extends Error {}

function v4(ip: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  return m ? m.slice(1).map(Number) : null;
}

export function isPrivateAddress(raw: string): boolean {
  const ip = raw.replace(/^\[|\]$/g, "").toLowerCase();
  const a = v4(ip);
  if (a) {
    const [x, y] = a;
    return (
      x === 0 || x === 10 || x === 127 || x >= 224 ||
      (x === 100 && y >= 64 && y <= 127) || // CGNAT
      (x === 169 && y === 254) || // link-local, cloud metadata
      (x === 172 && y >= 16 && y <= 31) ||
      (x === 192 && y === 168) ||
      (x === 192 && y === 0 && a[2] === 0) ||
      (x === 198 && (y === 18 || y === 19))
    );
  }
  if (!ip.includes(":")) return false;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip)?.[1];
  if (mapped) return isPrivateAddress(mapped);
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (hex) {
    const n = (parseInt(hex[1], 16) << 16) | parseInt(hex[2], 16);
    return isPrivateAddress([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join("."));
  }
  return ip === "::" || ip === "::1" || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip) || ip.startsWith("ff");
}

const BLOCKED_HOSTS = /(^|\.)(localhost|local|internal|intranet|home\.arpa|lan)$/i;

/** Throws UnsafeUrlError unless the URL is a public https address. */
export async function checkUrl(raw: string, resolve?: SafeFetchOptions["resolve"]): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new UnsafeUrlError(`not a valid URL: ${String(raw).slice(0, 200)}`);
  }
  if (u.protocol !== "https:") throw new UnsafeUrlError(`only https URLs can be fetched (${u.protocol})`);
  if (u.username || u.password) throw new UnsafeUrlError("URLs with credentials can't be fetched");
  const host = u.hostname.replace(/\.$/, "");
  if (BLOCKED_HOSTS.test(host) || isPrivateAddress(host)) throw new UnsafeUrlError(`${host} is a private address`);
  if (resolve && !v4(host) && !host.includes(":")) {
    const addrs = await resolve(host).catch(() => [] as string[]);
    if (addrs.some(isPrivateAddress)) throw new UnsafeUrlError(`${host} resolves to a private address`);
  }
  return u;
}

async function readCapped(res: Response, max: number): Promise<ArrayBuffer> {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > max) {
    await res.body?.cancel();
    throw new UnsafeUrlError(`response is ${declared} bytes, over the ${max} byte limit`);
  }
  if (!res.body) return new ArrayBuffer(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw new UnsafeUrlError(`response is over the ${max} byte limit`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out.buffer;
}

/** Fetch with the checks above. The returned Response has a buffered body and `url` set to the final URL. */
export async function safeFetch(raw: string, o: SafeFetchOptions = {}): Promise<Response & { finalUrl: string }> {
  const f = o.fetch ?? fetch;
  const max = o.maxBytes ?? 10_000_000;
  let url = (await checkUrl(raw, o.resolve)).toString();
  for (let hop = 0; ; hop++) {
    const res = await f(url, { ...o.init, redirect: "manual" });
    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && loc) {
      await res.body?.cancel();
      if (hop >= (o.maxRedirects ?? 5)) throw new UnsafeUrlError("too many redirects");
      url = (await checkUrl(new URL(loc, url).toString(), o.resolve)).toString();
      continue;
    }
    const body = await readCapped(res, max);
    const out = new Response(res.status === 204 || res.status === 304 ? null : body, { status: res.status, statusText: res.statusText, headers: res.headers }) as Response & { finalUrl: string };
    out.finalUrl = url;
    return out;
  }
}
