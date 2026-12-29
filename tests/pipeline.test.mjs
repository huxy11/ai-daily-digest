import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { HARD_LLM_CALL_LIMIT, resolveRuntimeConfig, VERCEL_GATEWAY_BASE_URL } from "../scripts/lib/env.mjs";
import { extractReadableHtmlText } from "../scripts/lib/enrich-fetch.mjs";
import { filterCrossDayDuplicates, loadRecentHistory, searchHistoryBm25, tokenizeForBm25 } from "../scripts/lib/history.mjs";
import { applyTopicClusters, BudgetedLlmClient, extractJsonObject, runLlmPipeline } from "../scripts/lib/llm.mjs";
import { buildMarkdown, buildRssFeed, buildWebhookPayload } from "../scripts/lib/output.mjs";
import { parseFeedXml } from "../scripts/lib/sources.mjs";
import { canonicalResourceKey, decodeHtml, sampleHeadMiddleTail, sanitizeErrorMessage, sanitizeHttpUrl } from "../scripts/lib/utils.mjs";

const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

test("decodeHtml strips escaped Atom HTML tags cleanly", () => {
  const raw =
    '&lt;blockquote cite="https://x.com/a"&gt;&lt;p&gt;Anthropic released &lt;a href="https://a.com"&gt;Claude 5.6&lt;/a&gt; &amp;amp; Opus.&lt;/p&gt;&lt;/blockquote&gt;';
  const out = decodeHtml(raw);
  assert.equal(out, "Anthropic released Claude 5.6 & Opus.");
  assert.equal(out.includes("<"), false);
  assert.equal(out.includes(">"), false);
});

test("canonicalResourceKey unifies arXiv/HF papers, GitHub repos, and strips tracking params", () => {
  assert.equal(
    canonicalResourceKey("https://arxiv.org/abs/2612.36145v2"),
    "paper:2612.36145"
  );
  assert.equal(
    canonicalResourceKey("https://huggingface.co/papers/2612.36145?utm_source=hn"),
    "paper:2612.36145"
  );
  assert.equal(
    canonicalResourceKey("https://github.com/Letta-AI/Letta/"),
    "github:letta-ai/letta"
  );
  assert.notEqual(
    canonicalResourceKey("https://github.com/letta-ai/letta"),
    canonicalResourceKey("https://github.com/letta-ai/letta/releases/tag/v0.7.0")
  );
  assert.equal(
    canonicalResourceKey("https://example.com/post/?utm_medium=rss&fbclid=123&id=42#top"),
    "example.com/post?id=42"
  );
});

test("resolveRuntimeConfig supports Vercel AI Gateway auto-detect, dual-model, and hard 24-call cap", () => {
  const cfg = resolveRuntimeConfig({
    VERCEL_API_GATEWAY_KEY: "vck_test_123456",
    LLM_STRONG_MODEL: "google/gemini-3.1-pro-preview",
    LLM_MAX_CALLS: "999",
  });
  assert.equal(cfg.llm.enabled, true);
  assert.equal(cfg.llm.baseUrl, VERCEL_GATEWAY_BASE_URL);
  assert.equal(cfg.llm.fastModel, "deepseek/deepseek-v4-flash");
  assert.equal(cfg.llm.strongModel, "google/gemini-3.1-pro-preview");
  assert.equal(cfg.llm.dualModel, true);
  assert.equal(cfg.llm.maxCalls, HARD_LLM_CALL_LIMIT);

  // Fallback when LLM_STRONG_MODEL is unset
  const single = resolveRuntimeConfig({
    LLM_API_KEY: "sk-plain",
    LLM_MODEL: "deepseek-chat",
  });
  assert.equal(single.llm.fastModel, "deepseek-chat");
  assert.equal(single.llm.strongModel, "deepseek-chat");
  assert.equal(single.llm.dualModel, false);
  assert.equal(single.llm.maxCalls, 20);
});

