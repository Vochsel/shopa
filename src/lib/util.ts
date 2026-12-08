// Small shared helpers (runtime-agnostic).

export function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Zero-decimal currencies per Stripe. */
const ZERO_DECIMAL = new Set(["BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF"]);

export function minorUnits(currency: string): number {
  return ZERO_DECIMAL.has(currency.toUpperCase()) ? 0 : 2;
}

export function toMinor(amount: string | number, currency: string): number {
  return Math.round(Number(amount) * 10 ** minorUnits(currency));
}

export function fromMinor(minor: number, currency: string): string {
  return (minor / 10 ** minorUnits(currency)).toFixed(minorUnits(currency));
}

export function formatMoney(minor: number, currency: string, locale = "en-AU"): string {
  try {
    return new Intl.NumberFormat(locale, { style: "currency", currency, currencyDisplay: "narrowSymbol" }).format(minor / 10 ** minorUnits(currency));
  } catch {
    return `${fromMinor(minor, currency)} ${currency}`;
  }
}

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

export function id(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return `${prefix}_${[...bytes].map((b) => b.toString(36).padStart(2, "0")).join("").slice(0, 14)}`;
}

export function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

export function stripHtml(html: string): string {
  return html.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
}

// ---- HTML sanitising (allowlist). Output is rebuilt from parsed tokens: only known tags,
// known attributes with escaped values, and safe URL schemes ever come out. ----

const ALLOWED_TAGS = new Set(
  "a abbr article aside b blockquote br caption cite code dd del details div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img ins kbd li mark ol p pre q s section small span strong sub summary sup table tbody td tfoot th thead time tr u ul".split(" "),
);
const VOID_TAGS = new Set(["br", "hr", "img"]);
/** Dropped together with everything inside them. */
const DROP_WITH_CONTENT = new Set("script style iframe object embed applet noscript noembed noframes frameset frame template svg math textarea title xmp select".split(" "));
const GLOBAL_ATTRS = new Set(["title", "class", "lang", "dir"]);
const TAG_ATTRS: Record<string, string[]> = {
  a: ["href", "target", "rel"],
  img: ["src", "alt", "width", "height", "loading"],
  td: ["colspan", "rowspan", "align"],
  th: ["colspan", "rowspan", "align", "scope"],
  ol: ["start", "type"],
  time: ["datetime"],
  blockquote: ["cite"],
  q: ["cite"],
};
const URL_ATTRS = new Set(["href", "src", "cite"]);

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", colon: ":", tab: "\t", newline: "\n", sol: "/", lpar: "(", rpar: ")", period: ".", comma: "," };

/** Decode character references the way a browser would before it reads an attribute. */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);?/gi, (m, ref: string) => {
    if (ref[0] === "#") {
      const n = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
    }
    return NAMED[ref.toLowerCase()] ?? m;
  });
}

/**
 * A URL that is safe in href/src: relative, or http(s) (plus mailto/tel for links).
 * Returns null for anything else (javascript:, data:, vbscript:, obfuscated schemes...).
 */
export function safeUrl(raw: unknown, kind: "link" | "image" = "link"): string | null {
  const decoded = decodeEntities(String(raw ?? "")).replace(/[\u0000- \u007f-\u009f]/g, "");
  if (!decoded) return null;
  const head = decoded.split(/[/?#]/, 1)[0];
  if (head.includes("&")) return null; // an entity we couldn't decode, before the path: refuse
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(head)?.[1]?.toLowerCase();
  if (!scheme) return String(raw).trim().startsWith("\\") ? null : decodeEntities(String(raw)).trim();
  const ok = kind === "image" ? ["http", "https"] : ["http", "https", "mailto", "tel"];
  return ok.includes(scheme) ? decodeEntities(String(raw)).trim() : null;
}

const TEXT_ENTITY = /&(?:#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/iy;
function escText(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "&") {
      TEXT_ENTITY.lastIndex = i;
      const m = TEXT_ENTITY.exec(s);
      if (m) {
        out += m[0];
        i += m[0].length - 1;
      } else out += "&amp;";
    } else if (c === "<") out += "&lt;";
    else if (c === ">") out += "&gt;";
    else out += c;
  }
  return out;
}

const TAG = /<(\/?)([a-zA-Z][^\s/>]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/y;
const ATTR = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function cleanAttrs(tag: string, raw: string): string {
  const allowed = new Set([...GLOBAL_ATTRS, ...(TAG_ATTRS[tag] ?? [])]);
  const seen = new Set<string>();
  let out = "";
  for (const m of raw.matchAll(ATTR)) {
    const name = m[1].toLowerCase();
    if (!allowed.has(name) || seen.has(name)) continue;
    seen.add(name);
    let value = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
    if (URL_ATTRS.has(name)) {
      const u = safeUrl(value, tag === "img" ? "image" : "link");
      if (u == null) continue;
      value = u;
    }
    if (name === "target") value = value === "_blank" ? "_blank" : "_self";
    out += ` ${name}="${esc(value)}"`;
  }
  if (tag === "a" && seen.has("target")) out = out.replace(/ rel="[^"]*"/, "") + ' rel="noopener noreferrer"';
  return out;
}

/** Keep formatting, links and images from agent-written or imported HTML; drop everything else. */
export function sanitizeHtml(html: string): string {
  const s = String(html ?? "");
  const open: string[] = [];
  let out = "";
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf("<", i);
    if (lt < 0) {
      out += escText(s.slice(i));
      break;
    }
    out += escText(s.slice(i, lt));
    i = lt;
    if (s.startsWith("<!--", i)) {
      const end = s.indexOf("-->", i + 4);
      i = end < 0 ? s.length : end + 3;
      continue;
    }
    if (s[i + 1] === "!" || s[i + 1] === "?") {
      const end = s.indexOf(">", i);
      i = end < 0 ? s.length : end + 1;
      continue;
    }
    TAG.lastIndex = i;
    const m = TAG.exec(s);
    if (!m) {
      out += "&lt;";
      i++;
      continue;
    }
    i = TAG.lastIndex;
    const closing = m[1] === "/";
    const tag = m[2].toLowerCase();
    if (!closing && DROP_WITH_CONTENT.has(tag)) {
      const end = s.toLowerCase().indexOf(`</${tag}`, i);
      if (end < 0) i = s.length;
      else {
        const gt = s.indexOf(">", end);
        i = gt < 0 ? s.length : gt + 1;
      }
      continue;
    }
    if (!ALLOWED_TAGS.has(tag)) continue;
    if (closing) {
      const at = open.lastIndexOf(tag);
      if (at < 0) continue; // never let content close tags it didn't open
      while (open.length > at) out += `</${open.pop()}>`;
      continue;
    }
    out += `<${tag}${cleanAttrs(tag, m[3])}>`;
    if (!VOID_TAGS.has(tag)) open.push(tag);
  }
  while (open.length) out += `</${open.pop()}>`;
  return out;
}
