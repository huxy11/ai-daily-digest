import fs from "node:fs";
import path from "node:path";
import { canonicalResourceKey, normalizeTitleKey } from "./utils.mjs";

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "has", "have",
  "in", "is", "it", "its", "of", "on", "or", "that", "the", "this", "to", "was",
  "we", "with", "via", "using", "based", "toward", "towards", "new", "open",
]);

const WORD_RE = /([\u3400-\u9fff]+)|[a-z0-9]+(?:[._-][a-z0-9]+)*/gi;

/**
 * Tokenize text into English/ASCII tokens + overlapping CJK bigrams (zero external segmenter).
 * Mirrors Horizon's src/processing/history.py approach.
 */
export function tokenizeForBm25(text = "") {
  const normalized = String(text || "").normalize("NFC").toLowerCase();
  const terms = [];
  for (const match of normalized.matchAll(WORD_RE)) {
    const token = match[0];
    if (match[1]) {
      // CJK run: overlapping bigrams (or single char if length === 1)
      if (token.length === 1) {
        terms.push(token);
      } else {
        for (let i = 0; i < token.length - 1; i++) {
          terms.push(token.slice(i, i + 2));
        }
      }
    } else if (token.length > 1 && !STOP_WORDS.has(token)) {
      terms.push(token);
    }
  }
  return terms;
}

function daysBetween(dateA, dateB) {
  const ta = Date.parse(`${dateA}T00:00:00Z`);
  const tb = Date.parse(`${dateB}T00:00:00Z`);
  if (Number.isNaN(ta) || Number.isNaN(tb)) return Infinity;
  return Math.round(Math.abs(ta - tb) / 86400_000);
}

/**
 * Load past daily digest JSON files from docs/data/ for cross-day deduplication and BM25 history search.
 */
export function loadRecentHistory(dataDir, { today, lookbackDays = 30, dedupDays = 14 } = {}) {
  const empty = {
    entries: [],
    seenKeys: new Map(),
    seenTitles: new Map(),
    recentInsights: [],
    loadedDates: [],
  };
  if (!dataDir || !fs.existsSync(dataDir)) return empty;

  const files = fs
    .readdirSync(dataDir)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .sort()
    .reverse();

  const entries = [];
  const seenKeys = new Map();
  const seenTitles = new Map();
  const recentInsights = [];
  const loadedDates = [];

  for (const file of files) {
    const date = file.slice(0, 10);
    if (today && date >= today) continue;
    if (today && daysBetween(today, date) > lookbackDays) continue;

    let digest;
    try {
      digest = JSON.parse(fs.readFileSync(path.join(dataDir, file), "utf8"));
    } catch {
      continue;
    }

    loadedDates.push(date);
    if (recentInsights.length < 7 && (digest.llm?.memory_insight || digest.llm?.headline)) {
      recentInsights.push({
        date,
        headline: digest.llm?.headline || "",
        memory_insight: digest.llm?.memory_insight || "",
      });
    }

    const withinDedupWindow = !today || daysBetween(today, date) <= dedupDays;
    const sectionObj = digest.sections || {};

    for (const [sectionName, list] of Object.entries(sectionObj)) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        const key = canonicalResourceKey(item.url);
        const titleKey = normalizeTitleKey(item.title);

        if (withinDedupWindow) {
          const recordSeen = (rawUrl, rawTitle, metric, source) => {
            const k = canonicalResourceKey(rawUrl);
            const tk = normalizeTitleKey(rawTitle);
            if (k && !seenKeys.has(k)) {
              seenKeys.set(k, { date, title: rawTitle, metric, source });
            }
            if (tk && !seenTitles.has(tk)) {
              seenTitles.set(tk, { date, title: rawTitle, metric, source });
            }
          };

          recordSeen(item.url, item.title, Number(item.metric || 0), item.source || "");
          if (Array.isArray(item.relatedItems)) {
            for (const rel of item.relatedItems) {
              recordSeen(rel.url, rel.title, 0, rel.source || item.source || "");
            }
          }
        }

        const summary = item.zhSummary || item.description || "";
        const tags = Array.isArray(item.tags) ? item.tags.join(" ") : "";
        const termsList = tokenizeForBm25(`${item.title || ""} ${item.title || ""} ${summary} ${tags}`);
        const termFreq = new Map();
        for (const t of termsList) {
          termFreq.set(t, (termFreq.get(t) || 0) + 1);
        }

        entries.push({
          date,
          section: sectionName,
          title: item.title || "",
          url: item.url || "",
          source: item.source || "",
          summary,
          tags: item.tags || [],
          canonicalKey: key,
          termFreq,
          docLength: termsList.length,
        });
      }
    }
  }

  return { entries, seenKeys, seenTitles, recentInsights, loadedDates };
}

