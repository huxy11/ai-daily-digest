import { decodeHtml, fetchWithTimeout, sampleHeadMiddleTail, truncateText } from "./utils.mjs";

function githubHeaders() {
  const headers = { Accept: "application/vnd.github.raw+json" };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  return headers;
}

function extractHnId(item) {
  if (item.hnId) return String(item.hnId);
  const m = String(item.hnUrl || item.url || "").match(/news\.ycombinator\.com\/item\?id=(\d+)/i);
  return m ? m[1] : "";
}

/**
 * Fetch top Hacker News comments via Algolia HN Items API (free, no key).
 */
async function fetchHnComments(hnId, limit = 8) {
  if (!hnId) return [];
  const res = await fetchWithTimeout(`https://hn.algolia.com/api/v1/items/${hnId}`, {}, 10000);
  const data = await res.json();
  const children = Array.isArray(data?.children) ? data.children : [];

  const comments = [];
  for (const child of children) {
    if (!child || !child.text || child.deleted || child.dead) continue;
    const text = decodeHtml(child.text);
    if (text.length < 25) continue;
    comments.push({
      author: child.author || "anon",
      text: truncateText(text, 360),
    });
    if (comments.length >= limit) break;
  }
  return comments;
}

/**
 * Fetch GitHub repository README excerpt (head-middle-tail sampled).
 */
async function fetchGitHubReadme(url) {
  const m = String(url || "").match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s#?]+)(?:\/?$)/i);
  if (!m) return "";
  const [, owner, repo] = m;
  const res = await fetchWithTimeout(
    `https://api.github.com/repos/${owner}/${repo}/readme`,
    { headers: githubHeaders() },
    10000
  );
  const text = await res.text();
  // Strip noisy markdown badges/images
  const cleaned = text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/<img[^>]*>/gi, "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return sampleHeadMiddleTail(cleaned, 4200);
}

/**
 * Best-effort readable text extraction from blog/news HTML without external dependencies.
 */
export function extractReadableHtmlText(html = "") {
  if (!html) return "";
  let body = html;
  const articleMatch =
    body.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i) ||
    body.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  if (articleMatch) {
    body = articleMatch[1];
  }
  body = body
    .replace(/<(script|style|noscript|nav|footer|header|aside|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/(p|h1|h2|h3|h4|li|blockquote|div|pre)>/gi, "\n");
  const text = decodeHtml(body);
  return sampleHeadMiddleTail(text, 4500);
}

async function readTextBounded(res, maxBytes = 600_000) {
  const contentLen = Number.parseInt(res.headers.get("content-length") || "", 10);
  if (Number.isFinite(contentLen) && contentLen > 2_000_000) {
    // Still read only the leading chunk via stream if available
  }
  if (!res.body || typeof res.body.getReader !== "function") {
    const text = await res.text();
    return text.slice(0, maxBytes);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let total = 0;
  let out = "";
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
  } finally {
    reader.cancel().catch(() => {});
  }
  return out;
}

async function fetchArticleExcerpt(url) {
  if (!url || !/^https?:\/\//i.test(url)) return "";
  if (/\.pdf($|\?)/i.test(url)) return "";
  const res = await fetchWithTimeout(
    url,
    {
      headers: {
        Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1",
      },
    },
    10000
  );
  const contentType = res.headers.get("content-type") || "";
  if (!/text\/html|text\/plain|application\/xhtml/i.test(contentType)) return "";
  const raw = await readTextBounded(res, 600_000);
  return extractReadableHtmlText(raw);
}

/**
 * Fetch free supplemental context (comments, README, full abstract, or article body)
 * ONLY for the selected Top K items before Stage 3 deep enrichment.
 */
export async function fetchEnrichmentContext(item) {
  const result = {
    bodyExcerpt: "",
    comments: [],
  };

  const tasks = [];

  // 1. Papers: prefer full abstract already fetched from arXiv / HF API
  if (item.fullAbstract) {
    result.bodyExcerpt = sampleHeadMiddleTail(item.fullAbstract, 4000);
  } else if (item.fullExcerpt && item.fullExcerpt.length > 300) {
    result.bodyExcerpt = sampleHeadMiddleTail(item.fullExcerpt, 4000);
  }

  // 2. HN Comments (if item has HN id or hnUrl)
  const hnId = extractHnId(item);
  if (hnId) {
    tasks.push(
      fetchHnComments(hnId, 8)
        .then((comments) => {
          result.comments = comments;
        })
        .catch(() => {})
    );
  }

  // 3. GitHub Repo README or Web Article text (if we don't already have rich text)
  if (!result.bodyExcerpt) {
    if (/^https?:\/\/github\.com\/[^/\s]+\/[^/\s#?]+\/?$/i.test(item.url || "")) {
      tasks.push(
        fetchGitHubReadme(item.url)
          .then((readme) => {
            if (readme) result.bodyExcerpt = readme;
          })
          .catch(() => {})
      );
    } else if (
      item.url &&
      !/news\.ycombinator\.com|reddit\.com|x\.com|twitter\.com/i.test(item.url)
    ) {
      tasks.push(
        fetchArticleExcerpt(item.url)
          .then((excerpt) => {
            if (excerpt && excerpt.length > 180) result.bodyExcerpt = excerpt;
          })
          .catch(() => {})
      );
    }
  }

  await Promise.allSettled(tasks);
  return result;
}
