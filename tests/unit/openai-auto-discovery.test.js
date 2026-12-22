import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
const db = vi.hoisted(() => ({ connections: [], disabled: {} }));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: async () => db.connections,
  getCombos: async () => [], getCustomModels: async () => [], getModelAliases: async () => ({}),
  getCachedProviderModels: async () => [], saveCachedProviderModels: async () => {},
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => db.disabled }));
vi.mock("@/sse/services/tokenRefresh", () => ({ updateProviderCredentials: vi.fn() }));
vi.mock("@/models", () => ({ getModelAliases: async () => ({}), setModelAlias: vi.fn(), getProviderConnections: async () => db.connections }));
vi.mock("../../open-sse/services/oauthCredentialManager.js", () => ({ refreshProviderCredentials: vi.fn(), shouldRefreshCredentials: vi.fn() }));
const catalog = { models: [{ slug: "gpt-6.2-sol", display_name: "GPT 6.2 Sol", supported_in_api: true,
  use_responses_lite: true, context_window: 500000, input_modalities: ["text", "image"],
  supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, { effort: "ultra" }],
}, { slug: "future-codex", supported_in_api: true, use_responses_lite: true },
{ slug: "internal-only", supported_in_api: false }] };
beforeEach(() => { vi.resetModules(); db.connections = []; db.disabled = {}; });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
async function setup(provider = "codex", data = catalog, extra = {}) {
  db.connections = [{ id: "account-1", provider, accessToken: "oauth-test", apiKey: "api-test", isActive: true, ...extra }];
  const mod = await import("../../src/sse/services/allowedModels.js");
  mod.invalidateAllowedModelsCache();
  const fetchMock = vi.fn(async (url) => {
    if (!String(url).includes(provider === "codex" ? "/codex/models" : "api.openai.com/v1/models")) throw Error("unexpected URL");
    return Response.json(data);
  });
  vi.spyOn(await import("../../open-sse/utils/proxyFetch.js"), "proxyAwareFetch").mockImplementation(fetchMock);
  return { ...mod, fetchMock };
}
describe("automatic OpenAI catalogs", () => {
  it("adds GPT-6.2 and future Codex IDs without a registry edit", async () => {
    const { buildModelsList, fetchMock } = await setup();
    const models = await buildModelsList(["llm"]);
    expect(models.find(m => m.id === "cx/gpt-6.2-sol")).toMatchObject({ context_length: 500000, thinking_levels: ["low", "high", "ultra"] });
    expect(models.some(m => m.id === "cx/future-codex")).toBe(true);
    const { getCapabilitiesForModel } = await import("../../open-sse/providers/capabilities.js");
    expect(getCapabilitiesForModel("codex", "gpt-6.2-sol")).toMatchObject({ contextWindow: 500000, vision: true, reasoning: true });
    expect(models.some(m => m.id === "cx/internal-only")).toBe(false);
    await buildModelsList(["llm"]);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/codex/models"))).toHaveLength(1);
  });
  it("adds OpenAI API models while excluding non-chat IDs", async () => {
    const { buildModelsList } = await setup("openai", { data: [
      { id: "gpt-6.2" }, { id: "text-embedding-future" }, { id: "gpt-audio-future" },
      { id: "gpt-realtime-future" }, { id: "omni-moderation-future" }, { id: "whisper-future" },
    ] });
    const models = await buildModelsList(["llm"]);
    expect(models.some(m => m.id === "openai/gpt-6.2")).toBe(true);
    for (const id of ["text-embedding-future", "gpt-audio-future", "gpt-realtime-future", "omni-moderation-future", "whisper-future"])
      expect(models.some(m => m.id === "openai/" + id)).toBe(false);
  });
  it("preserves explicit selection without fetching", async () => {
    const { buildModelsList, fetchMock } = await setup("codex", catalog, { providerSpecificData: { enabledModels: ["gpt-6-sol"] } });
    const models = await buildModelsList(["llm"]);
    expect(models.some(m => m.id === "cx/gpt-6-sol")).toBe(true);
    expect(models.some(m => m.id === "cx/gpt-6.2-sol")).toBe(false);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/codex/models"))).toHaveLength(0);
  });
  it("applies disabled models and custom prefixes to live IDs", async () => {
    const { buildModelsList } = await setup("codex", catalog, { providerSpecificData: { prefix: "work" } });
    db.disabled = { cx: ["gpt-6.2-sol"] };
    const models = await buildModelsList(["llm"]);
    expect(models.some(m => m.id === "work/future-codex")).toBe(true);
    expect(models.some(m => m.id.endsWith("/gpt-6.2-sol"))).toBe(false);
  });
  it("keeps static models when discovery fails", async () => {
    const { buildModelsList } = await setup();
    vi.spyOn(await import("../../open-sse/utils/proxyFetch.js"), "proxyAwareFetch").mockResolvedValue(new Response("unavailable", { status: 503 }));
    expect((await buildModelsList(["llm"])).some(m => m.id === "cx/gpt-6-sol")).toBe(true);
  });
  it("shows discovered IDs in the dashboard alias and ACL catalog", async () => {
    await setup();
    const { GET } = await import("../../src/app/api/models/route.js");
    const response = await GET();
    expect(response.status).toBe(200);
    expect((await response.json()).models.find(m => m.routedModel === "cx/gpt-6.2-sol"))
      .toMatchObject({ fullModel: "cx/gpt-6.2-sol", caps: { contextWindow: 500000 } });
  });
  it("uses a future model's discovered Lite transport before the first inference", async () => {
    await setup();
    const model = "future-codex";
    const proxy = await import("../../open-sse/utils/proxyFetch.js");
    vi.spyOn(proxy, "proxyAwareFetch").mockImplementation(async (url, options) => {
      if (String(url).includes("/codex/models")) return Response.json({ models: [{ ...catalog.models[0], slug: model }] });
      expect(options.headers["x-openai-internal-codex-responses-lite"]).toBe("true");
      const body = JSON.parse(options.body);
      expect(body.model).toBe(model);
      expect(body.reasoning.effort).toBe("ultra");
      expect(body.tools).toBeNull();
      return new Response('event: response.completed\ndata: {"type":"response.completed"}\n\n', { headers: { "Content-Type": "text/event-stream" } });
    });
    const { CodexExecutor } = await import("../../open-sse/executors/codex.js");
    const result = await new CodexExecutor().execute({ model, body: { model, input: "hello", reasoning: { effort: "ultra" } },
      stream: true, credentials: { connectionId: "account-1", accessToken: "oauth-test" } });
    expect(result.response.status).toBe(200);
    expect(proxy.proxyAwareFetch).toHaveBeenCalledTimes(2);
  });
  it("refreshes once, persists credentials, then retries the catalog", async () => {
    await setup();
    const { resolveOpenAIModels } = await import("../../open-sse/services/openaiModels.js");
    const oauth = await import("../../open-sse/services/oauthCredentialManager.js");
    oauth.refreshProviderCredentials.mockResolvedValue({ accessToken: "new-token", refreshToken: "rotated" });
    const persist = vi.fn();
    const fetchFn = vi.fn().mockResolvedValueOnce(new Response(null, { status: 401 })).mockResolvedValueOnce(Response.json(catalog));
    const credentials = { id: "refresh-account", accessToken: "expired", refreshToken: "old" };
    const result = await resolveOpenAIModels("codex", credentials, { fetchFn, onCredentialsRefreshed: persist });
    expect(result.models.some(m => m.id === "gpt-6.2-sol")).toBe(true);
    expect(persist).toHaveBeenCalledWith({ accessToken: "new-token", refreshToken: "rotated" });
    expect(fetchFn.mock.calls[1][1].headers.Authorization).toBe("Bearer new-token");
    expect(oauth.refreshProviderCredentials).toHaveBeenCalledTimes(1);
  });
  it("deduplicates requests, refreshes after five minutes, keeps last success on failure", async () => {
    await setup();
    const { resolveOpenAIModels } = await import("../../open-sse/services/openaiModels.js");
    const fetchFn = vi.fn().mockResolvedValue(Response.json(catalog));
    const credentials = { id: "cache-account", accessToken: "token" };
    const now = Date.now();
    const time = vi.spyOn(Date, "now").mockReturnValue(now);
    await Promise.all([resolveOpenAIModels("codex", credentials, { fetchFn }), resolveOpenAIModels("codex", credentials, { fetchFn })]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    time.mockReturnValue(now + 300001);
    fetchFn.mockResolvedValue(new Response(null, { status: 503 }));
    const fallback = await resolveOpenAIModels("codex", credentials, { fetchFn });
    expect(fallback.models.some(m => m.id === "gpt-6.2-sol")).toBe(true);
    expect(fallback.warning).toContain("503");
    expect(fetchFn).toHaveBeenCalledTimes(2);
    await resolveOpenAIModels("codex", { id: "other-account", accessToken: "other" }, { fetchFn });
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

});
