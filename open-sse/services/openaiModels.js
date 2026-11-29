import codex from "../providers/registry/codex.js";
import openai from "../providers/registry/openai.js";
import { OPENAI_MODEL_DISCOVERY, OPENAI_NON_CHAT_MODEL_RE } from "../config/runtimeConfig.js";
import { rememberDiscoveredModels } from "../config/providerModels.js";
import { refreshProviderCredentials } from "./oauthCredentialManager.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
const catalogs = new Map();
const pending = new Map();
export function parseOpenAIModels(provider, data) {
  const rows = provider === "codex" ? data?.models : data?.data;
  if (!Array.isArray(rows)) throw Error("Invalid model catalog");
  const models = new Map();
  for (const row of rows) {
    const id = provider === "codex" ? row?.slug || row?.id : row?.id;
    if (typeof id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:/[\]-]*$/.test(id)
      || row.supported_in_api === false || row.hidden === true || OPENAI_NON_CHAT_MODEL_RE.test(id)) continue;
    const model = { id, name: row.display_name || row.name || id, kind: "llm" };
    if (provider === "codex") {
      if (typeof row.use_responses_lite === "boolean") model.responsesLite = row.use_responses_lite;
      const levels = Array.isArray(row.supported_reasoning_levels) ? row.supported_reasoning_levels.map(level => level?.effort)
        .filter(level => ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].includes(level)) : [];
      if (levels.length) model.thinkingLevels = [...new Set(levels)];
      model.capabilities = {};
      if (Number.isFinite(row.context_window) && row.context_window > 0) model.capabilities.contextWindow = row.context_window;
      if (Array.isArray(row.input_modalities)) model.capabilities.vision = row.input_modalities.includes("image");
      if (levels.length) model.capabilities.reasoning = true;
    }
    models.set(id, model);
  }
  return [...models.values()];
}
export async function resolveOpenAIModels(provider, credentials, options = {}) {
  const config = provider === "codex" ? codex : provider === "openai" ? openai : null;
  let token = provider === "codex" ? credentials?.accessToken : credentials?.apiKey;
  if (!config || !token) return { models: [], warning: "Model discovery credentials are missing." };
  const key = provider + ":" + (credentials.connectionId || credentials.id || token);
  const cached = catalogs.get(key);
  if (cached?.expiresAt > Date.now()) return cached.result;
  if (pending.has(key)) return pending.get(key);
  const task = (async () => {
    try {
      const accountId = credentials.providerSpecificData?.workspaceId || credentials.providerSpecificData?.chatgptAccountId || credentials.providerSpecificData?.accountId;
      const request = () => (options.fetchFn || proxyAwareFetch)(config.transport.modelsUrl, {
        headers: { ...config.transport.headers, Accept: "application/json", Authorization: "Bearer " + token,
          ...(provider === "codex" && accountId ? { "ChatGPT-Account-ID": accountId } : {}),
        }, signal: AbortSignal.timeout(OPENAI_MODEL_DISCOVERY.timeoutMs),
      }, options.proxyOptions);
      let response = await request();
      if (provider === "codex" && [401, 403].includes(response.status) && credentials.refreshToken && options.onCredentialsRefreshed) {
        const refreshed = await refreshProviderCredentials(provider, credentials, options.log || console);
        if (refreshed?.accessToken) {
          await options.onCredentialsRefreshed?.(refreshed);
          Object.assign(credentials, refreshed);
          token = refreshed.accessToken;
          response = await request();
        }
      }
      if (!response.ok) throw Error("Model catalog HTTP " + response.status);
      const models = parseOpenAIModels(provider, await response.json());
      if (!models.length) throw Error("Model catalog contains no chat models");
      rememberDiscoveredModels(provider, models);
      const result = { models };
      catalogs.set(key, { result, expiresAt: Date.now() + OPENAI_MODEL_DISCOVERY.ttlMs });
      return result;
    } catch (error) {
      const result = { models: cached?.result.models || [], warning: "Model discovery failed: " + error.message };
      catalogs.set(key, { result, expiresAt: Date.now() + OPENAI_MODEL_DISCOVERY.ttlMs });
      return result;
    } finally { pending.delete(key); }
  })();
  pending.set(key, task);
  return task;
}