test("history loader, cross-day dedup, and CJK+EN BM25 search work on real docs/data", () => {
  const dataDir = path.join(WORKTREE_ROOT, "docs", "data");
  const history = loadRecentHistory(dataDir, { today: "2026-12-29", lookbackDays: 30, dedupDays: 14 });
  assert.ok(history.entries.length > 50, "should load real archive items");
  assert.ok(history.recentInsights.length >= 1, "should load recent memory_insight");

  // BM25 search finds TAGGRAPH / T-MEM / AgentForgetBench with both Chinese and English queries
  const zhHits = searchHistoryBm25(history.entries, "智能体记忆遗忘粒度与版本感知检索", { topK: 3 });
  assert.ok(zhHits.length >= 2, "should match Chinese bigram queries");
  assert.ok(
    zhHits.some((h) => /Forget|T-MEM|TAGGRAPH/i.test(h.title)),
    `expected relevant memory paper, got: ${zhHits.map((h) => h.title).join(", ")}`
  );

  // Cross-day dedup removes already-seen repo, keeps new release and fresh paper
  const candidates = [
    {
      title: "hindsightai/hindsight",
      url: "https://github.com/hindsightai/hindsight",
      source: "GitHub Memory",
      metric: 76000,
    },
    {
      title: "hindsightai/hindsight v2.0.0",
      url: "https://github.com/hindsightai/hindsight/releases/tag/v2.0.0",
      source: "Release · Hindsight",
      metric: Date.now(),
    },
    {
      title: "Brand New Memory Paper",
      url: "https://arxiv.org/abs/2612.99999",
      source: "arXiv",
      metric: Date.now(),
    },
  ];
  const { kept, skipped } = filterCrossDayDuplicates(candidates, history, { today: "2026-12-29" });
  assert.equal(skipped.length, 1);
  assert.equal(kept.length, 2);
  assert.equal(tokenizeForBm25("分层记忆系统").includes("记忆"), true);
});

