import { HARD_LLM_CALL_LIMIT } from "./env.mjs";
import { fetchEnrichmentContext } from "./enrich-fetch.mjs";
import { searchHistoryBm25 } from "./history.mjs";
import { canonicalResourceKey, fetchWithTimeout, sanitizeErrorMessage, truncateText } from "./utils.mjs";

function asText(value, fallback = "") {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) {
    return value
      .map((v) => (typeof v === "string" ? v.trim() : v == null ? "" : String(v).trim()))
      .filter(Boolean)
      .join("；");
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return fallback;
}

export class BudgetExhaustedError extends Error {
  constructor(used, max) {
    super(`LLM call budget exhausted (${used}/${max})`);
    this.name = "BudgetExhaustedError";
  }
}

/**
 * Robust JSON object extraction from LLM responses (handles markdown fences or stray wrapper text).
 */
export function extractJsonObject(raw = "") {
  const text = String(raw || "").trim();
  if (!text) throw new Error("Empty LLM response");

  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text;

  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    // Fall through to brace extraction
  }

  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start >= 0 && end > start) {
    const sliced = candidate.slice(start, end + 1);
    const parsed = JSON.parse(sliced);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  }

  throw new Error("LLM response did not contain a valid JSON object");
}

/**
 * Hard-budgeted dual-model OpenAI-compatible client.
 * Guarantees total calls strictly <= maxCalls (hard-capped at 24).
 */
export class BudgetedLlmClient {
  constructor(config, { fetchImpl = fetchWithTimeout } = {}) {
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl;
    this.fastModel = config.fastModel;
    this.strongModel = config.strongModel || config.fastModel;
    this.maxCalls = Math.max(1, Math.min(HARD_LLM_CALL_LIMIT, Number(config.maxCalls ?? 20)));
    this.usedCalls = 0;
    this.callLog = [];
    this.fetchImpl = fetchImpl;
  }

  remainingCalls() {
    return Math.max(0, this.maxCalls - this.usedCalls);
  }

  modelForTier(tier = "fast") {
    return tier === "strong" ? this.strongModel : this.fastModel;
  }

  async callJson({
    stage,
    tier = "fast",
    system,
    user,
    temperature = 0.25,
    timeoutMs = 120000,
  }) {
    if (this.usedCalls >= this.maxCalls) {
      throw new BudgetExhaustedError(this.usedCalls, this.maxCalls);
    }

    const model = this.modelForTier(tier);
    this.usedCalls += 1;
    const started = Date.now();

    try {
      const res = await this.fetchImpl(
        `${this.baseUrl}/chat/completions`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify({
            model,
            temperature,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: system },
              { role: "user", content: user },
            ],
          }),
        },
        timeoutMs
      );
      const data = await res.json();
      const raw = data?.choices?.[0]?.message?.content || "";
      const parsed = extractJsonObject(raw);
      this.callLog.push({
        stage,
        tier,
        model,
        ok: true,
        ms: Date.now() - started,
      });
      return parsed;
    } catch (err) {
      this.callLog.push({
        stage,
        tier,
        model,
        ok: false,
        ms: Date.now() - started,
        error: sanitizeErrorMessage(err),
      });
      throw err;
    }
  }
}

/**
 * Apply LLM-suggested topic clusters within each section safely.
 * Merged duplicates are attached to primary.relatedItems instead of cluttering the main feed.
 */
