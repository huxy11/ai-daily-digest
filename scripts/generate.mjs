#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const DATA_DIR = path.join(ROOT, "docs", "data");
const ARCHIVE_DIR = path.join(ROOT, "archive");

const USER_AGENT = "ai-daily-digest/1.0 (+https://github.com/huxy11/ai-daily-digest)";

function getBeijingDate(offsetDays = 0) {
  const now = new Date(Date.now() + offsetDays * 86400_000);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function getBeijingTimestamp() {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date());
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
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
      throw new Error(`HTTP ${res.status} for ${url}`);
    }
    return res;
  } finally {
    clearTimeout(timer);
  }
}

function decodeHtml(str = "") {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const AI_KEYWORD_RE =
  /\b(ai|llm|llms|gpt|claude|anthropic|openai|gemini|deepseek|qwen|llama|mistral|agent|agents|agentic|mcp|rag|vllm|ollama|transformer|diffusion|multimodal|reasoning|inference|fine-?tun|benchmark|arxiv|huggingface|hugging face|cursor|codex|copilot|openclaw|neural|pytorch|cuda|mlx|gpu|robotics|world model|evals?)\b/i;

// 1. GitHub Rising AI Repos (GitHub Search API)
async function fetchGitHubRepos() {
  const since = getBeijingDate(-14);
  const query = encodeURIComponent(`llm OR agent OR mcp OR ai created:>${since}`);
  const url = `https://api.github.com/search/repositories?q=${query}&sort=stars&order=desc&per_page=15`;
  const headers = { Accept: "application/vnd.github+json" };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  const res = await fetchWithTimeout(url, { headers });
  const data = await res.json();
  return (data.items || []).map((repo, idx) => ({
    id: `gh-${idx + 1}`,
    title: repo.full_name,
    url: repo.html_url,
    description: repo.description || "No description provided.",
    source: "GitHub",
    language: repo.language || "",
    metric: repo.stargazers_count || 0,
    metricLabel: `★ ${(repo.stargazers_count || 0).toLocaleString()}`,
    publishedAt: repo.created_at,
  }));
}

// 2. Hacker News AI Stories (Algolia API)
async function fetchHackerNews() {
  const sinceUnix = Math.floor(Date.now() / 1000) - 36 * 3600;
  const url = `https://hn.algolia.com/api/v1/search_by_date?tags=story&numericFilters=created_at_i>${sinceUnix},points>40&hitsPerPage=100`;
  const res = await fetchWithTimeout(url);
  const data = await res.json();
  const filtered = (data.hits || [])
    .filter((hit) => AI_KEYWORD_RE.test(hit.title || ""))
    .sort((a, b) => (b.points || 0) - (a.points || 0))
    .slice(0, 15);

  return filtered.map((hit, idx) => ({
    id: `hn-${idx + 1}`,
    title: hit.title,
    url: hit.url || `https://news.ycombinator.com/item?id=${hit.objectID}`,
    hnUrl: `https://news.ycombinator.com/item?id=${hit.objectID}`,
    description: `${hit.points || 0} points · ${hit.num_comments || 0} comments`,
    source: "Hacker News",
    metric: hit.points || 0,
    metricLabel: `▲ ${hit.points || 0}`,
    comments: hit.num_comments || 0,
    publishedAt: hit.created_at,
  }));
}

// 3. Hugging Face Daily Papers
async function fetchHuggingFacePapers() {
  const res = await fetchWithTimeout("https://huggingface.co/api/daily_papers");
  const data = await res.json();
  const items = Array.isArray(data) ? data : [];
  return items
    .sort((a, b) => (b.paper?.upvotes || 0) - (a.paper?.upvotes || 0))
    .slice(0, 12)
    .map((entry, idx) => {
      const paper = entry.paper || entry;
      const paperId = paper.id || "";
      const summary = (paper.summary || entry.summary || "").replace(/\s+/g, " ").trim();
      return {
        id: `hf-${idx + 1}`,
        title: paper.title || entry.title || "Untitled Paper",
        url: paperId ? `https://huggingface.co/papers/${paperId}` : "https://huggingface.co/papers",
        description: summary.length > 260 ? `${summary.slice(0, 257)}...` : summary,
        source: "HF Papers",
        metric: paper.upvotes || 0,
        metricLabel: `⬆ ${paper.upvotes || 0}`,
        publishedAt: entry.publishedAt || paper.publishedAt || "",
      };
    });
}

// 4. AI Lab & Tech Blog RSS / Atom Feeds
const RSS_FEEDS = [
  { name: "OpenAI", url: "https://openai.com/news/rss.xml", alwaysInclude: true },
  { name: "DeepMind", url: "https://deepmind.google/blog/rss.xml", alwaysInclude: true },
  { name: "Hugging Face", url: "https://huggingface.co/blog/feed.xml", alwaysInclude: true },
  { name: "Simon Willison", url: "https://simonwillison.net/atom/everything/", alwaysInclude: false },
];

function parseFeedXml(xml, feed) {
  const items = [];
  const cutoff = Date.now() - 72 * 3600_000;
  const isAtom = /<feed[\s>]/i.test(xml) && /<entry[\s>]/i.test(xml);
  const blocks = xml.match(isAtom ? /<entry[\s\S]*?<\/entry>/gi : /<item[\s\S]*?<\/item>/gi) || [];

  for (const block of blocks.slice(0, 20)) {
    const titleMatch = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = decodeHtml(titleMatch?.[1] || "");
    if (!title) continue;

    let link = "";
    if (isAtom) {
      const linkMatch =
        block.match(/<link[^>]+rel=["']alternate["'][^>]+href=["']([^"']+)["']/i) ||
        block.match(/<link[^>]+href=["']([^"']+)["']/i);
      link = linkMatch?.[1] || "";
    } else {
      const linkMatch = block.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
      link = decodeHtml(linkMatch?.[1] || "");
    }

    const descMatch =
      block.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i) ||
      block.match(/<description[^>]*>([\s\S]*?)<\/description>/i);
    const desc = decodeHtml(descMatch?.[1] || "");

    const dateMatch =
      block.match(/<published[^>]*>([\s\S]*?)<\/published>/i) ||
      block.match(/<updated[^>]*>([\s\S]*?)<\/updated>/i) ||
      block.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i);
    const dateStr = decodeHtml(dateMatch?.[1] || "");
    const ts = dateStr ? Date.parse(dateStr) : NaN;

    if (!Number.isNaN(ts) && ts < cutoff) continue;
    if (!feed.alwaysInclude && !AI_KEYWORD_RE.test(`${title} ${desc}`)) continue;

    items.push({
      title,
      url: link,
      description: desc.length > 240 ? `${desc.slice(0, 237)}...` : desc,
      source: feed.name,
      metric: Number.isNaN(ts) ? 0 : ts,
      metricLabel: feed.name,
      publishedAt: !Number.isNaN(ts) ? new Date(ts).toISOString() : "",
    });
  }
  return items;
}

async function fetchBlogFeeds() {
  const results = await Promise.allSettled(
    RSS_FEEDS.map(async (feed) => {
      const res = await fetchWithTimeout(feed.url, {}, 12000);
      const xml = await res.text();
      return parseFeedXml(xml, feed);
    })
  );

  const merged = [];
  for (const r of results) {
    if (r.status === "fulfilled") merged.push(...r.value);
  }
  return merged
    .sort((a, b) => (b.metric || 0) - (a.metric || 0))
    .slice(0, 12)
    .map((item, idx) => ({ id: `news-${idx + 1}`, ...item }));
}

// 5. Optional OpenAI-Compatible LLM Summarizer
async function summarizeWithLlm(date, sections) {
  const apiKey = (process.env.LLM_API_KEY || "").trim();
  if (!apiKey) {
    console.log("[llm] LLM_API_KEY not set, skipping AI summarization (rule-based fallback).");
    return null;
  }

  const baseUrl = (process.env.LLM_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
  const model = (process.env.LLM_MODEL || "gpt-4o-mini").trim();

  const compactItems = [
    ...sections.repos.slice(0, 10),
    ...sections.hackernews.slice(0, 10),
    ...sections.papers.slice(0, 8),
    ...sections.news.slice(0, 8),
  ].map((it) => ({
    id: it.id,
    source: it.source,
    title: it.title,
    metric: it.metricLabel,
    description: (it.description || "").slice(0, 180),
    url: it.url,
  }));

  if (compactItems.length === 0) return null;

  const systemPrompt = [
    "你是一名资深 AI 技术情报分析师。请基于今日抓取的 AI 资讯、热门开源仓库和前沿论文，生成简洁、高信息密度的中文日报。",
    "必须只输出合法 JSON，不要包含 Markdown 代码块或其他多余文本，结构如下：",
    "{",
    '  "headline": "一句话概括今日 AI 领域最核心动态（不超过 32 字）",',
    '  "executive_summary": ["要点 1", "要点 2", "要点 3", "要点 4"],',
    '  "highlights": [',
    '    { "id": "对应条目id", "title": "中文精炼标题", "why_it_matters": "1-2 句说明为什么值得关注" }',
    "  ],",
    '  "summaries": { "条目id": "一句话中文要点（25-50字）" }',
    "}",
    "要求：highlights 精选最具技术革新或行业影响的 5 条；summaries 覆盖尽量多的输入条目；语言专业克制，不夸张。",
  ].join("\n");

  const res = await fetchWithTimeout(
    `${baseUrl}/chat/completions`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.3,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: `日期：${date}\n\n原始条目：\n${JSON.stringify(compactItems)}` },
        ],
      }),
    },
    60000
  );

  const data = await res.json();
  const raw = data?.choices?.[0]?.message?.content || "";
  const cleaned = raw.replace(/^```json\s*/i, "").replace(/```\s*$/, "").trim();
  const parsed = JSON.parse(cleaned);
  return { model, ...parsed };
}

