import { describe, expect, it, vi } from "vitest";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import {
  getCodexUsage,
  getCodexRateLimitResetCredits,
  consumeCodexRateLimitResetCredit,
} from "open-sse/services/usage/codex.js";

vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));
const scope = { chatgptAccountId: "workspace", accountId: "legacy" };
const weekly = { used_percent: 100, limit_window_seconds: 604800, reset_at: 1800000000 };
const session = { used_percent: 50, limit_window_seconds: 18000 };
const reply = (data) => proxyAwareFetch.mockResolvedValueOnce(Response.json(data));

describe("Codex usage", () => {
  it.each([
    [weekly, null],
    [session, weekly],
    [weekly, session],
  ])("finds the weekly window by duration: %j", async (primary_window, secondary_window) => {
    reply({
      account_id: "workspace",
      rate_limit: { primary_window, secondary_window },
      credits: { balance: "11650.7887410000" },
      rate_limit_reset_credits: { available_count: 1, applicable_available_count: 0 },
    });
    const u = await getCodexUsage("token", null, scope);
    expect(u.quotas.weekly).toMatchObject({ used: 100, windowSeconds: 604800 });
    expect(u.quotas.session?.used).toBe(secondary_window ? 50 : undefined);
    expect(u.accountMatches).toBe(true);
    expect(u.resetCredits).toMatchObject({ availableCount: 1, applicableCount: 0 });
    expect(u.creditBalance).toBe(11650.788741);
    expect(proxyAwareFetch.mock.lastCall[1].headers["ChatGPT-Account-ID"]).toBe("workspace");
  });
  it.each([
    ["0", 0],
    [null, null],
    ["", null],
    ["bad", null],
  ])("does not confuse %j with a missing balance", async (balance, expected) => {
    reply({ account_id: "workspace", credits: { balance } });
    const u = await getCodexUsage("token", null, scope);
    expect(u.creditBalance).toBe(expected);
    expect(u.accountMatches).toBe(true);
  });
  it("rejects another workspace's grant list", async () => {
    reply({ account_id: "other", available_count: 1, credits: [] });
    await expect(getCodexRateLimitResetCredits("token", null, scope)).rejects.toThrow(/workspace/);
  });
  it("suppresses another workspace's balance", async () => {
    reply({ account_id: "other", credits: { balance: "999" } });
    const u = await getCodexUsage("token", null, scope);
    expect(u.accountMatches).toBe(false);
    expect(u.creditBalance).toBeNull();
  });
  it("reports unlimited separately from zero", async () => {
    reply({ credits: { unlimited: true, balance: "0" } });
    expect((await getCodexUsage("token")).creditBalance).toBe("unlimited");
  });
  it("preserves eligibility and scopes the consume call without selecting a grant", async () => {
    reply({
      available_count: 1,
      credits: [
        {
          id: "g",
          status: "available",
          reset_type: "codex_rate_limits",
          is_supported_by_plan: true,
          redeem_started_at: null,
          redeemed_at: null,
        },
      ],
    });
    const list = await getCodexRateLimitResetCredits("token", null, scope);
    expect(list.credits[0]).toMatchObject({
      id: "g",
      resetType: "codex_rate_limits",
      supported: true,
      redeemStartedAt: null,
      redeemedAt: null,
    });
    reply({ code: "reset", windows_reset: 1 });
    await consumeCodexRateLimitResetCredit("token", "request", null, scope);
    const opts = proxyAwareFetch.mock.lastCall[1];
    expect(proxyAwareFetch.mock.lastCall[2]).toMatchObject({ strictProxy: true });
    expect(opts).toMatchObject({ strictTls: true, redirect: "error" });
    expect(opts.headers["ChatGPT-Account-ID"]).toBe("workspace");
    expect(JSON.parse(opts.body)).toEqual({ redeem_request_id: "request" });
  });
});
