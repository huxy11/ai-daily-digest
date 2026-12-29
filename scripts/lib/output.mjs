import { escapeXml, fetchWithTimeout, sanitizeErrorMessage, sanitizeHttpUrl, stripXmlIllegalChars, truncateText } from "./utils.mjs";

function formatDeepReadMarkdown(pick) {
  const dr = pick.deepRead;
  const lines = [`### [${pick.title}](${pick.url}) \`${pick.metricLabel || pick.source}\``];
  if (dr) {
    if (dr.background) lines.push(`- **背景**：${dr.background}`);
    if (dr.mechanism) lines.push(`- **核心机制**：${dr.mechanism}`);
    if (dr.takeaway) lines.push(`- **启示**：${dr.takeaway}`);
    if (dr.history_connection) lines.push(`- **历史演进**：${dr.history_connection}`);
    if (dr.community_pulse) lines.push(`- **社区声音**：${dr.community_pulse}`);
    if (dr.historyRefs?.length) {
      const refs = dr.historyRefs.map((r) => `[${r.date} · ${r.title}](${r.url})`).join(" / ");
      lines.push(`- **关联归档**：${refs}`);
    }
  } else {
    const fallback = pick.architecture_takeaway || pick.why_it_matters || "";
    if (fallback) lines.push(`- ${fallback}`);
  }
  lines.push("");
  return lines;
}

export function buildMarkdown(digest) {
  const metaParts = [
    `生成时间：${digest.generatedAt} (UTC+8)`,
    `共收录 ${digest.stats.total} 条动态（其中 Agent & 记忆架构专项 ${digest.stats.agentMemory || 0} 条）`,
  ];
  if (digest.stats.dedupedCrossDay) {
    metaParts.push(`跨天去重 ${digest.stats.dedupedCrossDay} 条`);
  }
  if (digest.stats.clusterMerged) {
    metaParts.push(`话题合并 ${digest.stats.clusterMerged} 条`);
  }
  if (digest.llm?.enabled) {
    const calls = digest.llm.stats?.callsUsed ? ` · ${digest.llm.stats.callsUsed} 次调用` : "";
    metaParts.push(`模型：${digest.llm.model}${calls}`);
  }

  const lines = [`# AI Daily Digest · ${digest.date}`, "", `> ${metaParts.join(" · ")}`, ""];

  if (digest.llm?.headline) {
    lines.push(`**今日焦点**：${digest.llm.headline}`, "");
  }

  if (digest.llm?.executive_summary?.length) {
    lines.push("## 今日全领域速览", "");
    for (const bullet of digest.llm.executive_summary) {
      lines.push(`- ${bullet}`);
    }
    lines.push("");
  }

  if (digest.llm?.memory_insight || digest.llm?.memory_picks?.length) {
    lines.push("## 🧠 Agent 记忆架构深度精读与研究观察", "");
    if (digest.llm.memory_insight) {
      lines.push(`> ${digest.llm.memory_insight}`, "");
    }
    for (const pick of digest.llm.memory_picks || []) {
      lines.push(...formatDeepReadMarkdown(pick));
    }
  }

  if (digest.llm?.highlights?.length) {
    lines.push("## 🔥 全领域重磅精读", "");
    for (const h of digest.llm.highlights) {
      lines.push(...formatDeepReadMarkdown(h));
    }
  }

  const addSection = (heading, items) => {
    if (!items?.length) return;
    lines.push(`## ${heading}`, "");
    for (const it of items) {
      const tagStr = it.tags?.length ? ` [${it.tags.join(" / ")}]` : "";
      const scoreStr = Number.isFinite(it.aiScore) ? ` ★${it.aiScore}` : "";
      const recurringStr = it.recurring ? ` (续热)` : "";
      const zh = it.zhSummary ? ` — ${it.zhSummary}` : it.description ? ` — ${it.description}` : "";
      lines.push(`- [${it.title}](${it.url}) \`${it.metricLabel}\`${scoreStr}${tagStr}${recurringStr}${zh}`);
      if (it.relatedItems?.length) {
        const topic = it.clusterTopic ? `「${it.clusterTopic}」` : "同话题";
        const links = it.relatedItems
          .map((r) => `[${truncateText(r.title, 60)}](${r.hnUrl || r.url})`)
          .join("；");
        lines.push(`  - ↳ ${topic}关联讨论 (+${it.relatedItems.length})：${links}`);
      }
    }
    lines.push("");
  };

  addSection("🧠 Agent & 记忆架构专项 (arXiv / GitHub / Releases / HN)", digest.sections.agentMemory);
  addSection("热门开源 Repo (GitHub Trending & Rising)", digest.sections.repos);
  addSection("社区热议 (Hacker News / Reddit)", digest.sections.hackernews);
  addSection("前沿论文 (Hugging Face Papers)", digest.sections.papers);
  addSection("官方博客、工程资讯与核心 Release", digest.sections.news);

  return lines.join("\n");
}

