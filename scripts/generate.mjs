#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { loadLocalEnv, resolveRuntimeConfig } from "./lib/env.mjs";
import { filterCrossDayDuplicates, loadRecentHistory } from "./lib/history.mjs";
import { runLlmPipeline } from "./lib/llm.mjs";
import { buildMarkdown, buildRssFeed, sendWebhookNotification } from "./lib/output.mjs";
import {
  buildAgentMemorySection,
  dedupeSameDayItems,
  fetchArxivAgentMemory,
  fetchBlogFeeds,
  fetchGitHubAgentMemoryRepos,
  fetchGitHubRepos,
  fetchHackerNews,
  fetchHackerNewsMemory,
  fetchHuggingFacePapers,
  fetchRedditAI,
} from "./lib/sources.mjs";
import { getBeijingDate, getBeijingTimestamp } from "./lib/utils.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

function parseCliArgs(argv = process.argv.slice(2)) {
  const args = { dryRun: false, outDir: "", noLlm: false, dateOverride: "", allowEmpty: false };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === "--dry-run") args.dryRun = true;
    else if (tok === "--no-llm") args.noLlm = true;
    else if (tok === "--allow-empty") args.allowEmpty = true;
    else if (tok === "--out-dir" && argv[i + 1]) args.outDir = path.resolve(argv[++i]);
    else if (tok === "--date" && argv[i + 1]) args.dateOverride = argv[++i];
  }
  return args;
}

function assignIds(list, prefix) {
  return list.map((item, idx) => ({ ...item, id: `${prefix}-${idx + 1}` }));
}

