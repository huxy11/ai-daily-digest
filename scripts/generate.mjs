#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const DATA_DIR = path.join(ROOT, "docs", "data");
const ARCHIVE_DIR = path.join(ROOT, "archive");

const USER_AGENT = "ai-daily-digest/2.0 (+https://github.com/huxy11/ai-daily-digest)";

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
    .replace(/&#x27;/gi, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const AI_KEYWORD_RE =
  /\b(ai|llm|llms|gpt|claude|anthropic|openai|gemini|deepseek|qwen|llama|mistral|agent|agents|agentic|mcp|rag|vllm|ollama|transformer|diffusion|multimodal|reasoning|inference|fine-?tun|benchmark|arxiv|huggingface|hugging face|cursor|codex|copilot|openclaw|neural|pytorch|cuda|mlx|gpu|robotics|world model|evals?|memory|context)\b/i;

// 聚焦 Agent 记忆架构、上下文工程、长程状态管理的核心匹配规则
const MEMORY_CORE_RE =
  /\b(agent[- ]memory|episodic[- ]memory|semantic[- ]memory|procedural[- ]memory|working[- ]memory|long[- ]term[- ]memory|memory[- ]architecture|memory[- ]layer|memory[- ]system|memory[- ]management|memory[- ]consolidation|memory[- ]retrieval|hierarchical[- ]memory|persistent[- ]memory|parametric[- ]memory|non[- ]parametric[- ]memory|memgpt|letta|mem0|zep|graphiti|cognee|langmem|hipporag|memos|supermemory|graphrag|context[- ]engineering|context[- ]compression|context[- ]compaction|context[- ]management|context[- ]rot|kv[- ]cache|prompt[- ]compression|experience[- ]replay|self[- ]evolving[- ]agent|lifelong[- ]learning[- ]agent|stateful[- ]agent)\b/i;

const AGENT_RE =
  /\b(agent|agents|agentic|multi[- ]agent|subagent|computer[- ]use|tool[- ]use|mcp|autonomous|orchestrat|long[- ]horizon|trajectory|planning|reflection)\b/i;

const MEMORY_WORD_RE =
  /\b(memory|memories|memoriz|remember|forgetting|consolidation|episodic|context[- ]window|long[- ]context|stateful|knowledge[- ]graph|retrieval)\b/i;

function scoreMemoryRelevance(title = "", description = "") {
  const text = `${title} ${description}`;
  let score = 0;
  if (MEMORY_CORE_RE.test(title)) score += 6;
  if (MEMORY_CORE_RE.test(description)) score += 4;
  if (AGENT_RE.test(text) && MEMORY_WORD_RE.test(text)) score += 4;
  if (/\b(memory|memories)\b/i.test(title) && /\b(llm|model|agent|ai|neural|transformer)\b/i.test(text)) {
    score += 3;
  }
  if (/\b(context[- ](window|compression|compaction|management|engineering)|long[- ]horizon)\b/i.test(text)) {
    score += 2;
  }
  return score;
}

function detectMemoryTags(title = "", description = "") {
  const text = `${title} ${description}`;
  const tags = [];
  if (/\b(episodic|semantic|procedural|working|long[- ]term|hierarchical|consolidation|forgetting)\b/i.test(text)) {
    tags.push("Memory Architecture");
  }
  if (/\b(context[- ](engineering|compression|compaction|management|window|rot)|kv[- ]cache|prompt[- ]compression)\b/i.test(text)) {
    tags.push("Context Engineering");
  }
  if (/\b(graphrag|hipporag|graphiti|knowledge[- ]graph|hybrid[- ]retrieval|rag)\b/i.test(text)) {
    tags.push("Graph / Retrieval");
  }
  if (/\b(self[- ]evolving|lifelong|continual|experience|trajectory|reflection)\b/i.test(text)) {
    tags.push("Continual / Experience");
  }
  if (tags.length === 0 && scoreMemoryRelevance(title, description) >= 3) {
    tags.push("Agent Memory");
  }
  return tags.slice(0, 2);
}

function githubHeaders() {
  const headers = { Accept: "application/vnd.github+json" };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  return headers;
}

// 1A. GitHub Trending (Daily) — 抓取实时 GitHub Trending 页面并筛选 AI / Agent / Memory 项目
async function fetchGitHubTrending() {
  const res = await fetchWithTimeout("https://github.com/trending?since=daily", {}, 15000);
  const html = await res.text();
  const blocks = html.match(/<article class="Box-row"[\s\S]*?<\/article>/gi) || [];
  const items = [];

  for (const block of blocks) {
    const repoMatch = block.match(/<h2[^>]*>[\s\S]*?href="\/([^/"\s]+\/[^/"\s]+)"/i);
    if (!repoMatch) continue;
    const fullName = repoMatch[1].trim();

    const descMatch = block.match(/<p class="col-9[^"]*"[^>]*>([\s\S]*?)<\/p>/i);
    const description = decodeHtml(descMatch?.[1] || "") || "No description provided.";

    const langMatch = block.match(/itemprop="programmingLanguage"[^>]*>([\s\S]*?)<\/span>/i);
    const language = decodeHtml(langMatch?.[1] || "");

    const totalStarsMatch = block.match(/href="\/[^"]+\/stargazers"[^>]*>([\s\S]*?)<\/a>/i);
    const totalStars = Number((decodeHtml(totalStarsMatch?.[1] || "0")).replace(/,/g, "")) || 0;

    const todayMatch = block.match(/([\d,]+)\s+stars\s+today/i);
    const starsToday = Number((todayMatch?.[1] || "0").replace(/,/g, "")) || 0;

    const text = `${fullName} ${description}`;
    if (!AI_KEYWORD_RE.test(text) && !MEMORY_CORE_RE.test(text)) continue;

    items.push({
      title: fullName,
      url: `https://github.com/${fullName}`,
      description,
      source: "GitHub Trending",
      language,
      metric: totalStars || starsToday,
      starsToday,
      metricLabel: starsToday
        ? `★ ${totalStars.toLocaleString()} (+${starsToday.toLocaleString()} today)`
        : `★ ${totalStars.toLocaleString()}`,
      publishedAt: "",
      memoryScore: scoreMemoryRelevance(fullName, description),
      tags: detectMemoryTags(fullName, description),
    });
  }
  return items;
}

// 1B. GitHub Rising AI Repos (近 14 天高增速仓库)
async function fetchGitHubRisingRepos() {
  const since = getBeijingDate(-14);
  const query = encodeURIComponent(`llm OR agent OR mcp OR "agent memory" created:>${since}`);
  const url = `https://api.github.com/search/repositories?q=${query}&sort=stars&order=desc&per_page=15`;
  const res = await fetchWithTimeout(url, { headers: githubHeaders() });
  const data = await res.json();
  return (data.items || []).map((repo) => {
    const desc = repo.description || "No description provided.";
    return {
      title: repo.full_name,
      url: repo.html_url,
      description: desc,
      source: "GitHub Rising",
      language: repo.language || "",
      metric: repo.stargazers_count || 0,
      metricLabel: `★ ${(repo.stargazers_count || 0).toLocaleString()}`,
      publishedAt: repo.created_at,
      memoryScore: scoreMemoryRelevance(repo.full_name, desc),
      tags: detectMemoryTags(repo.full_name, desc),
    };
  });
}

async function fetchGitHubRepos() {
  const [trendingRes, risingRes] = await Promise.allSettled([
    fetchGitHubTrending(),
    fetchGitHubRisingRepos(),
  ]);

  const trending = trendingRes.status === "fulfilled" ? trendingRes.value : [];
  const rising = risingRes.status === "fulfilled" ? risingRes.value : [];

  if (trendingRes.status === "rejected") {
    console.warn(`[warn] GitHub Trending fetch failed: ${trendingRes.reason?.message}`);
  }
  if (risingRes.status === "rejected") {
    console.warn(`[warn] GitHub Rising fetch failed: ${risingRes.reason?.message}`);
  }

  const seen = new Set();
  const merged = [];
  for (const item of [...trending, ...rising]) {
    const key = item.title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }

  return merged.slice(0, 18).map((it, idx) => ({ id: `gh-${idx + 1}`, ...it }));
}

// 2A. arXiv 定向检索：Agent 记忆架构 / 上下文工程最新论文
async function fetchArxivAgentMemory() {
  const terms = [
    'ti:"agent memory"',
    'abs:"agent memory"',
    'abs:"episodic memory" AND abs:agent',
    'abs:"long-term memory" AND abs:agent',
    'abs:"memory architecture" AND (abs:agent OR abs:llm)',
    'abs:"memory consolidation" AND (abs:agent OR abs:llm)',
    'ti:"context engineering"',
    'ti:"context compression"',
    'abs:"hierarchical memory" AND (abs:agent OR abs:llm)',
    'abs:"working memory" AND abs:agent',
  ].join(" OR ");

  const searchQuery = `(cat:cs.AI OR cat:cs.CL OR cat:cs.MA OR cat:cs.LG) AND (${terms})`;
  const url = `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(
    searchQuery
  )}&sortBy=submittedDate&sortOrder=descending&max_results=20`;

  const res = await fetchWithTimeout(url, {}, 20000);
  const xml = await res.text();
  const entries = xml.match(/<entry>[\s\S]*?<\/entry>/gi) || [];
  const cutoff = Date.now() - 21 * 86400_000; // 近 21 天内提交的最新预印本
  const papers = [];

  for (const entry of entries) {
    const idRaw = decodeHtml(entry.match(/<id>([\s\S]*?)<\/id>/i)?.[1] || "");
    const arxivId = idRaw.replace(/^https?:\/\/arxiv\.org\/abs\//i, "").replace(/v\d+$/i, "");
    const title = decodeHtml(entry.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || "");
    const summary = decodeHtml(entry.match(/<summary>([\s\S]*?)<\/summary>/i)?.[1] || "");
    const published = decodeHtml(entry.match(/<published>([\s\S]*?)<\/published>/i)?.[1] || "");
    const ts = published ? Date.parse(published) : NaN;

    if (!title || (!Number.isNaN(ts) && ts < cutoff)) continue;
    if (!/\b(agent|agents|agentic|llm|llms|language model|transformer|context|prompt|rag|reasoning)\b/i.test(`${title} ${summary}`)) {
      continue;
    }

    const authors = [...entry.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>/gi)]
      .map((m) => decodeHtml(m[1]))
      .filter(Boolean);
    const authorLabel =
      authors.length > 3 ? `${authors.slice(0, 3).join(", ")} et al.` : authors.join(", ");

    const pubDate = !Number.isNaN(ts) ? published.slice(0, 10) : "arXiv";
    const relScore = Math.max(4, scoreMemoryRelevance(title, summary));

    papers.push({
      kind: "paper",
      title,
      url: arxivId ? `https://arxiv.org/abs/${arxivId}` : idRaw,
      pdfUrl: arxivId ? `https://arxiv.org/pdf/${arxivId}` : "",
      description:
        (authorLabel ? `[${authorLabel}] ` : "") +
        (summary.length > 260 ? `${summary.slice(0, 257)}...` : summary),
      source: "arXiv",
      metric: Number.isNaN(ts) ? 0 : ts,
      metricLabel: `arXiv · ${pubDate}`,
      publishedAt: published,
      memoryScore: relScore,
      tags: detectMemoryTags(title, summary),
    });
  }

  return papers.slice(0, 10);
}

// 2B. GitHub 定向检索：Agent Memory / Context Management 活跃开源库
async function fetchGitHubAgentMemoryRepos() {
  const pushedSince = getBeijingDate(-21);
  const createdRecent = getBeijingDate(-45);
  const headers = githubHeaders();

  const queries = [
    // 近期新创立的 Agent Memory / Context 库
    `"agent memory" created:>${createdRecent}`,
    `"context engineering" created:>${createdRecent}`,
    `memory agent llm created:>${createdRecent}`,
    // 近期持续活跃更新的高星 Agent 记忆架构项目
    `topic:agent-memory pushed:>${pushedSince}`,
    `"agent memory" pushed:>${pushedSince} stars:>50`,
  ];

  const results = await Promise.allSettled(
    queries.map(async (q) => {
      const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(
        q
      )}&sort=stars&order=desc&per_page=8`;
      const res = await fetchWithTimeout(url, { headers });
      const data = await res.json();
      return data.items || [];
    })
  );

  const rawRepos = [];
  for (const r of results) {
    if (r.status === "fulfilled") rawRepos.push(...r.value);
  }

  const seen = new Set();
  const items = [];
  for (const repo of rawRepos) {
    const key = (repo.full_name || "").toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);

    const desc = repo.description || "No description provided.";
    const topicText = Array.isArray(repo.topics) ? repo.topics.join(" ") : "";
    const rel = scoreMemoryRelevance(repo.full_name, `${desc} ${topicText}`);
    if (rel < 4) continue;

    const isNew = repo.created_at && repo.created_at.slice(0, 10) >= createdRecent;
    items.push({
      kind: "repo",
      title: repo.full_name,
      url: repo.html_url,
      description: desc,
      source: isNew ? "GitHub Memory (New)" : "GitHub Memory",
      language: repo.language || "",
      metric: repo.stargazers_count || 0,
      isNew: Boolean(isNew),
      metricLabel: `★ ${(repo.stargazers_count || 0).toLocaleString()}${isNew ? " · NEW" : ""}`,
      publishedAt: repo.pushed_at || repo.created_at || "",
      memoryScore: rel,
      tags: detectMemoryTags(repo.full_name, `${desc} ${topicText}`),
    });
  }

  // 优先展示新创高星记忆项目，再补齐成熟活跃标杆项目
  const newOnes = items.filter((i) => i.isNew).sort((a, b) => b.metric - a.metric).slice(0, 4);
  const established = items.filter((i) => !i.isNew).sort((a, b) => b.metric - a.metric).slice(0, 3);
  return [...newOnes, ...established];
}

// 2C. Hacker News 定向检索：Agent Memory / Context Engineering 深度讨论（低门槛捞取高相关帖）
async function fetchHackerNewsMemory() {
  const sinceUnix = Math.floor(Date.now() / 1000) - 14 * 86400;
  const queries = ["agent memory", "context engineering", "episodic memory", "context compression"];

  const results = await Promise.allSettled(
    queries.map(async (q) => {
      const url = `https://hn.algolia.com/api/v1/search_by_date?query=${encodeURIComponent(
        q
      )}&tags=story&numericFilters=created_at_i>${sinceUnix},points>4&hitsPerPage=8`;
      const res = await fetchWithTimeout(url);
      const data = await res.json();
      return data.hits || [];
    })
  );

  const seen = new Set();
  const hits = [];
  for (const r of results) {
    if (r.status !== "fulfilled") continue;
    for (const h of r.value) {
      if (!h.objectID || seen.has(h.objectID)) continue;
      seen.add(h.objectID);
      if (scoreMemoryRelevance(h.title || "", "") >= 3) {
        hits.push(h);
      }
    }
  }

  return hits
    .sort((a, b) => (b.points || 0) - (a.points || 0))
    .slice(0, 4)
    .map((hit) => ({
      kind: "discussion",
      title: hit.title,
      url: hit.url || `https://news.ycombinator.com/item?id=${hit.objectID}`,
      hnUrl: `https://news.ycombinator.com/item?id=${hit.objectID}`,
      description: `${hit.points || 0} points · ${hit.num_comments || 0} comments`,
      source: "HN Memory",
      metric: hit.points || 0,
      metricLabel: `▲ ${hit.points || 0}`,
      publishedAt: hit.created_at,
      memoryScore: Math.max(4, scoreMemoryRelevance(hit.title || "", "")),
      tags: detectMemoryTags(hit.title || "", ""),
    }));
}

