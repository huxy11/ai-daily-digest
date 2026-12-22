# AI Daily Digest

全自动每日 AI 技术情报聚合与归档，由 **GitHub Actions** 每天北京时间 **08:00** 自动运行并发布到 **GitHub Pages**。

## 抓取信源
- **GitHub Rising AI Repos**：近 14 天新创建的高 Star AI / LLM / Agent / MCP 仓库
- **Hacker News**：近 36 小时高分 AI / 大模型技术讨论
- **Hugging Face Daily Papers**：每日高赞前沿论文
- **官方博客 RSS**：OpenAI、Google DeepMind、Hugging Face、Simon Willison

## 开启 AI 中文总结（通用 OpenAI 兼容接口）

在 GitHub 仓库的 **Settings → Secrets and variables → Actions → Secrets** 添加：

| Secret 名称 | 必填 | 示例 |
| :--- | :--- | :--- |
| `LLM_API_KEY` | 是 | `sk-xxxx` |
| `LLM_BASE_URL` | 否（默认 OpenAI） | DeepSeek: `https://api.deepseek.com/v1` / OpenRouter: `https://openrouter.ai/api/v1` |
| `LLM_MODEL` | 否（默认 `gpt-4o-mini`） | DeepSeek: `deepseek-chat` / OpenAI: `gpt-4o-mini` |

不配置 `LLM_API_KEY` 时也会自动降级为纯规则聚合模式正常运行。

## 手动触发
进入仓库 **Actions → Daily AI Digest → Run workflow** 即可立即更新。