export function applyTopicClusters(sections, clusters = []) {
  if (!Array.isArray(clusters) || clusters.length === 0) {
    return { mergedCount: 0 };
  }

  // Index each item with its section name
  const idToSection = new Map();
  const idToItem = new Map();
  for (const [secName, list] of Object.entries(sections)) {
    for (const item of list) {
      idToSection.set(item.id, secName);
      idToItem.set(item.id, item);
    }
  }

  const removedIds = new Set();
  let mergedCount = 0;

  for (const cluster of clusters) {
    if (!cluster || typeof cluster !== "object") continue;
    const primaryId = String(cluster.primary_id || "").trim();
    const dupIds = Array.isArray(cluster.duplicate_ids) ? cluster.duplicate_ids : [];
    if (!primaryId || !idToItem.has(primaryId) || removedIds.has(primaryId)) continue;

    const primarySec = idToSection.get(primaryId);
    const primaryItem = idToItem.get(primaryId);
    const related = Array.isArray(primaryItem.relatedItems) ? [...primaryItem.relatedItems] : [];
    const seenRelated = new Set([primaryItem.url, ...related.map((r) => r.url)]);

    for (const rawDupId of dupIds) {
      const dupId = String(rawDupId || "").trim();
      if (!dupId || dupId === primaryId || removedIds.has(dupId)) continue;
      // Only collapse duplicates within the same section to preserve section boundaries
      if (idToSection.get(dupId) !== primarySec) continue;
      const dupItem = idToItem.get(dupId);
      if (!dupItem) continue;

      if (!seenRelated.has(dupItem.url)) {
        seenRelated.add(dupItem.url);
        related.push({
          title: dupItem.title,
          url: dupItem.url,
          hnUrl: dupItem.hnUrl || "",
          source: dupItem.source,
          metricLabel: dupItem.metricLabel || "",
        });
      }
      // Preserve any previously attached relatedItems if dupItem was a primary in an earlier cluster
      if (Array.isArray(dupItem.relatedItems)) {
        for (const sub of dupItem.relatedItems) {
          if (sub?.url && !seenRelated.has(sub.url)) {
            seenRelated.add(sub.url);
            related.push(sub);
          }
        }
      }
      removedIds.add(dupId);
      mergedCount += 1;
    }

    if (related.length > 0) {
      primaryItem.relatedItems = related;
      if (cluster.topic && typeof cluster.topic === "string") {
        primaryItem.clusterTopic = cluster.topic.trim().slice(0, 40);
      }
    }
  }

  if (removedIds.size > 0) {
    for (const secName of Object.keys(sections)) {
      sections[secName] = sections[secName].filter((it) => !removedIds.has(it.id));
    }
  }

  return { mergedCount };
}

function collectAllItems(sections) {
  const all = [];
  for (const [sectionKey, list] of Object.entries(sections)) {
    for (const item of list) {
      all.push({ sectionKey, item });
    }
  }
  return all;
}

function selectTopItemsForEnrichment(sections, stage1Result, enrichTopK) {
  if (enrichTopK <= 0) return [];

  const allById = new Map();
  for (const { item } of collectAllItems(sections)) {
    allById.set(item.id, item);
  }

  const targetMem = Math.min(sections.agentMemory.length, Math.ceil(enrichTopK / 2));
  const selected = [];
  const seenKeys = new Set();

  const tryAdd = (item, role) => {
    if (!item) return false;
    const key = canonicalResourceKey(item.url) || item.id;
    if (seenKeys.has(key)) return false;
    seenKeys.add(key);
    selected.push({ item, role });
    return true;
  };

  // 1. Agent Memory picks from Stage 1
  for (const id of stage1Result?.top_memory_ids || []) {
    if (selected.length >= targetMem) break;
    const item = allById.get(id);
    if (item && item.id.startsWith("mem-")) tryAdd(item, "memory");
  }
  // Fallback fill for Agent Memory
  for (const item of sections.agentMemory) {
    if (selected.length >= targetMem) break;
    tryAdd(item, "memory");
  }

  // 2. General AI picks from Stage 1
  for (const id of stage1Result?.top_general_ids || []) {
    if (selected.length >= enrichTopK) break;
    const item = allById.get(id);
    if (item && !item.id.startsWith("mem-")) tryAdd(item, "general");
  }
  // Fallback fill across general sections (round-robin for diversity)
  const generalLists = [sections.repos, sections.hackernews, sections.papers, sections.news];
  for (let round = 0; round < 5 && selected.length < enrichTopK; round++) {
    for (const list of generalLists) {
      if (selected.length >= enrichTopK) break;
      if (list[round]) tryAdd(list[round], "general");
    }
  }

  return selected;
}