function buildMarkdown(digest) {
  const lines = [
    `# AI Daily Digest · ${digest.date}`,
    "",
    `> 生成时间：${digest.generatedAt} (UTC+8) · 共收录 ${digest.stats.total} 条动态${digest.llm.enabled ? ` · 总结模型：${digest.llm.model}` : ""}`,
    "",
  ];

  if (digest.llm.headline) {
    lines.push(`**今日焦点**：${digest.llm.headline}`, "");
  }
  if (digest.llm.executive_summary?.length) {
    lines.push("## 今日速览", "");
    for (const bullet of digest.llm.executive_summary) {
      lines.push(`- ${bullet}`);
    }
    lines.push("");
  }

  const addSection = (heading, items) => {
    if (!items.length) return;
    lines.push(`## ${heading}`, "");
    for (const it of items) {
      const zh = it.zhSummary ? ` — ${it.zhSummary}` : it.description ? ` — ${it.description}` : "";
      lines.push(`- [${it.title}](${it.url}) \`${it.metricLabel}\`${zh}`);
    }
    lines.push("");
  };

  addSection("热门开源 Repo (GitHub)", digest.sections.repos);
  addSection("社区热议 (Hacker News)", digest.sections.hackernews);
  addSection("前沿论文 (Hugging Face Papers)", digest.sections.papers);
  addSection("官方博客与资讯", digest.sections.news);

  return lines.join("\n");
}

