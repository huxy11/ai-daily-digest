# AI Daily Digest

全自动每日 AI 技术情报聚合与归档（重点强化 **Agent & 记忆架构 / 上下文工程** 研究方向），由 **GitHub Actions** 每天北京时间 **08:00** 自动运行并发布到 **GitHub Pages**。

## 抓取信源

### 🧠 Agent & 记忆架构专属板块
- **arXiv 定向论文检索**：`cs.AI` / `cs.CL` / `cs.MA` / `cs.LG` 下关于 `agent memory`、`episodic / long-term / hierarchical / working memory`、`memory consolidation`、`context engineering / compression` 的最新预印本
- **GitHub 定向开源追踪**：近期新创建及持续活跃的 Agent 记忆架构、上下文管理与图检索开源项目（如 MemGPT/Letta、Mem0、GraphRAG、Context Compression 等生态）
- **Hacker News 定向深挖**：低分但高相关度的 Agent Memory & Context Engineering 深度技术讨论
- **跨板块自动吸纳**：自动识别并将 GitHub Trending、HF Daily Papers、工程博客中的记忆高相关内容归入专项

### 🌐 全领域 AI 概览
- **GitHub Trending & Rising AI Repos**：每日实时 GitHub Trending AI 项目 + 近 14 天新创建高 Star AI / LLM / Agent / MCP 仓库
- **Hacker News**：近 36 小时高分 AI / 大模型技术讨论
- **Hugging Face Daily Papers**：每日高赞前沿论文
- **官方与工程博客 RSS**：OpenAI、Google DeepMind、Anthropic Engineering & Research、Hugging Face、Lilian Weng、Eugene Yan、Simon Willison

## 开启 AI 中文总结（通用 OpenAI 兼容接口）

在 GitHub 仓库的 **Settings → Secrets and variables → Actions → Secrets / Variables** 配置：

| 名称 | 必填 | 示例 |
| :--- | :--- | :--- |
| `LLM_API_KEY` | 是 | `sk-xxxx` |
| `LLM_BASE_URL` | 否（默认 OpenAI） | DeepSeek / OpenRouter / Gemini OpenAI 兼容地址 |
| `LLM_MODEL` | 否（默认 `gpt-4o-mini`） | `deepseek-chat` / `gpt-4o-mini` / `gemini-4-neon` |

不配置 `LLM_API_KEY` 时也会自动降级为纯规则聚合模式正常运行。

## 手动触发
进入仓库 **Actions → Daily AI Digest → Run workflow** 或执行 `gh workflow run daily-digest.yml` 即可立即更新。
