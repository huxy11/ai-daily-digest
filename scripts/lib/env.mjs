import fs from "node:fs";
import path from "node:path";

/**
 * Load .env.local (and .env) from repo root without overriding existing process.env vars.
 */
export function loadLocalEnv(rootDir, env = process.env) {
  const loadedFiles = [];
  for (const filename of [".env.local", ".env"]) {
    const filePath = path.join(rootDir, filename);
    if (!fs.existsSync(filePath)) continue;
    try {
      const content = fs.readFileSync(filePath, "utf8");
      for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const eqIdx = line.indexOf("=");
        if (eqIdx <= 0) continue;
        const key = line.slice(0, eqIdx).trim().replace(/^export\s+/, "");
        if (!key || env[key] !== undefined) continue;
        let value = line.slice(eqIdx + 1).trim();
        if (
          (value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))
        ) {
          value = value.slice(1, -1);
        }
        env[key] = value;
      }
      loadedFiles.push(filename);
    } catch (err) {
      console.warn(`[env] Failed to read ${filename}: ${err.message}`);
    }
  }
  return loadedFiles;
}

function clampInt(raw, fallback, min, max) {
  const n = Number.parseInt(String(raw ?? ""), 10);
  if (Number.isNaN(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export const HARD_LLM_CALL_LIMIT = 24;
export const VERCEL_GATEWAY_BASE_URL = "https://ai-gateway.vercel.sh/v1";

/**
 * Resolve runtime LLM & webhook configuration from environment variables.
 * Supports dual-model routing (fastModel + optional strongModel) and Vercel AI Gateway auto-detection.
 */
export function resolveRuntimeConfig(env = process.env) {
  const explicitKey = (env.LLM_API_KEY || "").trim();
  const vercelKey = (env.VERCEL_API_GATEWAY_KEY || "").trim();
  const apiKey = explicitKey || vercelKey;

  const isVercelGateway =
    Boolean((env.LLM_BASE_URL || "").includes("ai-gateway.vercel.sh")) ||
    (!explicitKey && Boolean(vercelKey)) ||
    apiKey.startsWith("vck_");

  const baseUrl = (
    env.LLM_BASE_URL ||
    (isVercelGateway ? VERCEL_GATEWAY_BASE_URL : "https://api.openai.com/v1")
  )
    .trim()
    .replace(/\/+$/, "");

  const defaultFastModel = isVercelGateway ? "deepseek/deepseek-v4-flash" : "gpt-4o-mini";
  const fastModel = (env.LLM_MODEL || "").trim() || defaultFastModel;
  const strongModel = (env.LLM_STRONG_MODEL || "").trim() || fastModel;

  // Hard cap strictly <= 24 calls/day (default 20)
  const maxCalls = clampInt(env.LLM_MAX_CALLS, 20, 1, HARD_LLM_CALL_LIMIT);
  const enrichTopK = clampInt(env.LLM_ENRICH_TOP_K, 8, 0, 12);
  const crossDayDedupDays = clampInt(env.CROSS_DAY_DEDUP_DAYS, 14, 0, 60);
  const historyLookbackDays = clampInt(env.HISTORY_LOOKBACK_DAYS, 30, 1, 90);
  const siteUrl = (env.SITE_URL || "https://huxy11.github.io/ai-daily-digest").replace(/\/+$/, "");

  const webhookUrl = (env.WEBHOOK_URL || "").trim();
  const webhookType = (env.WEBHOOK_TYPE || "auto").trim().toLowerCase();

  return {
    llm: {
      enabled: Boolean(apiKey),
      apiKey,
      baseUrl,
      isVercelGateway,
      fastModel,
      strongModel,
      dualModel: fastModel !== strongModel,
      maxCalls,
      enrichTopK,
    },
    history: {
      crossDayDedupDays,
      lookbackDays: historyLookbackDays,
    },
    siteUrl,
    webhook: {
      enabled: Boolean(webhookUrl),
      url: webhookUrl,
      type: webhookType,
    },
  };
}