async function runWithConcurrency(tasks, concurrency = 3) {
  const results = new Array(tasks.length);
  let cursor = 0;

  async function worker() {
    while (cursor < tasks.length) {
      const idx = cursor++;
      results[idx] = await tasks[idx]();
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

/**
 * 4-stage hard-budgeted dual-model LLM pipeline (typical 12 calls/day, hard-capped <= 24):
 * - Stage 1 (1 call, fastModel): Batch topic clustering + scoring + Top-K selection
 * - Stage 2 (<= 2 calls, fastModel): Full 100% Chinese one-line summaries across all items
 * - Stage 3 (<= K calls, strongModel): Deep enrichment for Top K items with fetched context + local BM25 history
 * - Stage 4 (1 call, strongModel): Executive summary + longitudinal Agent Memory insight
 */
export async function runLlmPipeline({
  date,
  sections,
  history,
  llmConfig,
  fetchContextFn = fetchEnrichmentContext,
  client = null,
}) {
  if (!client && !llmConfig?.enabled) {
    return null;
  }

  const llm = client || new BudgetedLlmClient(llmConfig);
  const enrichTopK = llmConfig?.enrichTopK ?? 8;
  const stageStatus = {
    clusterAndRank: "skipped",
    batchSummaries: "skipped",
    deepEnrichment: "skipped",
    executiveSynthesis: "skipped",
  };
  const errors = [];
  let clusterMergedCount = 0;
  let stage1Result = null;

  const initialAll = collectAllItems(sections);
  if (initialAll.length === 0) return null;

  // =========================================================================
  // STAGE 1: Batch Topic Clustering + Relevance Scoring + Top-K Selection (1 call, fast)
  // =========================================================================
  if (llm.remainingCalls() >= 1) {
    try {
      const compactCandidates = initialAll.map(({ sectionKey, item }) => ({
        id: item.id,
        section: sectionKey,
        source: item.source,
        title: item.title,
        metric: item.metricLabel,
        tags: item.tags || [],
        desc: truncateText(item.description || "", 150),
      }));

      const memTarget = Math.min(sections.agentMemory.length, Math.max(1, Math.ceil(enrichTopK / 2)));
      const genTarget = Math.max(1, enrichTopK - memTarget);

      stage1Result = await llm.callJson({
        stage: "stage1_cluster_rank",
        tier: "fast",
        temperature: 0.1,
        timeoutMs: 120000,
        system: [
          "你是 AI 技术情报编辑，负责对今日多源条目做【同板块话题聚类去重】和【价值初筛】。",
          "规则：",
          "1. clusters：仅在【同一 section 内】把讨论完全同一事件/同一发布/同一争议的多条报道合并（例如 HN 上多条讨论同一公司同一事件的帖子），保留信息量最大或分数最高的作 primary_id，其余放 duplicate_ids，并给一个简短中文 topic（<=16字）。不同事件切勿强行合并。",
          "2. scores：给尽量多条目打 0-10 分（重点看技术深度、原创性、架构启发或行业影响力）。",
          `3. top_memory_ids：从 mem-* 条目中挑选最值得深度精读的 ${memTarget} 条（按价值降序）。`,
          `4. top_general_ids：从非 mem-* 条目（gh-*/hn-*/hf-*/news-*）中挑选最具影响力的 ${genTarget} 条，兼顾板块多样性，避免与 top_memory_ids 重复。`,
          "必须只输出合法 JSON：",
          '{ "clusters": [{ "primary_id": "...", "duplicate_ids": ["..."], "topic": "..." }], "scores": { "id": 8.5 }, "top_memory_ids": ["mem-1"], "top_general_ids": ["gh-1"] }',
        ].join("\n"),
        user: `日期：${date}\n候选条目（共 ${compactCandidates.length} 条）：\n${JSON.stringify(compactCandidates)}`,
      });

      const merged = applyTopicClusters(sections, stage1Result.clusters);
      clusterMergedCount = merged.mergedCount;

      const scores = stage1Result.scores || {};
      for (const { item } of collectAllItems(sections)) {
        const s = Number(scores[item.id]);
        if (Number.isFinite(s) && s >= 0 && s <= 10) {
          item.aiScore = Number(s.toFixed(1));
        }
      }
      stageStatus.clusterAndRank = "ok";
    } catch (err) {
      stageStatus.clusterAndRank = "failed";
      const safeMsg = sanitizeErrorMessage(err);
      errors.push(`stage1: ${safeMsg}`);
      console.warn(`[warn] LLM Stage 1 (cluster/rank) failed: ${safeMsg}`);
    }
  }

  // =========================================================================
  // STAGE 2: Full Chinese One-Line Summaries (<= 2 calls, fast)
  // =========================================================================
  const postClusterAll = collectAllItems(sections);
  // Deduplicate by canonical key when sending to Stage 2 so overlapping mem-* / hf-* papers aren't translated twice
  const uniqueForSummary = [];
  const keyToItems = new Map();
  for (const { item } of postClusterAll) {
    const key = canonicalResourceKey(item.url) || item.id;
    if (!keyToItems.has(key)) {
      keyToItems.set(key, []);
      uniqueForSummary.push(item);
    }
    keyToItems.get(key).push(item);
  }

  const maxSummaryBatches = Math.min(2, llm.remainingCalls());
  if (maxSummaryBatches > 0 && uniqueForSummary.length > 0) {
    const batchCount = uniqueForSummary.length > 36 && maxSummaryBatches >= 2 ? 2 : 1;
    const chunkSize = Math.ceil(uniqueForSummary.length / batchCount);
    let summarySuccess = 0;

    for (let b = 0; b < batchCount; b++) {
      if (llm.remainingCalls() <= 0) break;
      const chunk = uniqueForSummary.slice(b * chunkSize, (b + 1) * chunkSize);
      const payload = chunk.map((it) => ({
        id: it.id,
        source: it.source,
        title: it.title,
        tags: it.tags || [],
        desc: truncateText(it.description || "", 180),
        relatedCount: it.relatedItems?.length || 0,
      }));

      try {
        const res = await llm.callJson({
          stage: `stage2_summary_batch_${b + 1}`,
          tier: "fast",
          temperature: 0.2,
          timeoutMs: 120000,
          system: [
            "你是资深 AI 技术情报分析师。请为输入的每条条目生成精准的一句话中文技术要点（25-55字）。",
            "要求：",
            "- 对 Agent 记忆 / 上下文工程条目，着重点出核心机制、检索原语或架构亮点；",
            "- 对开源项目与 Release，点出核心能力或关键版本更新；",
            "- 严禁照抄未翻译的英文整句，严禁杜撰输入中没有的数据；",
            '- 必须只输出合法 JSON：{ "summaries": { "条目id": "一句话中文技术要点" } }',
          ].join("\n"),
          user: `批次 ${b + 1}/${batchCount}（共 ${payload.length} 条）：\n${JSON.stringify(payload)}`,
        });

        const map = res?.summaries || {};
        for (const it of chunk) {
          const text = typeof map[it.id] === "string" ? map[it.id].trim() : "";
          if (!text) continue;
          const key = canonicalResourceKey(it.url) || it.id;
          for (const sibling of keyToItems.get(key) || [it]) {
            sibling.zhSummary = text;
          }
        }
        summarySuccess += 1;
      } catch (err) {
        const safeMsg = sanitizeErrorMessage(err);
        errors.push(`stage2_batch_${b + 1}: ${safeMsg}`);
        console.warn(`[warn] LLM Stage 2 batch ${b + 1} failed: ${safeMsg}`);
      }
    }
    stageStatus.batchSummaries =
      summarySuccess === batchCount ? "ok" : summarySuccess > 0 ? "partial" : "failed";
  }

  // =========================================================================
  // STAGE 3: Top-K Deep Enrichment with Free Context + Local BM25 History (strong)
  // =========================================================================
  // Always reserve 1 call for Stage 4 executive synthesis if possible
  const reserveForStage4 = 1;
  const maxEnrichByBudget = Math.max(0, llm.remainingCalls() - reserveForStage4);
  const topTargets = selectTopItemsForEnrichment(
    sections,
    stage1Result,
    Math.min(enrichTopK, maxEnrichByBudget)
  );

  const enrichedCards = [];
  if (topTargets.length > 0) {
    // 3A. Fetch free supplemental context + local BM25 history search in parallel (0 LLM calls)
    const prepared = await runWithConcurrency(
      topTargets.map(({ item, role }) => async () => {
        const extra = await fetchContextFn(item).catch(() => ({ bodyExcerpt: "", comments: [] }));
        const selfKey = canonicalResourceKey(item.url);
        const query = `${item.title} ${(item.tags || []).join(" ")} ${item.zhSummary || item.description || ""}`;
        const historyHits = searchHistoryBm25(history?.entries || [], query, {
          topK: 3,
          excludeKeys: selfKey ? new Set([selfKey]) : new Set(),
        });
        return { item, role, extra, historyHits };
      }),
      4
    );

    // 3B. Deep enrichment LLM calls (tier: "strong", concurrency 3)
    let enrichOk = 0;
    const enrichTasks = prepared.map(({ item, role, extra, historyHits }) => async () => {
      if (llm.remainingCalls() <= reserveForStage4) return null;

      const isMemory = role === "memory" || item.id.startsWith("mem-");
      const commentBlock = extra.comments?.length
        ? extra.comments.map((c, i) => `[${i + 1}] @${c.author}: ${c.text}`).join("\n")
        : "";
      const historyBlock = historyHits.length
        ? historyHits
            .map((h) => `- (${h.date}) ${h.title}: ${truncateText(h.summary, 140)}`)
            .join("\n")
        : "";
      const relatedBlock = item.relatedItems?.length
        ? item.relatedItems.map((r) => `- ${r.title} (${r.metricLabel || r.source})`).join("\n")
        : "";

      const userParts = [
        `类型：${isMemory ? "Agent 记忆架构 / 上下文工程研究" : "AI 领域重磅动态"}`,
        `标题：${item.title}`,
        `来源：${item.source} (${item.metricLabel || ""})`,
        `链接：${item.url}`,
        item.tags?.length ? `标签：${item.tags.join(", ")}` : "",
        `简介：${item.description || ""}`,
        extra.bodyExcerpt ? `\n【正文 / 完整摘要 / README 节选】\n${extra.bodyExcerpt}` : "",
        commentBlock ? `\n【社区高赞讨论】\n${commentBlock}` : "",
        relatedBlock ? `\n【同话题合并报道】\n${relatedBlock}` : "",
        historyBlock ? `\n【近 30 天本地历史归档相关条目】\n${historyBlock}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      try {
        const res = await llm.callJson({
          stage: `stage3_enrich_${item.id}`,
          tier: "strong",
          temperature: 0.25,
          timeoutMs: 120000,
          system: [
            "你是资深 AI 架构师与技术主编，擅长将论文、开源项目或工程博客提炼为高信息密度的结构化中文精读卡片（借鉴 Horizon tech-blog 风格）。",
            "要求：",
            "- 严格忠实于给定材料，绝不编造未出现的实验数字或结论；材料简短时保持克制精炼，不注水。",
            "- 总字数控制在 220-420 字，避免各块重复。",
            "- 必须只输出合法 JSON，结构如下：",
            "{",
            '  "title": "精准中文标题（不超过 28 字，不标题党）",',
            '  "background": "1-2 句：核心问题、动机或现有方案的痛点",',
            '  "mechanism": "2-4 句：核心架构/算法机制、实现细节、关键权衡或主要发布内容",',
            '  "takeaway": "1-2 句：可迁移的工程/研究启示或行业影响",',
            '  "history_connection": "若【近 30 天历史归档】存在实质关联，用 1-2 句说明演进/对比关系；无实质关联请输出空字符串",',
            '  "community_pulse": "若提供了社区讨论或同话题报道，用 1-2 句提炼核心共识或争议；无则输出空字符串"',
            "}",
          ].join("\n"),
          user: userParts,
        });

        const deepRead = {
          title: asText(res.title, item.title) || item.title,
          background: asText(res.background),
          mechanism: asText(res.mechanism),
          takeaway: asText(res.takeaway),
          history_connection: asText(res.history_connection),
          community_pulse: asText(res.community_pulse),
          historyRefs: historyHits.map((h) => ({ date: h.date, title: h.title, url: h.url })),
          hasComments: Boolean(extra.comments?.length),
          hasBody: Boolean(extra.bodyExcerpt),
        };

        // Attach to item and any same-canonical-key twin across sections
        const key = canonicalResourceKey(item.url) || item.id;
        for (const sibling of keyToItems.get(key) || [item]) {
          sibling.deepRead = deepRead;
          if (!sibling.zhSummary && deepRead.takeaway) {
            sibling.zhSummary = truncateText(deepRead.takeaway, 90);
          }
        }
        enrichOk += 1;
        return { item, role, deepRead };
      } catch (err) {
        const safeMsg = sanitizeErrorMessage(err);
        errors.push(`stage3_${item.id}: ${safeMsg}`);
        console.warn(`[warn] LLM Stage 3 enrich (${item.id}) failed: ${safeMsg}`);
        return null;
      }
    });

    const settledCards = await runWithConcurrency(enrichTasks, 3);
    for (const card of settledCards) {
      if (card) enrichedCards.push(card);
    }
    stageStatus.deepEnrichment =
      enrichOk === topTargets.length ? "ok" : enrichOk > 0 ? "partial" : "failed";
  }

  // =========================================================================
  // STAGE 4: Executive Summary & Longitudinal Memory Insight (1 call, strong)
  // =========================================================================
  let synthesis = null;
  if (llm.remainingCalls() >= 1) {
    try {
      const deepDigestPayload = enrichedCards.map(({ item, role, deepRead }) => ({
        id: item.id,
        role,
        source: item.source,
        metric: item.metricLabel,
        title: deepRead.title,
        background: deepRead.background,
        mechanism: deepRead.mechanism,
        takeaway: deepRead.takeaway,
        history_connection: deepRead.history_connection,
      }));

      const broadPayload = {
        agentMemory: sections.agentMemory.slice(0, 10).map((it) => ({
          id: it.id,
          title: it.title,
          summary: it.zhSummary || truncateText(it.description, 100),
          tags: it.tags,
        })),
        generalHighlights: [
          ...sections.repos.slice(0, 5),
          ...sections.hackernews.slice(0, 5),
          ...sections.papers.slice(0, 4),
          ...sections.news.slice(0, 4),
        ].map((it) => ({
          id: it.id,
          source: it.source,
          title: it.title,
          metric: it.metricLabel,
          summary: it.zhSummary || truncateText(it.description, 100),
        })),
        recentMemoryInsights: (history?.recentInsights || []).slice(0, 5),
      };

      synthesis = await llm.callJson({
        stage: "stage4_executive_synthesis",
        tier: "strong",
        temperature: 0.3,
        timeoutMs: 120000,
        system: [
          "你是首席 AI 技术情报分析师，专攻 Agent 记忆架构、上下文工程与长程智能体系统。",
          "请基于今日精读卡片、全领域条目和近 7 天历史记忆观察，生成高信息密度的日报总览。",
          "必须只输出合法 JSON：",
          "{",
          '  "headline": "一句话概括今日 AI 与 Agent 领域最核心动态（不超过 34 字）",',
          '  "executive_summary": ["全领域核心动态要点 1", "要点 2", "要点 3", "要点 4"],',
          '  "memory_insight": "针对今日『Agent 记忆架构 / 上下文工程』的 2-4 句深度研究观察：归纳机制演进主线，并在有历史记录时点出相比近期的延续或转向。"',
          "}",
        ].join("\n"),
        user: `日期：${date}\n\n【今日 Top 精读】\n${JSON.stringify(deepDigestPayload)}\n\n【全板块概览与近期历史观察】\n${JSON.stringify(broadPayload)}`,
      });
      stageStatus.executiveSynthesis = "ok";
    } catch (err) {
      stageStatus.executiveSynthesis = "failed";
      const safeMsg = sanitizeErrorMessage(err);
      errors.push(`stage4: ${safeMsg}`);
      console.warn(`[warn] LLM Stage 4 (synthesis) failed: ${safeMsg}`);
    }
  }

  const anySuccess = Object.values(stageStatus).some((s) => s === "ok" || s === "partial");
  if (!anySuccess) {
    return {
      enabled: false,
      model: llm.fastModel,
      strongModel: llm.strongModel,
      stats: {
        fastModel: llm.fastModel,
        strongModel: llm.strongModel,
        dualModel: llm.fastModel !== llm.strongModel,
        callsUsed: llm.usedCalls,
        maxCalls: llm.maxCalls,
        clusterMergedCount,
        stages: stageStatus,
        errors,
      },
    };
  }

  const memoryPicks = enrichedCards
    .filter((c) => c.role === "memory")
    .map(({ item, deepRead }) => ({
      id: item.id,
      title: deepRead.title || item.title,
      originalTitle: item.title,
      url: item.url,
      source: item.source,
      metricLabel: item.metricLabel,
      tags: item.tags || [],
      architecture_takeaway: deepRead.takeaway || deepRead.mechanism || item.zhSummary || item.description,
      deepRead,
    }));

  const highlights = enrichedCards
    .filter((c) => c.role !== "memory")
    .map(({ item, deepRead }) => ({
      id: item.id,
      title: deepRead.title || item.title,
      originalTitle: item.title,
      url: item.url,
      source: item.source,
      metricLabel: item.metricLabel,
      why_it_matters: deepRead.takeaway || deepRead.mechanism || item.zhSummary || item.description,
      deepRead,
    }));

  return {
    enabled: true,
    model: llm.fastModel === llm.strongModel ? llm.fastModel : `${llm.fastModel} + ${llm.strongModel}`,
    fastModel: llm.fastModel,
    strongModel: llm.strongModel,
    headline: asText(synthesis?.headline),
    executive_summary: Array.isArray(synthesis?.executive_summary)
      ? synthesis.executive_summary.map((s) => asText(s)).filter(Boolean)
      : [],
    memory_insight: asText(synthesis?.memory_insight),
    memory_picks: memoryPicks,
    highlights,
    stats: {
      fastModel: llm.fastModel,
      strongModel: llm.strongModel,
      dualModel: llm.fastModel !== llm.strongModel,
      callsUsed: llm.usedCalls,
      maxCalls: llm.maxCalls,
      clusterMergedCount,
      enrichedCount: enrichedCards.length,
      stages: stageStatus,
      errors,
    },
  };
}