/**
 * Build RSS 2.0 XML feed from recent daily digests (latest 14 days) for docs/feed.xml.
 */
export function buildRssFeed(digests, { siteUrl = "https://huxy11.github.io/ai-daily-digest" } = {}) {
  const cleanSite = siteUrl.replace(/\/+$/, "");
  const latest = (digests || []).slice(0, 14);
  const lastBuildDate = new Date().toUTCString();

  const itemsXml = latest
    .map((d) => {
      const link = `${cleanSite}/?date=${encodeURIComponent(d.date)}`;
      const title = `${d.date} · ${d.llm?.headline || "AI Daily Digest"}`;
      const pubDate = new Date(`${d.date}T00:00:00Z`).toUTCString();

      const descParts = [];
      if (d.llm?.executive_summary?.length) {
        descParts.push(
          "<h3>今日速览</h3><ul>" +
            d.llm.executive_summary.map((b) => `<li>${escapeXml(b)}</li>`).join("") +
            "</ul>"
        );
      }
      if (d.llm?.memory_insight) {
        descParts.push(`<h3>Agent 记忆架构观察</h3><p>${escapeXml(d.llm.memory_insight)}</p>`);
      }
      const allPicks = [...(d.llm?.memory_picks || []), ...(d.llm?.highlights || [])];
      if (allPicks.length) {
        descParts.push(
          "<h3>精选精读</h3><ul>" +
            allPicks
              .map((p) => {
                const safeLink = sanitizeHttpUrl(p.url);
                const label = escapeXml(p.title);
                const titleHtml = safeLink
                  ? `<a href="${escapeXml(safeLink)}">${label}</a>`
                  : label;
                return `<li>${titleHtml} — ${escapeXml(
                  p.architecture_takeaway || p.why_it_matters || ""
                )}</li>`;
              })
              .join("") +
            "</ul>"
        );
      }
      if (descParts.length === 0) {
        descParts.push(`<p>共收录 ${d.stats?.total || 0} 条 AI 与 Agent 记忆架构动态。</p>`);
      }

      const cdataBody = stripXmlIllegalChars(descParts.join("\n")).replaceAll(
        "]]>",
        "]]]]><![CDATA[>"
      );

      return [
        "    <item>",
        `      <title>${escapeXml(title)}</title>`,
        `      <link>${escapeXml(link)}</link>`,
        `      <guid isPermaLink="true">${escapeXml(link)}</guid>`,
        `      <pubDate>${pubDate}</pubDate>`,
        `      <description><![CDATA[${cdataBody}]]></description>`,
        "    </item>",
      ].join("\n");
    })
    .join("\n");

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">',
    "  <channel>",
    "    <title>AI Daily Digest · Agent 记忆架构 &amp; 每日 AI 情报</title>",
    `    <link>${escapeXml(cleanSite)}/</link>`,
    `    <atom:link href="${escapeXml(cleanSite)}/feed.xml" rel="self" type="application/rss+xml" />`,
    "    <description>每日 AI 技术情报聚合与 Agent 记忆架构深度精读</description>",
    "    <language>zh-CN</language>",
    `    <lastBuildDate>${lastBuildDate}</lastBuildDate>`,
    itemsXml,
    "  </channel>",
    "</rss>",
    "",
  ].join("\n");
}