test("parseFeedXml handles GitHub Releases Atom and escaped HTML Atom cleanly", () => {
  const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
  <feed xmlns="http://www.w3.org/2005/Atom">
    <entry>
      <title>v0.7.0</title>
      <link rel="alternate" href="https://github.com/letta-ai/letta/releases/tag/v0.7.0" />
      <updated>2026-12-28T10:00:00Z</updated>
      <content type="html">&lt;p&gt;Added hierarchical episodic memory compaction.&lt;/p&gt;</content>
    </entry>
  </feed>`;
  const items = parseFeedXml(
    atomXml,
    {
      name: "Release · Letta",
      alwaysInclude: true,
      windowHours: 168,
      isRelease: true,
      memoryBoost: 5,
      repoLabel: "letta-ai/letta",
    },
    Date.parse("2026-12-29T00:00:00Z")
  );
  assert.equal(items.length, 1);
  assert.equal(items[0].title, "letta-ai/letta v0.7.0");
  assert.equal(items[0].description, "Added hierarchical episodic memory compaction.");
  assert.ok(items[0].memoryScore >= 5);
});

test("applyTopicClusters merges same-section duplicates and blocks cross-section merges", () => {
  const sections = {
    agentMemory: [{ id: "mem-1", title: "Memory A", url: "https://arxiv.org/abs/2612.00001", source: "arXiv", metricLabel: "arXiv" }],
    hackernews: [
      { id: "hn-1", title: "Anthropic XSS audit issue", url: "https://a.com/1", hnUrl: "https://news.ycombinator.com/item?id=1", source: "Hacker News", metricLabel: "▲ 1600" },
      { id: "hn-2", title: "Canceling Anthropic Max", url: "https://a.com/2", hnUrl: "https://news.ycombinator.com/item?id=2", source: "Hacker News", metricLabel: "▲ 1200" },
      { id: "hn-3", title: "Where did you move from Claude Code", url: "https://a.com/3", hnUrl: "https://news.ycombinator.com/item?id=3", source: "Hacker News", metricLabel: "▲ 1100" },
    ],
  };

  const { mergedCount } = applyTopicClusters(sections, [
    { primary_id: "hn-1", duplicate_ids: ["hn-2", "hn-3", "mem-1"], topic: "Anthropic 争议" },
  ]);

  assert.equal(mergedCount, 2);
  assert.equal(sections.agentMemory.length, 1, "cross-section mem-1 must NOT be removed");
  assert.equal(sections.hackernews.length, 1);
  assert.equal(sections.hackernews[0].relatedItems.length, 2);
  assert.equal(sections.hackernews[0].clusterTopic, "Anthropic 争议");
});

test("4-stage dual-model LLM pipeline respects budget cap, routes fast/strong models, and enriches Top K", async () => {
  const sections = {
    agentMemory: Array.from({ length: 12 }, (_, i) => ({
      id: `mem-${i + 1}`,
      title: `Agent Memory Paper ${i + 1}`,
      url: `https://arxiv.org/abs/2612.1000${i}`,
      description: `Hierarchical episodic memory method ${i + 1}`,
      source: "arXiv",
      metricLabel: "arXiv · 2026-12-28",
      tags: ["Memory Architecture"],
    })),
    repos: Array.from({ length: 10 }, (_, i) => ({
      id: `gh-${i + 1}`,
      title: `org/ai-repo-${i + 1}`,
      url: `https://github.com/org/ai-repo-${i + 1}`,
      description: `Open source AI repo ${i + 1}`,
      source: "GitHub Trending",
      metricLabel: `★ ${(10 - i) * 1000}`,
    })),
    hackernews: Array.from({ length: 10 }, (_, i) => ({
      id: `hn-${i + 1}`,
      title: i < 3 ? `Anthropic discussion ${i + 1}` : `AI HN story ${i + 1}`,
      url: `https://example.com/hn/${i + 1}`,
      hnUrl: `https://news.ycombinator.com/item?id=${1000 + i}`,
      description: "500 points · 100 comments",
      source: "Hacker News",
      metricLabel: "▲ 500",
    })),
    papers: Array.from({ length: 6 }, (_, i) => ({
      id: `hf-${i + 1}`,
      title: `HF Paper ${i + 1}`,
      url: `https://huggingface.co/papers/2612.2000${i}`,
      description: "Daily paper abstract",
      source: "HF Papers",
      metricLabel: "⬆ 100",
    })),
    news: Array.from({ length: 4 }, (_, i) => ({
      id: `news-${i + 1}`,
      title: `Lab Post ${i + 1}`,
      url: `https://blog.example.com/post-${i + 1}`,
      description: "Official engineering blog post",
      source: "OpenAI",
      metricLabel: "OpenAI",
    })),
  };

  const modelsSeen = [];
  const mockFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    modelsSeen.push(body.model);
    const sys = body.messages[0].content;
    const usr = body.messages[1].content;

    let payload;
    if (sys.includes("同板块话题聚类去重")) {
      payload = {
        clusters: [{ primary_id: "hn-1", duplicate_ids: ["hn-2", "hn-3"], topic: "Anthropic 讨论" }],
        scores: { "mem-1": 9.5, "gh-1": 9.0, "hn-1": 8.7 },
        top_memory_ids: ["mem-1", "mem-2", "mem-3", "mem-4"],
        top_general_ids: ["gh-1", "hn-1", "hf-1", "news-1"],
      };
    } else if (sys.includes("一句话中文技术要点")) {
      const jsonMatch = usr.match(/\[[\s\S]*\]/);
      const batch = jsonMatch ? JSON.parse(jsonMatch[0]) : [];
      const summaries = {};
      for (const it of batch) {
        summaries[it.id] = `中文要点：${it.title}`;
      }
      payload = { summaries };
    } else if (sys.includes("结构化中文精读卡片")) {
      payload = {
        title: "中文深度精读标题",
        background: "解决长程交互中的记忆漂移痛点。",
        mechanism: "引入分层索引与增量压缩，减少 40% 上下文开销。",
        takeaway: "适合长程 Agent 生产系统参考。",
        history_connection: "延续上周 TAGGRAPH 的结构化过滤方向。",
        community_pulse: "社区普遍关注延迟与写入成本。",
      };
    } else {
      payload = {
        headline: "分层记忆与开源智能体持续演进",
        executive_summary: ["要点 1", "要点 2", "要点 3", "要点 4"],
        memory_insight: "延续近一周的记忆版本化趋势，今日进一步聚焦分层压缩与检索。",
      };
    }

    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: JSON.stringify(payload) } }] }),
    };
  };

  const client = new BudgetedLlmClient(
    {
      apiKey: "vck_mock",
      baseUrl: VERCEL_GATEWAY_BASE_URL,
      fastModel: "deepseek/deepseek-v4-flash",
      strongModel: "google/gemini-3.1-pro-preview",
      maxCalls: 20,
    },
    { fetchImpl: mockFetch }
  );

  const history = loadRecentHistory(path.join(WORKTREE_ROOT, "docs", "data"), {
    today: "2026-12-29",
  });

  const result = await runLlmPipeline({
    date: "2026-12-29",
    sections,
    history,
    llmConfig: { enabled: true, enrichTopK: 8, maxCalls: 20 },
    fetchContextFn: async () => ({
      bodyExcerpt: "Full paper/article excerpt text.",
      comments: [{ author: "dev1", text: "Interesting tradeoff on memory latency." }],
    }),
    client,
  });

  assert.equal(result.enabled, true);
  assert.equal(result.stats.callsUsed, 12, "1 cluster + 2 summary batches + 8 deep reads + 1 synthesis = 12");
  assert.ok(result.stats.callsUsed <= 20);
  assert.equal(result.stats.clusterMergedCount, 2);
  assert.equal(result.memory_picks.length, 4);
  assert.equal(result.highlights.length, 4);

  // Verify dual-model routing: first 3 calls fastModel, remaining 9 calls strongModel
  assert.deepEqual(
    modelsSeen.slice(0, 3),
    ["deepseek/deepseek-v4-flash", "deepseek/deepseek-v4-flash", "deepseek/deepseek-v4-flash"]
  );
  assert.ok(
    modelsSeen.slice(3).every((m) => m === "google/gemini-3.1-pro-preview"),
    "Stage 3 & 4 must route to strongModel"
  );

  // Verify 100% Chinese summary coverage across all surviving items
  for (const list of Object.values(sections)) {
    for (const item of list) {
      assert.ok(item.zhSummary && item.zhSummary.startsWith("中文要点："), `missing zhSummary on ${item.id}`);
    }
  }

  // Verify Markdown, RSS, and Webhook outputs work end-to-end
  const digest = {
    schemaVersion: 3,
    date: "2026-12-29",
    generatedAt: "2026/12/29 08:00",
    stats: { total: 40, agentMemory: 12, dedupedCrossDay: 5, clusterMerged: 2 },
    llm: result,
    sections,
  };
  const md = buildMarkdown(digest);
  assert.ok(md.includes("核心机制"));
  assert.ok(md.includes("Anthropic 讨论"));

  const rss = buildRssFeed([digest], { siteUrl: "https://huxy11.github.io/ai-daily-digest" });
  assert.ok(rss.includes("<rss version=\"2.0\""));
  assert.ok(rss.includes("https://huxy11.github.io/ai-daily-digest/feed.xml"));

  const feishu = buildWebhookPayload(digest, {
    url: "https://open.feishu.cn/open-apis/bot/v2/hook/abc",
    siteUrl: "https://huxy11.github.io/ai-daily-digest",
  });
  assert.equal(feishu.msg_type, "interactive");

  const wecom = buildWebhookPayload(digest, {
    url: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc",
    siteUrl: "https://huxy11.github.io/ai-daily-digest",
  });
  assert.equal(wecom.msgtype, "markdown");
});