// 3. Hacker News 全领域 AI 热议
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
    memoryScore: scoreMemoryRelevance(hit.title || "", ""),
    tags: detectMemoryTags(hit.title || "", ""),
  }));
}

// 4. Hugging Face Daily Papers
async function fetchHuggingFacePapers() {
  const res = await fetchWithTimeout("https://huggingface.co/api/daily_papers");
  const data = await res.json();
  const items = Array.isArray(data) ? data : [];
  return items
    .sort((a, b) => (b.paper?.upvotes || 0) - (a.paper?.upvotes || 0))
    .slice(0, 14)
    .map((entry, idx) => {
      const paper = entry.paper || entry;
      const paperId = paper.id || "";
      const title = paper.title || entry.title || "Untitled Paper";
      const summary = (paper.summary || entry.summary || "").replace(/\s+/g, " ").trim();
      return {
        id: `hf-${idx + 1}`,
        title,
        url: paperId ? `https://huggingface.co/papers/${paperId}` : "https://huggingface.co/papers",
        description: summary.length > 260 ? `${summary.slice(0, 257)}...` : summary,
        source: "HF Papers",
        metric: paper.upvotes || 0,
        metricLabel: `⬆ ${paper.upvotes || 0}`,
        publishedAt: entry.publishedAt || paper.publishedAt || "",
        memoryScore: scoreMemoryRelevance(title, summary),
        tags: detectMemoryTags(title, summary),
      };
    });
}