async function main() {
  const today = getBeijingDate(0);
  console.log(`[digest] Generating AI Daily Digest for ${today}...`);

  const [reposRes, hnRes, papersRes, newsRes] = await Promise.allSettled([
    fetchGitHubRepos(),
    fetchHackerNews(),
    fetchHuggingFacePapers(),
    fetchBlogFeeds(),
  ]);

  const sections = {
    repos: reposRes.status === "fulfilled" ? reposRes.value : [],
    hackernews: hnRes.status === "fulfilled" ? hnRes.value : [],
    papers: papersRes.status === "fulfilled" ? papersRes.value : [],
    news: newsRes.status === "fulfilled" ? newsRes.value : [],
  };

  for (const [name, res] of [
    ["GitHub", reposRes],
    ["HackerNews", hnRes],
    ["HFPapers", papersRes],
    ["RSS", newsRes],
  ]) {
    if (res.status === "rejected") {
      console.warn(`[warn] ${name} fetch failed: ${res.reason?.message || res.reason}`);
    } else {
      console.log(`[ok] ${name}: ${res.value.length} items`);
    }
  }

  let llmResult = null;
  try {
    llmResult = await summarizeWithLlm(today, sections);
  } catch (err) {
    console.warn(`[warn] LLM summarization failed, falling back: ${err.message}`);
  }

  const summariesMap = llmResult?.summaries || {};
  const allById = new Map();
  for (const list of Object.values(sections)) {
    for (const item of list) {
      if (summariesMap[item.id]) {
        item.zhSummary = summariesMap[item.id];
      }
      allById.set(item.id, item);
    }
  }

  const highlights = (llmResult?.highlights || [])
    .map((h) => {
      const base = allById.get(h.id);
      if (!base) return null;
      return {
        id: h.id,
        title: h.title || base.title,
        originalTitle: base.title,
        url: base.url,
        source: base.source,
        metricLabel: base.metricLabel,
        why_it_matters: h.why_it_matters || base.zhSummary || base.description,
      };
    })
    .filter(Boolean);

  const total =
    sections.repos.length +
    sections.hackernews.length +
    sections.papers.length +
    sections.news.length;

  const fallbackHeadline =
    sections.hackernews[0]?.title ||
    sections.repos[0]?.title ||
    sections.papers[0]?.title ||
    "每日 AI 技术与开源动态";

  const digest = {
    date: today,
    generatedAt: getBeijingTimestamp(),
    stats: {
      total,
      repos: sections.repos.length,
      hackernews: sections.hackernews.length,
      papers: sections.papers.length,
      news: sections.news.length,
    },
    llm: {
      enabled: Boolean(llmResult),
      model: llmResult?.model || "",
      headline: llmResult?.headline || fallbackHeadline,
      executive_summary: llmResult?.executive_summary || [],
      highlights,
    },
    sections,
  };

  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(ARCHIVE_DIR, { recursive: true });

  fs.writeFileSync(path.join(DATA_DIR, `${today}.json`), JSON.stringify(digest, null, 2) + "\n");
  fs.writeFileSync(path.join(DATA_DIR, "latest.json"), JSON.stringify(digest, null, 2) + "\n");
  fs.writeFileSync(path.join(ARCHIVE_DIR, `${today}.md`), buildMarkdown(digest));

  // Rebuild index.json from all YYYY-MM-DD.json files
  const dateFiles = fs
    .readdirSync(DATA_DIR)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .sort()
    .reverse()
    .slice(0, 365);

  const index = dateFiles.map((file) => {
    const parsed = JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), "utf8"));
    return {
      date: parsed.date,
      total: parsed.stats?.total || 0,
      headline: parsed.llm?.headline || "",
      llmEnabled: Boolean(parsed.llm?.enabled),
    };
  });

  fs.writeFileSync(path.join(DATA_DIR, "index.json"), JSON.stringify(index, null, 2) + "\n");
  console.log(`[done] Saved docs/data/${today}.json (${total} items) and updated index.json`);
}

main().catch((err) => {
  console.error("[fatal]", err);
  process.exit(1);
});