test("LLM pipeline strictly enforces tight maxCalls budget and survives partial failures", async () => {
  const sections = {
    agentMemory: [
      { id: "mem-1", title: "Mem 1", url: "https://arxiv.org/abs/2612.50001", description: "desc", source: "arXiv", metricLabel: "arXiv" },
      { id: "mem-2", title: "Mem 2", url: "https://arxiv.org/abs/2612.50002", description: "desc", source: "arXiv", metricLabel: "arXiv" },
    ],
    repos: [{ id: "gh-1", title: "a/b", url: "https://github.com/a/b", description: "desc", source: "GitHub", metricLabel: "★ 100" }],
    hackernews: [],
    papers: [],
    news: [],
  };

  let callCount = 0;
  const flakyFetch = async () => {
    callCount += 1;
    if (callCount === 1) throw new Error("Simulated Stage 1 transient timeout");
    return {
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                summaries: { "mem-1": "摘要1", "mem-2": "摘要2", "gh-1": "摘要3" },
                title: "精读标题",
                background: "背景",
                mechanism: "机制",
                takeaway: "启示",
                headline: "兜底总览标题",
                executive_summary: ["要点1"],
                memory_insight: "记忆观察",
              }),
            },
          },
        ],
      }),
    };
  };

  const client = new BudgetedLlmClient(
    { apiKey: "k", baseUrl: "https://mock.local/v1", fastModel: "m1", strongModel: "m2", maxCalls: 4 },
    { fetchImpl: flakyFetch }
  );

  const res = await runLlmPipeline({
    date: "2026-12-29",
    sections,
    history: { entries: [], recentInsights: [] },
    llmConfig: { enabled: true, enrichTopK: 8, maxCalls: 4 },
    fetchContextFn: async () => ({ bodyExcerpt: "", comments: [] }),
    client,
  });

  assert.equal(res.enabled, true, "pipeline must degrade gracefully even if Stage 1 fails");
  assert.ok(client.usedCalls <= 4, `must never exceed maxCalls=4, got ${client.usedCalls}`);
  assert.equal(callCount, client.usedCalls);
  assert.equal(res.stats.stages.clusterAndRank, "failed");
  assert.equal(res.stats.stages.batchSummaries, "ok");
  assert.equal(res.stats.stages.executiveSynthesis, "ok");
});