// 5. AI Lab & Agent Engineering Blog RSS / Atom Feeds
const RSS_FEEDS = [
  { name: "OpenAI", url: "https://openai.com/news/rss.xml", alwaysInclude: true, windowHours: 72 },
  { name: "DeepMind", url: "https://deepmind.google/blog/rss.xml", alwaysInclude: true, windowHours: 72 },
  { name: "Anthropic Eng", url: "https://raw.githubusercontent.com/Olshansk/rss-feeds/main/feeds/feed_anthropic_engineering.xml", alwaysInclude: true, windowHours: 336 },
  { name: "Anthropic Research", url: "https://raw.githubusercontent.com/Olshansk/rss-feeds/main/feeds/feed_anthropic_research.xml", alwaysInclude: true, windowHours: 168 },
  { name: "Hugging Face", url: "https://huggingface.co/blog/feed.xml", alwaysInclude: true, windowHours: 72 },
  { name: "Lilian Weng", url: "https://lilianweng.github.io/index.xml", alwaysInclude: true, windowHours: 336 },
  { name: "Eugene Yan", url: "https://eugeneyan.com/rss/", alwaysInclude: false, windowHours: 336 },
  { name: "Simon Willison", url: "https://simonwillison.net/atom/everything/", alwaysInclude: false, windowHours: 72 },
];

