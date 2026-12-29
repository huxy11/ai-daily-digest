# AI Daily Digest

全自动每日 AI 技术情报聚合、深度精读与归档系统（重点强化 **Agent & 记忆架构 / 上下文工程** 研究方向），零 npm 依赖（Node.js 22 原生运行），由 **GitHub Actions** 每天北京时间 **08:00** 自动运行并发布到 **GitHub Pages** 与 **RSS Feed**（`docs/feed.xml`）。

## 核心特性（v3 管线）

- **可控预算 4 阶段双模型 LLM 管线**（默认单日约 **12 次**调用，代码层硬熔断上限 `LLM_MAX_CALLS ≤ 24`）：
  1. **Batch 话题聚类去重 + 初筛排序（1 次 · 快模型）**：合并同板块刷屏讨论（如 HN 多条同事件帖），筛选 Top K 进入精读；
  2. **全量中文摘要（≤ 2 次 · 快模型）**：分批覆盖 100% 收录条目的中文技术要点；
  3. **Top K 深度精读富化（≤ 8 次 · 强模型）**：自动免费抓取博客正文（`head-middle-tail` 采样）、HN 高赞评论、GitHub README、arXiv 完整摘要，并结合**本地零依赖 BM25 历史检索**回溯近 30 天归档，输出结构化精读卡片（背景 / 核心机制 / 启示 / 历史演进 / 社区声音）；
  4. **全局综述与纵向记忆观察（1 次 · 强模型）**：串联近 7 天记忆观察，输出跨周演进洞察。
- **跨天去重 & URL 归一化**：剥离 `utm_*` 等追踪参数、统一 arXiv / HF Papers ID，过滤近 14 天已收录的重复项目（新 Release 或爆发性增长自动豁免）。
- **多通道输出**：GitHub Pages 静态卡片页、Markdown 每日归档（`archive/`）、RSS 2.0 订阅源（`docs/feed.xml`）及可选 Webhook 推送（飞书 / 企业微信 / Discord / 通用 Webhook）。

## 抓取信源

### 🧠 Agent & 记忆架构专属板块
- **arXiv 定向论文检索**：`cs.AI` / `cs.CL` / `cs.MA` / `cs.LG` 下关于 `agent memory`、`episodic / long-term / hierarchical / working memory`、`memory consolidation`、`context engineering / compression` 的最新预印本
- **GitHub 定向开源追踪**：近期新创建及持续活跃的 Agent 记忆架构、上下文管理与图检索开源项目
- **标杆仓库 Release 监控**：Letta (MemGPT)、Mem0、Graphiti、LangMem 等核心仓库的 GitHub Releases Atom
- **Hacker News 定向深挖 & 跨板块吸纳**：低门槛捞取高相关度讨论，并自动吸纳 GitHub Trending、HF Papers、Reddit、工程博客中的记忆高相关条目

### 🌐 全领域 AI 概览
- **GitHub Trending & Rising AI Repos**：每日实时 GitHub Trending AI 项目 + 近 14 天新创建高 Star AI / LLM / Agent / MCP 仓库
- **社区热议**：Hacker News 近 36 小时高分 AI 讨论 + Reddit (`r/LocalLLaMA`、`r/MachineLearning`)
- **Hugging Face Daily Papers**：每日高赞前沿论文
- **官方博客与核心 Infra Releases**：OpenAI、Google DeepMind、Anthropic Engineering & Research、Hugging Face、vLLM Blog、Lilian Weng、Eugene Yan、Simon Willison，以及 vLLM / SGLang Releases

## 配置 AI 总结（支持 Vercel AI Gateway & 双模型）

在 GitHub 仓库的 **Settings → Secrets and variables → Actions → Secrets / Variables** 配置：

| 名称 | 类型 | 必填 | 说明 / 示例 |
| :--- | :--- | :--- | :--- |
| `LLM_API_KEY`（或 `VERCEL_API_GATEWAY_KEY`） | Secret | 是 | Vercel AI Gateway Key（`vck_...`）或任意 OpenAI 兼容 Key |
| `LLM_BASE_URL` | Variable / Secret | 否 | Vercel AI Gateway 为 `https://ai-gateway.vercel.sh/v1`（使用 `vck_` Key 时自动默认该地址）；否则默认 OpenAI |
| `LLM_MODEL` | Variable / Secret | 否 | 快/省模型（用于 Stage 1–2），Vercel Gateway 默认 `deepseek/deepseek-v4-flash` |
| `LLM_STRONG_MODEL` | Variable / Secret | 否 | 强模型（用于 Stage 3–4 精读与综述，如 `google/gemini-3.1-pro-preview`）；不配置则自动复用 `LLM_MODEL` |
| `LLM_MAX_CALLS` | Variable | 否 | 单日 LLM 调用硬上限（默认 `20`，最大不超过 `24`） |
| `LLM_ENRICH_TOP_K` | Variable | 否 | 每日深度精读条数（默认 `8`，最大 `12`） |
| `WEBHOOK_URL` | Secret | 否 | 可选推送地址（自动识别飞书 / 企业微信 / Discord / 通用 Webhook） |
| `WEBHOOK_TYPE` | Variable | 否 | 可选强制指定 `feishu` / `wecom` / `discord` / `generic`（默认 `auto`） |

不配置 Key 时会自动降级为纯规则聚合模式正常运行。

## 本地调试与测试

本地运行会自动加载仓库根目录的 `.env.local`（已被 `.gitignore` 忽略）：

```bash
# 运行单元与集成测试（零外部依赖）
node --test tests/pipeline.test.mjs

# 演练模式（不写盘，查看抓取与 LLM 管线结果）
node scripts/generate.mjs --dry-run

# 无 LLM 纯规则模式输出到临时目录
node scripts/generate.mjs --no-llm --out-dir /tmp/digest-preview
```

## 手动触发
进入仓库 **Actions → Daily AI Digest → Run workflow** 或执行 `gh workflow run daily-digest.yml` 即可立即更新。
