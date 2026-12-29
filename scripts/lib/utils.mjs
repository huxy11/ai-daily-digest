export const USER_AGENT = "ai-daily-digest/3.0 (+https://github.com/huxy11/ai-daily-digest)";

export function getBeijingDate(offsetDays = 0, nowMs = Date.now()) {
  const now = new Date(nowMs + offsetDays * 86400_000);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export function getBeijingTimestamp(nowMs = Date.now()) {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(nowMs));
}

export async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        "User-Agent": USER_AGENT,
        ...(options.headers || {}),
      },
    });
    if (!res.ok) {
      let hostLabel = "remote";
      try {
        hostLabel = new URL(url).host;
      } catch {
        // ignore
      }
      throw new Error(`HTTP ${res.status} (${hostLabel})`);
    }
    return res;
  } finally {
    clearTimeout(timer);
  }
}

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "...",
  rsquo: "'",
  lsquo: "'",
  rdquo: '"',
  ldquo: '"',
};

function decodeEntities(str = "") {
  return str
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        return "";
      }
      return String.fromCodePoint(code);
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        return "";
      }
      return String.fromCodePoint(code);
    })
    .replace(/&([a-z]+);/gi, (full, name) => NAMED_ENTITIES[name.toLowerCase()] ?? full);
}

const HTML_TAG_RE = /<\/?(?:[a-z][a-z0-9:-]*|!--[\s\S]*?--|[!?][^>]*)[^>]*>/gi;

/**
 * Safely decode XML/Atom/HTML snippets into clean plain text.
 * Decodes entities BEFORE stripping tags so escaped HTML (e.g. &lt;blockquote&gt;&lt;p&gt;)
 * in Atom feeds is cleanly removed, while preserving math/comparison expressions like "< 10ms" or "<6 ms".
 */
export function decodeHtml(str = "") {
  if (!str) return "";
  let s = String(str).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  // First entity decode exposes escaped HTML tags inside Atom/RSS summaries
  s = decodeEntities(s);
  // Drop script/style/noscript contents completely
  s = s.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
  // Strip real HTML/XML tags (preserves "< 10ms" / "<6 ms" expressions)
  s = s.replace(HTML_TAG_RE, " ");
  // Second decode for double-encoded entities (e.g. &amp;rsquo;)
  s = decodeEntities(s);
  // Final strip in case double-encoding revealed another tag
  s = s.replace(HTML_TAG_RE, " ");
  return s.replace(/\s+/g, " ").trim();
}

/**
 * Validate and normalize an external URL, allowing only http: and https: schemes.
 * Resolves relative URLs when baseUrl is provided; returns "" for unsafe schemes (javascript:, data:, etc.).
 */
export function sanitizeHttpUrl(rawUrl = "", baseUrl = "") {
  const decoded = decodeEntities(String(rawUrl || "").trim());
  if (!decoded) return "";
  try {
    const parsed = baseUrl ? new URL(decoded, baseUrl) : new URL(decoded);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "";
    }
    return parsed.href;
  } catch {
    return "";
  }
}

/**
 * Strip secret paths/queries/tokens from error messages before logging or persisting to public JSON.
 */
export function sanitizeErrorMessage(err) {
  const raw = err?.message || String(err || "unknown error");
  return raw
    .replace(/https?:\/\/[^\s"'<>]+/gi, (m) => {
      try {
        const u = new URL(m);
        return `${u.protocol}//${u.host}/...`;
      } catch {
        return "[redacted-url]";
      }
    })
    .replace(/\b(Bearer\s+|vck_|sk-)[A-Za-z0-9._-]+/gi, "[redacted]")
    .slice(0, 180);
}

const TRACKING_PARAMS = new Set([
  "_ga",
  "dclid",
  "fbclid",
  "gclid",
  "igshid",
  "li_fat_id",
  "mc_cid",
  "mc_eid",
  "msclkid",
  "ttclid",
  "twclid",
  "vero_id",
  "ref",
  "ref_src",
  "s",
  "source",
]);

/**
 * Canonical URL/resource key for cross-source & cross-day deduplication.
 * - Unifies arXiv abs/pdf and Hugging Face daily papers by arXiv ID.
 * - Unifies GitHub repository root URLs by owner/repo (preserving release tag URLs separately).
 * - Strips fragments, default ports, trailing slashes, and tracking query parameters.
 */
export function canonicalResourceKey(rawUrl = "") {
  const input = String(rawUrl || "").trim();
  if (!input) return "";

  const arxivMatch = input.match(
    /(?:arxiv\.org\/(?:abs|pdf|html)\/|huggingface\.co\/papers\/)(\d{4}\.\d{4,5})(?:v\d+)?/i
  );
  if (arxivMatch) {
    return `paper:${arxivMatch[1]}`;
  }

  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    return input
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/#.*$/, "")
      .replace(/\/+$/, "");
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const pathname = parsed.pathname.replace(/\/+$/, "") || "/";

  // Normalize GitHub repository root URL (owner/repo), keep sub-paths like /releases/tag/v1 distinct
  if (host === "github.com") {
    const segs = pathname.split("/").filter(Boolean);
    if (segs.length === 2) {
      return `github:${segs[0].toLowerCase()}/${segs[1].toLowerCase()}`;
    }
  }

  const keptParams = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    const lk = k.toLowerCase();
    if (lk.startsWith("utm_") || TRACKING_PARAMS.has(lk)) continue;
    keptParams.push([k, v]);
  }
  keptParams.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  const query = keptParams.length
    ? `?${keptParams.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`
    : "";

  const port =
    (parsed.protocol === "http:" && parsed.port === "80") ||
    (parsed.protocol === "https:" && parsed.port === "443") ||
    !parsed.port
      ? ""
      : `:${parsed.port}`;

  return `${host}${port}${pathname.toLowerCase()}${query}`;
}

export function normalizeTitleKey(title = "") {
  return String(title || "")
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
}

/**
 * Head-middle-tail text sampling (inspired by Horizon's content sampler).
 */
export function sampleHeadMiddleTail(text = "", maxChars = 4500) {
  const clean = String(text || "").trim();
  if (clean.length <= maxChars) return clean;
  const sep = "\n\n[...]\n\n";
  const budget = Math.max(200, maxChars - sep.length * 2);
  const headLen = Math.floor(budget * 0.5);
  const midLen = Math.floor(budget * 0.25);
  const tailLen = budget - headLen - midLen;

  const head = clean.slice(0, headLen).trim();
  const midStart = Math.max(headLen, Math.floor((clean.length - midLen) / 2));
  const middle = clean.slice(midStart, midStart + midLen).trim();
  const tail = clean.slice(clean.length - tailLen).trim();
  return `${head}${sep}${middle}${sep}${tail}`;
}

const XML_ILLEGAL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

export function stripXmlIllegalChars(str = "") {
  return String(str || "").replace(XML_ILLEGAL_CHARS_RE, "");
}

export function escapeXml(str = "") {
  return stripXmlIllegalChars(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function truncateText(str = "", maxLen = 240) {
  const s = String(str || "").trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(0, maxLen - 3))}...`;
}