function detectWebhookType(url, configuredType = "auto") {
  if (configuredType && configuredType !== "auto") return configuredType;
  if (/open\.(feishu\.cn|larksuite\.com)/i.test(url)) return "feishu";
  if (/qyapi\.weixin\.qq\.com/i.test(url)) return "wecom";
  if (/discord(app)?\.com\/api\/webhooks/i.test(url)) return "discord";
  return "generic";
}

export function buildWebhookPayload(digest, { url, type = "auto", siteUrl }) {
  const resolvedType = detectWebhookType(url, type);
  const pageUrl = `${siteUrl.replace(/\/+$/, "")}/?date=${encodeURIComponent(digest.date)}`;
  const headline = digest.llm?.headline || `${digest.date} AI Daily Digest`;
  const bullets = (digest.llm?.executive_summary || []).slice(0, 4);
  const memPicks = (digest.llm?.memory_picks || []).slice(0, 3);

  const mdLines = [
    `**${headline}**`,
    `共 ${digest.stats?.total || 0} 条（🧠 记忆专项 ${digest.stats?.agentMemory || 0} 条）`,
    "",
    ...bullets.map((b) => `• ${b}`),
  ];
  if (memPicks.length) {
    mdLines.push("", "**🧠 记忆架构精选**");
    for (const p of memPicks) {
      mdLines.push(`• [${p.title}](${p.url})`);
    }
  }
  mdLines.push("", `[查看完整日报 →](${pageUrl})`);
  const markdownText = mdLines.join("\n");

  if (resolvedType === "feishu") {
    return {
      msg_type: "interactive",
      card: {
        header: {
          title: { tag: "plain_text", content: `AI Daily Digest · ${digest.date}` },
          template: "indigo",
        },
        elements: [
          { tag: "markdown", content: markdownText },
        ],
      },
    };
  }

  if (resolvedType === "wecom") {
    return {
      msgtype: "markdown",
      markdown: {
        content: `### AI Daily Digest · ${digest.date}\n${markdownText}`,
      },
    };
  }

  if (resolvedType === "discord") {
    return {
      content: truncateText(`**AI Daily Digest · ${digest.date}**\n${markdownText}`, 1950),
    };
  }

  return {
    text: `AI Daily Digest · ${digest.date} — ${headline}\n${pageUrl}`,
    digest: {
      date: digest.date,
      headline,
      url: pageUrl,
      stats: digest.stats,
      executive_summary: bullets,
      memory_insight: digest.llm?.memory_insight || "",
      memory_picks: memPicks.map((p) => ({ title: p.title, url: p.url })),
    },
  };
}

/**
 * Optional Webhook push (Feishu / WeCom / Discord / Generic).
 * No-op when WEBHOOK_URL is unset; errors are logged and never fail the build.
 */
export async function sendWebhookNotification(
  digest,
  webhookConfig,
  { siteUrl, fetchImpl = fetchWithTimeout } = {}
) {
  if (!webhookConfig?.enabled || !webhookConfig.url) {
    return { sent: false, skipped: true };
  }

  try {
    const payload = buildWebhookPayload(digest, {
      url: webhookConfig.url,
      type: webhookConfig.type,
      siteUrl: siteUrl || "https://huxy11.github.io/ai-daily-digest",
    });
    await fetchImpl(
      webhookConfig.url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      12000
    );
    console.log(`[webhook] Notification delivered (${detectWebhookType(webhookConfig.url, webhookConfig.type)}).`);
    return { sent: true, skipped: false };
  } catch (err) {
    const safeMsg = sanitizeErrorMessage(err);
    console.warn(`[warn] Webhook notification failed (non-fatal): ${safeMsg}`);
    return { sent: false, skipped: false, error: safeMsg };
  }
}