/**
 * Filter out items already covered in the last N days, while preserving:
 * - New release URLs (distinct canonical keys)
 * - Major breakouts (e.g., GitHub Trending +500 stars/day or HN >= 300 pts if >= 3 days since last seen)
 * - A safety floor (if filtering would wipe a non-empty section, keep top 3 marked `recurring: true`)
 */
export function filterCrossDayDuplicates(items, history, { today, minKeepIfNonEmpty = 3 } = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    return { kept: [], skipped: [] };
  }
  if (!history || (history.seenKeys.size === 0 && history.seenTitles.size === 0)) {
    return { kept: items, skipped: [] };
  }

  const kept = [];
  const skipped = [];

  for (const item of items) {
    const key = canonicalResourceKey(item.url);
    const titleKey = normalizeTitleKey(item.title);
    const prev = (key && history.seenKeys.get(key)) || (titleKey && history.seenTitles.get(titleKey));

    if (!prev) {
      kept.push(item);
      continue;
    }

    const gapDays = today ? daysBetween(today, prev.date) : 999;
    const isTrendingBreakout = (item.starsToday || 0) >= 500 && gapDays >= 3;
    const prevWasHn = Boolean(prev.source?.includes("Hacker News") || prev.source === "HN Memory");
    const isHnMajorSurge =
      (item.source?.includes("Hacker News") || item.source === "HN Memory") &&
      (item.metric || 0) >= 300 &&
      gapDays >= 3 &&
      (!prevWasHn || (item.metric || 0) >= (prev.metric || 0) * 1.5);

    if (isTrendingBreakout || isHnMajorSurge) {
      kept.push({ ...item, recurring: true, lastSeenDate: prev.date });
    } else {
      skipped.push({ ...item, recurring: true, lastSeenDate: prev.date });
    }
  }

  if (kept.length === 0 && skipped.length > 0 && minKeepIfNonEmpty > 0) {
    const fallback = skipped.slice(0, minKeepIfNonEmpty);
    return { kept: fallback, skipped: skipped.slice(minKeepIfNonEmpty) };
  }

  return { kept, skipped };
}

/**
 * Local read-only BM25 search over past digests (k1=1.5, b=0.75).
 * Deduplicates returned history hits by canonicalKey so the same story from two days isn't repeated.
 */
export function searchHistoryBm25(entries, query, { topK = 3, excludeKeys = new Set() } = {}) {
  const queryTerms = Array.from(new Set(tokenizeForBm25(query)));
  if (!entries?.length || queryTerms.length === 0) return [];

  const totalDocs = entries.length;
  let totalLen = 0;
  for (const e of entries) totalLen += e.docLength || 0;
  const avgLen = totalLen / totalDocs || 1;

  const idf = new Map();
  for (const term of queryTerms) {
    let df = 0;
    for (const e of entries) {
      if (e.termFreq.has(term)) df++;
    }
    idf.set(term, Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5)));
  }

  const scored = [];
  for (const entry of entries) {
    if (entry.canonicalKey && excludeKeys.has(entry.canonicalKey)) continue;
    let score = 0;
    const norm = 1.5 * (0.25 + 0.75 * ((entry.docLength || 0) / avgLen));
    for (const term of queryTerms) {
      const tf = entry.termFreq.get(term) || 0;
      if (tf === 0) continue;
      score += idf.get(term) * ((tf * 2.5) / (tf + norm));
    }
    if (score > 0.5) {
      scored.push({ score, entry });
    }
  }

  scored.sort((a, b) => b.score - a.score || b.entry.date.localeCompare(a.entry.date));

  const seenOut = new Set();
  const results = [];
  for (const { score, entry } of scored) {
    const dedupKey = entry.canonicalKey || normalizeTitleKey(entry.title);
    if (dedupKey && seenOut.has(dedupKey)) continue;
    if (dedupKey) seenOut.add(dedupKey);
    results.push({
      date: entry.date,
      title: entry.title,
      url: entry.url,
      source: entry.source,
      summary: entry.summary,
      tags: entry.tags,
      score: Number(score.toFixed(2)),
    });
    if (results.length >= topK) break;
  }

  return results;
}