async function main() {
  const cli = parseCliArgs();
  const loadedEnv = loadLocalEnv(ROOT);
  const config = resolveRuntimeConfig(process.env);
  if (cli.noLlm) {
    config.llm.enabled = false;
  }

  const readDataDir = path.join(ROOT, "docs", "data");
  const outRoot = cli.outDir || ROOT;
  const outDocsDir = path.join(outRoot, "docs");
  const outDataDir = path.join(outDocsDir, "data");
  const outArchiveDir = path.join(outRoot, "archive");

  const today = cli.dateOverride || getBeijingDate(0);
  console.log(
    `[digest] Generating AI Daily Digest v3 (Route A) for ${today}` +
      (loadedEnv.length ? ` [env: ${loadedEnv.join(", ")}]` : "") +
      (cli.dryRun ? " [DRY-RUN]" : "")
  );

  // 1. Load local history for cross-day dedup & BM25 history search
  const history = loadRecentHistory(readDataDir, {
    today,
    lookbackDays: config.history.lookbackDays,
    dedupDays: config.history.crossDayDedupDays,
  });
  console.log(
    `[history] Loaded ${history.entries.length} past items across ${history.loadedDates.length} day(s) for cross-day dedup & BM25.`
  );

  // 2. Fetch all sources concurrently
  const [
    arxivMemRes,
    ghMemRes,
    hnMemRes,
    reposRes,
    hnRes,
    redditRes,
    papersRes,
    newsRes,
  ] = await Promise.allSettled([
    fetchArxivAgentMemory(),
    fetchGitHubAgentMemoryRepos(),
    fetchHackerNewsMemory(),
    fetchGitHubRepos(),
    fetchHackerNews(),
    fetchRedditAI(),
    fetchHuggingFacePapers(),
    fetchBlogFeeds(),
  ]);

  for (const [name, res] of [
    ["arXiv-AgentMemory", arxivMemRes],
    ["GitHub-AgentMemory", ghMemRes],
    ["HN-AgentMemory", hnMemRes],
    ["GitHub-Trending&Rising", reposRes],
    ["HackerNews", hnRes],
    ["Reddit-AI", redditRes],
    ["HFPapers", papersRes],
    ["RSS&Releases", newsRes],
  ]) {
    if (res.status === "rejected") {
      console.warn(`[warn] ${name} fetch failed: ${res.reason?.message || res.reason}`);
    } else {
      console.log(`[ok] ${name}: ${res.value.length} items`);
    }
  }

  const rawRepos = reposRes.status === "fulfilled" ? reposRes.value : [];
  const rawHn = hnRes.status === "fulfilled" ? hnRes.value : [];
  const rawReddit = redditRes.status === "fulfilled" ? redditRes.value : [];
  const rawPapers = papersRes.status === "fulfilled" ? papersRes.value : [];
  const rawNews = newsRes.status === "fulfilled" ? newsRes.value : [];

  // Combine HN + Reddit into community discussions, deduping same-day URLs
  const rawDiscussions = dedupeSameDayItems([...rawHn, ...rawReddit]).slice(0, 18);

  // 3. Apply cross-day deduplication per section
  let dedupedCrossDay = 0;
  const dedupSection = (items, minKeep = 3) => {
    const { kept, skipped } = filterCrossDayDuplicates(items, history, {
      today,
      minKeepIfNonEmpty: minKeep,
    });
    dedupedCrossDay += skipped.length;
    return kept;
  };

  const generalSectionsRaw = {
    repos: dedupSection(rawRepos, 4),
    hackernews: dedupSection(rawDiscussions, 4),
    papers: dedupSection(rawPapers, 4),
    news: dedupSection(rawNews, 4),
  };

  for (const key of ["papers", "news"]) {
    generalSectionsRaw[key].sort(
      (a, b) =>
        (b.memoryScore >= 4 ? 1 : 0) - (a.memoryScore >= 4 ? 1 : 0) ||
        (b.metric || 0) - (a.metric || 0)
    );
  }

  const rawAgentMemory = buildAgentMemorySection({
    arxivPapers: arxivMemRes.status === "fulfilled" ? arxivMemRes.value : [],
    ghMemoryRepos: ghMemRes.status === "fulfilled" ? ghMemRes.value : [],
    hnMemory: hnMemRes.status === "fulfilled" ? hnMemRes.value : [],
    generalSections: {
      repos: rawRepos,
      hackernews: rawDiscussions,
      papers: rawPapers,
      news: rawNews,
    },
  });
  const dedupedAgentMemory = dedupSection(rawAgentMemory, 4);

  if (dedupedCrossDay > 0) {
    console.log(`[history] Cross-day dedup filtered ${dedupedCrossDay} recently covered item(s).`);
  }

  // Assign stable section IDs before LLM pipeline
  const sections = {
    agentMemory: assignIds(dedupedAgentMemory, "mem"),
    repos: assignIds(generalSectionsRaw.repos, "gh"),
    hackernews: assignIds(generalSectionsRaw.hackernews, "hn"),
    papers: assignIds(generalSectionsRaw.papers, "hf"),
    news: assignIds(generalSectionsRaw.news, "news"),
  };

  // 4. Run hard-budgeted 4-stage dual-model LLM pipeline
  let llmResult = null;
  if (!config.llm.enabled) {
    console.log(
      "[llm] No LLM_API_KEY / VERCEL_API_GATEWAY_KEY configured; running rule-based fallback."
    );
  } else {
    console.log(
      `[llm] Running 4-stage pipeline | fast=${config.llm.fastModel} | strong=${config.llm.strongModel} | maxCalls=${config.llm.maxCalls} | topK=${config.llm.enrichTopK}`
    );
    try {
      llmResult = await runLlmPipeline({
        date: today,
        sections,
        history,
        llmConfig: config.llm,
      });
      if (llmResult?.stats) {
        console.log(
          `[llm] Completed: ${llmResult.stats.callsUsed}/${llmResult.stats.maxCalls} calls used, ` +
            `${llmResult.stats.enrichedCount || 0} deep-read cards, ` +
            `${llmResult.stats.clusterMergedCount || 0} topic duplicates merged.`
        );
      }
    } catch (err) {
      console.warn(`[warn] LLM pipeline failed, falling back: ${err.message}`);
    }
  }

  // Strip internal large fields (`fullAbstract`, `fullExcerpt`) before persisting JSON
  for (const list of Object.values(sections)) {
    for (const item of list) {
      delete item.fullAbstract;
      delete item.fullExcerpt;
    }
  }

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
    schemaVersion: 3,
    date: today,
    generatedAt: getBeijingTimestamp(),
    stats: {
      total,
      agentMemory: sections.agentMemory.length,
      repos: sections.repos.length,
      hackernews: sections.hackernews.length,
      papers: sections.papers.length,
      news: sections.news.length,
      dedupedCrossDay,
      clusterMerged: llmResult?.stats?.clusterMergedCount || 0,
    },
    llm: {
      enabled: Boolean(llmResult?.enabled),
      model: llmResult?.model || "",
      fastModel: llmResult?.fastModel || "",
      strongModel: llmResult?.strongModel || "",
      headline: llmResult?.headline || fallbackHeadline,
      executive_summary: llmResult?.executive_summary || [],
      memory_insight: llmResult?.memory_insight || "",
      memory_picks: llmResult?.memory_picks || [],
      highlights: llmResult?.highlights || [],
      stats: llmResult?.stats || null,
    },
    sections,
  };

  if (cli.dryRun) {
    console.log(
      `[dry-run] Digest ready (${total} items, llm=${digest.llm.enabled}, calls=${digest.llm.stats?.callsUsed || 0}). No files written.`
    );
    return;
  }

  if (total === 0 && !cli.allowEmpty) {
    throw new Error("All sources returned 0 items; aborting write to avoid overwriting latest.json with an empty digest.");
  }

  fs.mkdirSync(outDataDir, { recursive: true });
  fs.mkdirSync(outArchiveDir, { recursive: true });

  fs.writeFileSync(path.join(outDataDir, `${today}.json`), JSON.stringify(digest, null, 2) + "\n");
  fs.writeFileSync(path.join(outDataDir, "latest.json"), JSON.stringify(digest, null, 2) + "\n");
  fs.writeFileSync(path.join(outArchiveDir, `${today}.md`), buildMarkdown(digest));

  // Rebuild index.json & docs/feed.xml from all YYYY-MM-DD.json files in outDataDir
  const dateFiles = fs
    .readdirSync(outDataDir)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .sort()
    .reverse()
    .slice(0, 365);

  const parsedDigests = [];
  const index = [];
  for (const file of dateFiles) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(outDataDir, file), "utf8"));
      if (parsedDigests.length < 14) parsedDigests.push(parsed);
      index.push({
        date: parsed.date,
        total: parsed.stats?.total || 0,
        agentMemory: parsed.stats?.agentMemory || 0,
        headline: parsed.llm?.headline || "",
        llmEnabled: Boolean(parsed.llm?.enabled),
      });
    } catch {
      // Skip malformed archive files
    }
  }

  fs.writeFileSync(path.join(outDataDir, "index.json"), JSON.stringify(index, null, 2) + "\n");
  fs.writeFileSync(
    path.join(outDocsDir, "feed.xml"),
    buildRssFeed(parsedDigests, { siteUrl: config.siteUrl })
  );

  await sendWebhookNotification(digest, config.webhook, { siteUrl: config.siteUrl });

  console.log(
    `[done] Saved ${path.relative(outRoot, path.join(outDataDir, `${today}.json`))} ` +
      `(${total} items, ${sections.agentMemory.length} Agent & Memory), updated index.json & docs/feed.xml`
  );
}

main().catch((err) => {
  console.error("[fatal]", err);
  process.exit(1);
});