function parseFeedXml(xml, feed) {
  const items = [];
  const cutoff = Date.now() - (feed.windowHours || 72) * 3600_000;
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
      memoryScore: scoreMemoryRelevance(title, desc),
      tags: detectMemoryTags(title, desc),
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
    .slice(0, 14)
    .map((item, idx) => ({ id: `news-${idx + 1}`, ...item }));
}

// 构建「Agent & 记忆架构」专属板块：合并定向检索 + 全站高相关条目并去重
function buildAgentMemorySection({ arxivPapers, ghMemoryRepos, hnMemory, generalSections }) {
  const candidates = [
    ...arxivPapers,
    ...ghMemoryRepos,
    ...hnMemory,
  ];

  // 从通用板块（HF Papers / GitHub Trending / RSS / HN）中同步吸纳高记忆相关度条目
  for (const list of Object.values(generalSections)) {
    for (const item of list) {
      if ((item.memoryScore || 0) >= 4) {
        candidates.push({
          ...item,
          id: undefined,
        });
      }
    }
  }

  const seenUrl = new Set();
  const seenTitle = new Set();
  const deduped = [];

  for (const item of candidates) {
    const normUrl = (item.url || "")
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/\/+$/, "");
    // 归一化 arXiv ID（避免 HF Papers 与 arXiv 重复收录同一篇论文）
    const arxivMatch = normUrl.match(/(?:arxiv\.org\/abs\/|huggingface\.co\/papers\/)(\d{4}\.\d{4,5})/);
    const paperKey = arxivMatch ? `paper:${arxivMatch[1]}` : normUrl;
    const titleKey = (item.title || "").toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "");

    if ((paperKey && seenUrl.has(paperKey)) || (titleKey && seenTitle.has(titleKey))) {
      continue;
    }
    if (paperKey) seenUrl.add(paperKey);
    if (titleKey) seenTitle.add(titleKey);
    deduped.push(item);
  }

  return deduped.slice(0, 18).map((item, idx) => ({
    ...item,
    id: `mem-${idx + 1}`,
  }));
}

