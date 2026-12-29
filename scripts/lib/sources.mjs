import {
  canonicalResourceKey,
  decodeHtml,
  fetchWithTimeout,
  getBeijingDate,
  normalizeTitleKey,
  sanitizeHttpUrl,
  truncateText,
} from "./utils.mjs";

export const AI_KEYWORD_RE =
  /\b(ai|llm|llms|gpt|claude|anthropic|openai|gemini|deepseek|qwen|llama|mistral|agent|agents|agentic|mcp|rag|vllm|sglang|ollama|transformer|diffusion|multimodal|reasoning|inference|fine-?tun|benchmark|arxiv|huggingface|hugging face|cursor|codex|copilot|openclaw|neural|pytorch|cuda|mlx|gpu|robotics|world model|evals?|memory|context)\b/i;

export const MEMORY_CORE_RE =
  /\b(agent[- ]memory|episodic[- ]memory|semantic[- ]memory|procedural[- ]memory|working[- ]memory|long[- ]term[- ]memory|memory[- ]architecture|memory[- ]layer|memory[- ]system|memory[- ]management|memory[- ]consolidation|memory[- ]retrieval|hierarchical[- ]memory|persistent[- ]memory|parametric[- ]memory|non[- ]parametric[- ]memory|memgpt|letta|mem0|zep|graphiti|cognee|langmem|hipporag|memos|supermemory|graphrag|context[- ]engineering|context[- ]compression|context[- ]compaction|context[- ]management|context[- ]rot|kv[- ]cache|prompt[- ]compression|experience[- ]replay|self[- ]evolving[- ]agent|lifelong[- ]learning[- ]agent|stateful[- ]agent)\b/i;

const AGENT_RE =
  /\b(agent|agents|agentic|multi[- ]agent|subagent|computer[- ]use|tool[- ]use|mcp|autonomous|orchestrat|long[- ]horizon|trajectory|planning|reflection)\b/i;

const MEMORY_WORD_RE =
  /\b(memory|memories|memoriz|remember|forgetting|consolidation|episodic|context[- ]window|long[- ]context|stateful|knowledge[- ]graph|retrieval)\b/i;