test("utility helpers extractJsonObject, sampleHeadMiddleTail, and extractReadableHtmlText", () => {
  assert.deepEqual(extractJsonObject("Here is JSON:\n```json\n{\"ok\":true}\n```"), { ok: true });
  const longText = "A".repeat(1000) + "B".repeat(1000) + "C".repeat(1000);
  const sampled = sampleHeadMiddleTail(longText, 300);
  assert.ok(sampled.includes("[...]"));
  assert.ok(sampled.startsWith("AAA"));
  assert.ok(sampled.endsWith("CCC"));

  const readable = extractReadableHtmlText(
    "<html><body><nav>Menu</nav><article><h1>Title</h1><p>Core insight here.</p><script>alert(1)</script></article></body></html>"
  );
  assert.ok(readable.includes("Core insight here."));
  assert.equal(readable.includes("alert(1)"), false);
  assert.equal(readable.includes("Menu"), false);
});

test("security & edge-case hardening: decodeHtml math/overflow, URL schemes, error redaction, chained clusters, CDATA", () => {
  // Math expressions & out-of-range numeric entities
  assert.equal(decodeHtml("latency &lt; 10ms and accuracy &gt; 99% &#9999999;"), "latency < 10ms and accuracy > 99%");
  assert.equal(decodeHtml("<6 ms capture &amp; <10 MB binary"), "<6 ms capture & <10 MB binary");

  // Unsafe URL schemes blocked; relative URL resolved; entities decoded
  assert.equal(sanitizeHttpUrl("javascript:alert(1)"), "");
  assert.equal(sanitizeHttpUrl("data:text/html,hi"), "");
  assert.equal(sanitizeHttpUrl("https://example.com/a?x=1&amp;y=2"), "https://example.com/a?x=1&y=2");
  assert.equal(sanitizeHttpUrl("/blog/post-1", "https://example.com/rss.xml"), "https://example.com/blog/post-1");

  // Error redaction strips secret webhook/proxy paths and tokens
  const redacted = sanitizeErrorMessage(
    new Error("HTTP 401 for https://open.feishu.cn/open-apis/bot/v2/hook/secret-token-123 with Bearer vck_abc123")
  );
  assert.equal(redacted.includes("secret-token-123"), false);
  assert.equal(redacted.includes("vck_abc123"), false);
  assert.ok(redacted.includes("https://open.feishu.cn/..."));

  // Atom feed with href-before-rel, self link first, and javascript: link dropped
  const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
  <feed xmlns="http://www.w3.org/2005/Atom">
    <entry>
      <title>Order Test</title>
      <link rel="self" href="https://example.com/self" />
      <link href="https://example.com/post?a=1&amp;b=2" rel="alternate" />
      <updated>2026-12-28T10:00:00Z</updated>
      <summary>Good post</summary>
    </entry>
    <entry>
      <title>Evil XSS</title>
      <link href="javascript:alert(1)" rel="alternate" />
      <updated>2026-12-28T10:00:00Z</updated>
      <summary>Bad link</summary>
    </entry>
  </feed>`;
  const parsedFeed = parseFeedXml(
    atomXml,
    { name: "Test", url: "https://example.com/feed.xml", alwaysInclude: true, windowHours: 168 },
    Date.parse("2026-12-29T00:00:00Z")
  );
  assert.equal(parsedFeed.length, 1);
  assert.equal(parsedFeed[0].url, "https://example.com/post?a=1&b=2");

  // Chained clusters carry over relatedItems instead of dropping them
  const chainSections = {
    hackernews: [
      { id: "hn-1", title: "A", url: "https://a.com/1", source: "HN", metricLabel: "▲ 100" },
      { id: "hn-2", title: "B", url: "https://a.com/2", source: "HN", metricLabel: "▲ 200" },
      { id: "hn-3", title: "C", url: "https://a.com/3", source: "HN", metricLabel: "▲ 300" },
    ],
  };
  applyTopicClusters(chainSections, [
    { primary_id: "hn-1", duplicate_ids: ["hn-2"], topic: "T1" },
    { primary_id: "hn-3", duplicate_ids: ["hn-1"], topic: "T2" },
  ]);
  assert.equal(chainSections.hackernews.length, 1);
  assert.equal(chainSections.hackernews[0].id, "hn-3");
  assert.equal(chainSections.hackernews[0].relatedItems.length, 2, "must preserve hn-2 when hn-1 merges into hn-3");

  // RSS strips XML illegal control chars and blocks javascript: URLs
  const rss = buildRssFeed([
    {
      date: "2026-12-29",
      stats: { total: 1 },
      llm: {
        headline: "Safe \u0007 Title ]]> test",
        memory_picks: [{ title: "Evil", url: "javascript:alert(1)", architecture_takeaway: "desc" }],
      },
    },
  ]);
  assert.equal(rss.includes("javascript:"), false);
  assert.equal(rss.includes("\u0007"), false);
});