// 6. Optional OpenAI-Compatible LLM Summarizer（强化 Agent 记忆架构研究视角）
async function summarizeWithLlm(date, sections) {
  const apiKey = (process.env.LLM_API_KEY || "").trim();
  if (!apiKey) {
    console.log("[llm] LLM_API_KEY not set, skipping AI summarization (rule-based fallback).");
    return null;
  }

  const baseUrl = (process.env.LLM_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
  const model = (process.env.LLM_MODEL || "gpt-4o-mini").trim();

  const compactItems = [
    ...sections.agentMemory.slice(0, 12),
    ...sections.repos.slice(0, 7),
    ...sections.hackernews.slice(0, 7),
    ...sections.papers.slice(0, 6),
    ...sections.news.slice(0, 6),
  ].map((it) => ({
    id: it.id,
    section: it.id.startsWith("mem-") ? "agent_memory" : "general",
    source: it.source,
    title: it.title,
    metric: it.metricLabel,
    tags: it.tags || [],
    description: (it.description || "").slice(0, 170),
    url: it.url,
  }));

  if (compactItems.length === 0) return null;

  const systemPrompt = [
    "你是一名资深 AI 技术情报分析师，同时专注于 **Agent 记忆架构（Agent Memory Architecture）、上下文工程（Context Engineering）与长程智能体系统** 研究。",
    "请基于今日抓取的「Agent & 记忆架构专项」与「全领域 AI 动态」，生成高信息密度的中文研究型日报。",
    "必须只输出合法 JSON，不要包含 Markdown 代码块或其他多余文本，结构如下：",
    "{",
    '  "headline": "一句话概括今日 AI 与 Agent 领域最核心动态（不超过 34 字）",',
    '  "executive_summary": ["全领域/核心动态要点 1", "要点 2", "要点 3", "要点 4"],',
    '  "memory_insight": "针对今日『Agent 记忆架构 / 上下文管理 / 经验演化』方向的 2-3 句深度研究观察：指出核心机制演进（如情景/语义分层记忆、记忆巩固与遗忘、图结构/KV压缩、长程状态管理等）及值得重点跟进的工作。",',
    '  "memory_picks": [',
    '    { "id": "优先从 mem-* 中选条目id", "title": "中文精炼标题", "architecture_takeaway": "1-2 句拆解其记忆机制设计、上下文策略或研究借鉴价值" }',
    "  ],",
    '  "highlights": [',
    '    { "id": "全领域最具影响力的条目id", "title": "中文精炼标题", "why_it_matters": "1-2 句说明为什么值得关注" }',
    "  ],",
    '  "summaries": { "条目id": "一句话中文技术要点（25-55字，对 mem-* 条目着重点出其记忆/上下文机制）" }',
    "}",
    "要求：memory_picks 精选 3-4 条最具架构启发性的 Agent 记忆/上下文工作；highlights 精选 4-5 条全领域重磅动态；summaries 尽量覆盖所有输入条目；语言专业克制。",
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
    180000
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
    `> 生成时间：${digest.generatedAt} (UTC+8) · 共收录 ${digest.stats.total} 条动态（其中 Agent & 记忆架构专项 ${digest.stats.agentMemory || 0} 条）${digest.llm.enabled ? ` · 总结模型：${digest.llm.model}` : ""}`,
    "",
  ];

  if (digest.llm.headline) {
    lines.push(`**今日焦点**：${digest.llm.headline}`, "");
  }
  if (digest.llm.executive_summary?.length) {
    lines.push("## 今日全领域速览", "");
    for (const bullet of digest.llm.executive_summary) {
      lines.push(`- ${bullet}`);
    }
    lines.push("");
  }

  if (digest.llm.memory_insight || digest.llm.memory_picks?.length) {
    lines.push("## 🧠 Agent 记忆架构研究观察", "");
    if (digest.llm.memory_insight) {
      lines.push(`> ${digest.llm.memory_insight}`, "");
    }
    if (digest.llm.memory_picks?.length) {
      for (const p of digest.llm.memory_picks) {
        lines.push(`- **[${p.title}](${p.url})** (\`${p.metricLabel}\`) — ${p.architecture_takeaway}`);
      }
      lines.push("");
    }
  }

  const addSection = (heading, items) => {
    if (!items?.length) return;
    lines.push(`## ${heading}`, "");
    for (const it of items) {
      const tagStr = it.tags?.length ? ` [${it.tags.join(" / ")}]` : "";
      const zh = it.zhSummary ? ` — ${it.zhSummary}` : it.description ? ` — ${it.description}` : "";
      lines.push(`- [${it.title}](${it.url}) \`${it.metricLabel}\`${tagStr}${zh}`);
    }
    lines.push("");
  };

  addSection("🧠 Agent & 记忆架构专项 (arXiv / GitHub / HN)", digest.sections.agentMemory);
  addSection("热门开源 Repo (GitHub Trending & Rising)", digest.sections.repos);
  addSection("社区热议 (Hacker News)", digest.sections.hackernews);
  addSection("前沿论文 (Hugging Face Papers)", digest.sections.papers);
  addSection("官方博客与工程资讯", digest.sections.news);

  return lines.join("\n");
}

async function main() {
  const today = getBeijingDate(0);
  console.log(`[digest] Generating AI Daily Digest (Agent Memory Focus) for ${today}...`);

  const [
    arxivMemRes,
    ghMemRes,
    hnMemRes,
    reposRes,
    hnRes,
    papersRes,
    newsRes,
  ] = await Promise.allSettled([
    fetchArxivAgentMemory(),
    fetchGitHubAgentMemoryRepos(),
    fetchHackerNewsMemory(),
    fetchGitHubRepos(),
    fetchHackerNews(),
    fetchHuggingFacePapers(),
    fetchBlogFeeds(),
  ]);

  for (const [name, res] of [
    ["arXiv-AgentMemory", arxivMemRes],
    ["GitHub-AgentMemory", ghMemRes],
    ["HN-AgentMemory", hnMemRes],
    ["GitHub-Trending&Rising", reposRes],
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

  const generalSections = {
    repos: reposRes.status === "fulfilled" ? reposRes.value : [],
    hackernews: hnRes.status === "fulfilled" ? hnRes.value : [],
    papers: papersRes.status === "fulfilled" ? papersRes.value : [],
    news: newsRes.status === "fulfilled" ? newsRes.value : [],
  };

  // 在通用板块内部对记忆高相关条目适度提权排前，方便一眼看到
  for (const key of ["papers", "news"]) {
    generalSections[key].sort(
      (a, b) => (b.memoryScore >= 4 ? 1 : 0) - (a.memoryScore >= 4 ? 1 : 0) || (b.metric || 0) - (a.metric || 0)
    );
  }

  const agentMemory = buildAgentMemorySection({
    arxivPapers: arxivMemRes.status === "fulfilled" ? arxivMemRes.value : [],
    ghMemoryRepos: ghMemRes.status === "fulfilled" ? ghMemRes.value : [],
    hnMemory: hnMemRes.status === "fulfilled" ? hnMemRes.value : [],
    generalSections,
  });

  const sections = {
    agentMemory,
    ...generalSections,
  };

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

  const memoryPicks = (llmResult?.memory_picks || [])
    .map((p) => {
      const base = allById.get(p.id);
      if (!base) return null;
      return {
        id: p.id,
        title: p.title || base.title,
        originalTitle: base.title,
        url: base.url,
        source: base.source,
        metricLabel: base.metricLabel,
        tags: base.tags || [],
        architecture_takeaway: p.architecture_takeaway || base.zhSummary || base.description,
      };
    })
    .filter(Boolean);

  const total =
    sections.agentMemory.length +
    sections.repos.length +
    sections.hackernews.length +
    sections.papers.length +
    sections.news.length;

  const fallbackHeadline =
    sections.agentMemory[0]?.title ||
    sections.hackernews[0]?.title ||
    sections.repos[0]?.title ||
    "每日 AI 技术与 Agent 记忆架构动态";

  const digest = {
    date: today,
    generatedAt: getBeijingTimestamp(),
    stats: {
      total,
      agentMemory: sections.agentMemory.length,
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
      memory_insight: llmResult?.memory_insight || "",
      memory_picks: memoryPicks,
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
      agentMemory: parsed.stats?.agentMemory || 0,
      headline: parsed.llm?.headline || "",
      llmEnabled: Boolean(parsed.llm?.enabled),
    };
  });

  fs.writeFileSync(path.join(DATA_DIR, "index.json"), JSON.stringify(index, null, 2) + "\n");
  console.log(
    `[done] Saved docs/data/${today}.json (${total} items, ${sections.agentMemory.length} Agent & Memory) and updated index.json`
  );
}

main().catch((err) => {
  console.error("[fatal]", err);
  process.exit(1);
});
