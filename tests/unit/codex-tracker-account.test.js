import { expect, it, vi } from "vitest";
import { GET as list } from "@/app/api/providers/client/route.js";
import { GET as usage } from "@/app/api/usage/[connectionId]/route.js";
const account = vi.hoisted(() => ({
  id: "a",
  authType: "access_token",
  provider: "codex",
  isActive: true,
  accessToken: "private",
  providerSpecificData: { workspaceId: "w" },
  codexAutoResetAccount: "w",
}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: async () => account,
  getProviderConnections: async () => [account],
}));
vi.mock("@/lib/oauth/providers", () => ({ backfillCodexEmails: async () => {} }));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: async () => ({}) }));
vi.mock("@/sse/services/auth.js", () => ({}));
vi.mock("open-sse/index.js", () => ({}));
vi.mock("open-sse/executors/index.js", () => ({}));
vi.mock("open-sse/services/usage.js", () => ({ getUsageForProvider: async () => ({ creditBalance: 42 }) }));
vi.mock("open-sse/services/tokenRefresh.js", () => ({}));
it("exposes workspace-bound consent without tokens for imported Codex accounts", async () => {
  const data = await (await list(new Request("http://localhost/api/providers/client?provider=codex"))).json();
  expect(data.connections).toMatchObject([{ id: "a", codexAutoReset: true, codexWorkspace: "w" }]);
  expect(JSON.stringify(data)).not.toContain("private");
});
it("allows imported Codex accounts to load the balance without OAuth refresh", async () => {
  const response = await usage(new Request("http://localhost/api/usage/a"), {
    params: Promise.resolve({ connectionId: "a" }),
  });
  expect(await response.json()).toMatchObject({ creditBalance: 42 });
});