export function scoreMemoryRelevance(title = "", description = "") {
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

export function detectMemoryTags(title = "", description = "") {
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

// 1A. GitHub Trending (Daily)
export async function fetchGitHubTrending() {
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
      kind: "repo",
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

// 1B. GitHub Rising AI Repos (created in last 14 days)
export async function fetchGitHubRisingRepos() {
  const since = getBeijingDate(-14);
  const query = encodeURIComponent(`llm OR agent OR mcp OR "agent memory" created:>${since}`);
  const url = `https://api.github.com/search/repositories?q=${query}&sort=stars&order=desc&per_page=15`;
  const res = await fetchWithTimeout(url, { headers: githubHeaders() });
  const data = await res.json();
  return (data.items || []).map((repo) => {
    const desc = repo.description || "No description provided.";
    return {
      kind: "repo",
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

export async function fetchGitHubRepos() {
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
    const key = canonicalResourceKey(item.url) || item.title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }

  return merged.slice(0, 18);
}

// 2A. arXiv Agent Memory & Context Engineering Preprints
export async function fetchArxivAgentMemory() {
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
  const cutoff = Date.now() - 21 * 86400_000;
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
      arxivId,
      title,
      url: arxivId ? `https://arxiv.org/abs/${arxivId}` : sanitizeHttpUrl(idRaw),
      pdfUrl: arxivId ? `https://arxiv.org/pdf/${arxivId}` : "",
      description: (authorLabel ? `[${authorLabel}] ` : "") + truncateText(summary, 260),
      fullAbstract: summary,
      source: "arXiv",
      metric: Number.isNaN(ts) ? 0 : ts,
      metricLabel: `arXiv · ${pubDate}`,
      publishedAt: published,
      memoryScore: relScore,
      tags: detectMemoryTags(title, summary),
    });
  }

  return papers.slice(0, 12);
}

// 2B. GitHub Agent Memory / Context Engineering Repos
export async function fetchGitHubAgentMemoryRepos() {
  const pushedSince = getBeijingDate(-21);
  const createdRecent = getBeijingDate(-45);
  const headers = githubHeaders();

  const queries = [
    `"agent memory" created:>${createdRecent}`,
    `"context engineering" created:>${createdRecent}`,
    `memory agent llm created:>${createdRecent}`,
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

  const newOnes = items.filter((i) => i.isNew).sort((a, b) => b.metric - a.metric).slice(0, 5);
  const established = items.filter((i) => !i.isNew).sort((a, b) => b.metric - a.metric).slice(0, 4);
  return [...newOnes, ...established];
}

// 2C. Hacker News Agent Memory / Context Engineering Discussions
export async function fetchHackerNewsMemory() {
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
      hnId: String(hit.objectID),
      title: hit.title,
      url: sanitizeHttpUrl(hit.url) || `https://news.ycombinator.com/item?id=${hit.objectID}`,
      hnUrl: `https://news.ycombinator.com/item?id=${hit.objectID}`,
      description: `${hit.points || 0} points · ${hit.num_comments || 0} comments`,
      source: "HN Memory",
      metric: hit.points || 0,
      metricLabel: `▲ ${hit.points || 0}`,
      comments: hit.num_comments || 0,
      publishedAt: hit.created_at,
      memoryScore: Math.max(4, scoreMemoryRelevance(hit.title || "", "")),
      tags: detectMemoryTags(hit.title || "", ""),
    }));
}

// 3. Hacker News General AI Discussions
export async function fetchHackerNews() {
  const sinceUnix = Math.floor(Date.now() / 1000) - 36 * 3600;
  const url = `https://hn.algolia.com/api/v1/search_by_date?tags=story&numericFilters=created_at_i>${sinceUnix},points>40&hitsPerPage=100`;
  const res = await fetchWithTimeout(url);
  const data = await res.json();
  const filtered = (data.hits || [])
    .filter((hit) => AI_KEYWORD_RE.test(hit.title || ""))
    .sort((a, b) => (b.points || 0) - (a.points || 0))
    .slice(0, 15);

  return filtered.map((hit) => ({
    kind: "discussion",
    hnId: String(hit.objectID),
    title: hit.title,
    url: sanitizeHttpUrl(hit.url) || `https://news.ycombinator.com/item?id=${hit.objectID}`,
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

// 3B. Reddit AI Communities (r/LocalLLaMA & r/MachineLearning, best-effort)
export async function fetchRedditAI() {
  const subreddits = [
    { name: "LocalLLaMA", minScore: 80 },
    { name: "MachineLearning", minScore: 60 },
  ];

  const results = await Promise.allSettled(
    subreddits.map(async ({ name, minScore }) => {
      const url = `https://www.reddit.com/r/${name}/top.json?t=day&limit=10`;
      const res = await fetchWithTimeout(
        url,
        { headers: { Accept: "application/json" } },
        10000
      );
      const data = await res.json();
      const children = data?.data?.children || [];
      return children
        .map((c) => c.data)
        .filter((post) => post && !post.stickied && (post.score || 0) >= minScore)
        .map((post) => {
          const title = decodeHtml(post.title || "");
          const selfText = decodeHtml(post.selftext || "");
          const permalink = `https://www.reddit.com${post.permalink}`;
          const safeExternal = !post.is_self ? sanitizeHttpUrl(post.url) : "";
          const targetUrl = safeExternal || permalink;
          return {
            kind: "discussion",
            title,
            url: targetUrl,
            discussionUrl: permalink,
            description:
              selfText
                ? truncateText(selfText, 220)
                : `${post.score || 0} upvotes · ${post.num_comments || 0} comments`,
            source: `Reddit r/${name}`,
            metric: post.score || 0,
            metricLabel: `⬆ ${post.score || 0} · r/${name}`,
            comments: post.num_comments || 0,
            publishedAt: post.created_utc ? new Date(post.created_utc * 1000).toISOString() : "",
            memoryScore: scoreMemoryRelevance(title, selfText),
            tags: detectMemoryTags(title, selfText),
          };
        });
    })
  );

  const merged = [];
  for (const r of results) {
    if (r.status === "fulfilled") merged.push(...r.value);
  }
  return merged.sort((a, b) => (b.metric || 0) - (a.metric || 0)).slice(0, 6);
}

// 4. Hugging Face Daily Papers
export async function fetchHuggingFacePapers() {
  const res = await fetchWithTimeout("https://huggingface.co/api/daily_papers");
  const data = await res.json();
  const items = Array.isArray(data) ? data : [];
  return items
    .sort((a, b) => (b.paper?.upvotes || 0) - (a.paper?.upvotes || 0))
    .slice(0, 14)
    .map((entry) => {
      const paper = entry.paper || entry;
      const paperId = paper.id || "";
      const title = paper.title || entry.title || "Untitled Paper";
      const summary = (paper.summary || entry.summary || "").replace(/\s+/g, " ").trim();
      return {
        kind: "paper",
        arxivId: paperId,
        title,
        url: paperId ? `https://huggingface.co/papers/${paperId}` : "https://huggingface.co/papers",
        pdfUrl: paperId ? `https://arxiv.org/pdf/${paperId}` : "",
        description: truncateText(summary, 260),
        fullAbstract: summary,
        source: "HF Papers",
        metric: paper.upvotes || 0,
        metricLabel: `⬆ ${paper.upvotes || 0}`,
        publishedAt: entry.publishedAt || paper.publishedAt || "",
        memoryScore: scoreMemoryRelevance(title, summary),
        tags: detectMemoryTags(title, summary),
      };
    });
}

// 5. AI Lab, Engineering Blogs & Core Repo Releases (RSS / Atom)
export const RSS_FEEDS = [
  // Official Labs & Engineering Blogs
  { name: "OpenAI", url: "https://openai.com/news/rss.xml", alwaysInclude: true, windowHours: 72 },
  { name: "DeepMind", url: "https://deepmind.google/blog/rss.xml", alwaysInclude: true, windowHours: 72 },
  { name: "Anthropic Eng", url: "https://raw.githubusercontent.com/Olshansk/rss-feeds/main/feeds/feed_anthropic_engineering.xml", alwaysInclude: true, windowHours: 336 },
  { name: "Anthropic Research", url: "https://raw.githubusercontent.com/Olshansk/rss-feeds/main/feeds/feed_anthropic_research.xml", alwaysInclude: true, windowHours: 168 },
  { name: "Hugging Face", url: "https://huggingface.co/blog/feed.xml", alwaysInclude: true, windowHours: 72 },
  { name: "vLLM Blog", url: "https://blog.vllm.ai/feed.xml", alwaysInclude: true, windowHours: 168 },
  { name: "Lilian Weng", url: "https://lilianweng.github.io/index.xml", alwaysInclude: true, windowHours: 336 },
  { name: "Eugene Yan", url: "https://eugeneyan.com/rss/", alwaysInclude: false, windowHours: 336 },
  { name: "Simon Willison", url: "https://simonwillison.net/atom/everything/", alwaysInclude: false, windowHours: 72 },
  // Core Agent Memory & Infra Releases (GitHub Releases Atom — inspired by Horizon's repo_releases)
  { name: "Release · Letta", url: "https://github.com/letta-ai/letta/releases.atom", alwaysInclude: true, windowHours: 168, isRelease: true, memoryBoost: 5, repoLabel: "letta-ai/letta" },
  { name: "Release · Mem0", url: "https://github.com/mem0ai/mem0/releases.atom", alwaysInclude: true, windowHours: 168, isRelease: true, memoryBoost: 5, repoLabel: "mem0ai/mem0" },
  { name: "Release · Graphiti", url: "https://github.com/getzep/graphiti/releases.atom", alwaysInclude: true, windowHours: 168, isRelease: true, memoryBoost: 5, repoLabel: "getzep/graphiti" },
  { name: "Release · LangMem", url: "https://github.com/langchain-ai/langmem/releases.atom", alwaysInclude: true, windowHours: 336, isRelease: true, memoryBoost: 5, repoLabel: "langchain-ai/langmem" },
  { name: "Release · vLLM", url: "https://github.com/vllm-project/vllm/releases.atom", alwaysInclude: true, windowHours: 96, isRelease: true, repoLabel: "vllm-project/vllm" },
  { name: "Release · SGLang", url: "https://github.com/sgl-project/sglang/releases.atom", alwaysInclude: true, windowHours: 96, isRelease: true, repoLabel: "sgl-project/sglang" },
];

function extractAtomLink(block, baseUrl = "") {
  const linkTags = block.match(/<link\b[^>]*>/gi) || [];
  let fallback = "";
  for (const tag of linkTags) {
    const hrefMatch = tag.match(/\bhref=["']([^"']+)["']/i);
    if (!hrefMatch) continue;
    const relMatch = tag.match(/\brel=["']([^"']+)["']/i);
    const rel = (relMatch?.[1] || "alternate").toLowerCase();
    const safe = sanitizeHttpUrl(hrefMatch[1], baseUrl);
    if (!safe) continue;
    if (rel === "alternate") return safe;
    if (!fallback && rel !== "self" && rel !== "replies" && rel !== "enclosure") {
      fallback = safe;
    }
  }
  return fallback;
}

export function parseFeedXml(xml, feed, nowMs = Date.now()) {
  const items = [];
  const cutoff = nowMs - (feed.windowHours || 72) * 3600_000;
  const isAtom = /<feed[\s>]/i.test(xml) && /<entry[\s>]/i.test(xml);
  const blocks = xml.match(isAtom ? /<entry[\s\S]*?<\/entry>/gi : /<item[\s\S]*?<\/item>/gi) || [];

  for (const block of blocks.slice(0, feed.isRelease ? 4 : 20)) {
    const titleMatch = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const rawTitle = decodeHtml(titleMatch?.[1] || "");
    if (!rawTitle) continue;
    const title = feed.isRelease && feed.repoLabel && !rawTitle.toLowerCase().includes(feed.repoLabel.split("/")[1].toLowerCase())
      ? `${feed.repoLabel} ${rawTitle}`
      : rawTitle;

    let link = "";
    if (isAtom) {
      link = extractAtomLink(block, feed.url || "");
    } else {
      const linkMatch = block.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
      link = sanitizeHttpUrl(decodeHtml(linkMatch?.[1] || ""), feed.url || "");
    }
    if (!link) continue;

    const descMatch =
      block.match(/<content:encoded[^>]*>([\s\S]*?)<\/content:encoded>/i) ||
      block.match(/<content[^>]*>([\s\S]*?)<\/content>/i) ||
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

    const baseMemScore = scoreMemoryRelevance(title, desc);
    const memoryScore = Math.max(baseMemScore, feed.memoryBoost || 0);
    const tags = detectMemoryTags(title, desc);
    if (feed.isRelease && feed.memoryBoost && tags.length === 0) {
      tags.push("Agent Memory");
    }

    items.push({
      kind: feed.isRelease ? "release" : "article",
      title,
      url: link,
      description: truncateText(desc, 240),
      fullExcerpt: truncateText(desc, 2000),
      source: feed.name,
      metric: Number.isNaN(ts) ? 0 : ts,
      metricLabel: feed.name,
      publishedAt: !Number.isNaN(ts) ? new Date(ts).toISOString() : "",
      memoryScore,
      tags,
    });
  }
  return items;
}

export async function fetchBlogFeeds() {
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
    .slice(0, 18);
}

/**
 * Deduplicate items within a single day using canonical resource key + normalized title.
 */
export function dedupeSameDayItems(items) {
  const seenUrl = new Set();
  const seenTitle = new Set();
  const out = [];

  for (const item of items) {
    const urlKey = canonicalResourceKey(item.url);
    const titleKey = normalizeTitleKey(item.title);
    if ((urlKey && seenUrl.has(urlKey)) || (titleKey && seenTitle.has(titleKey))) {
      continue;
    }
    if (urlKey) seenUrl.add(urlKey);
    if (titleKey) seenTitle.add(titleKey);
    out.push(item);
  }
  return out;
}

/**
 * Build the dedicated Agent & Memory Architecture section by merging targeted sources
 * and pulling high-memory-score items from general sections.
 */
export function buildAgentMemorySection({ arxivPapers, ghMemoryRepos, hnMemory, generalSections }) {
  const candidates = [...arxivPapers, ...ghMemoryRepos, ...hnMemory];

  for (const list of Object.values(generalSections)) {
    for (const item of list) {
      if ((item.memoryScore || 0) >= 4) {
        candidates.push({ ...item, id: undefined });
      }
    }
  }

  return dedupeSameDayItems(candidates).slice(0, 18);
}
