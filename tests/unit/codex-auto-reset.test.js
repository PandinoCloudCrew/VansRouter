import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import {
  getCodexUsage,
  getCodexRateLimitResetCredits,
  consumeCodexRateLimitResetCredit,
} from "open-sse/services/usage.js";
import { getProviderConnectionById, getProviderConnections, updateProviderConnection } from "@/lib/db/index.js";
import { getAdapter } from "@/lib/db/driver.js";
import { resetDecision, runCodexResetTick, startCodexAutoReset } from "@/shared/services/codexAutoReset.js";
import { PATCH, POST } from "@/app/api/usage/[connectionId]/codex-reset-credits/route.js";

vi.mock("open-sse/index.js", () => ({}));
vi.mock("@/lib/db/driver.js", () => ({ getAdapter: vi.fn() }));
vi.mock("@/lib/db/index.js", () => ({
  getProviderConnectionById: vi.fn(),
  getProviderConnections: vi.fn(),
  updateProviderConnection: vi.fn(),
}));
vi.mock("@/lib/localDb", async () => import("@/lib/db/index.js"));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: async () => ({}) }));
vi.mock("@/app/api/usage/[connectionId]/route.js", () => ({
  refreshAndUpdateCredentials: async (connection) => ({ connection }),
}));
vi.mock("open-sse/services/usage.js", () => ({
  getCodexUsage: vi.fn(),
  getCodexRateLimitResetCredits: vi.fn(),
  consumeCodexRateLimitResetCredit: vi.fn(),
}));

const hour = 3600000;
const now = Date.parse("2026-12-22T12:00:00Z");
const at = (ms) => new Date(now + ms).toISOString();
const credit = {
  id: "one",
  resetType: "codex_rate_limits",
  supported: true,
  status: "available",
  expiresAt: at(48 * hour),
  redeemStartedAt: null,
  redeemedAt: null,
};
const usage = {
  accountMatches: true,
  resetCredits: { availableCount: 1, applicableCount: 1 },
  quotas: { weekly: { used: 100, windowSeconds: 604800, resetAt: at(24 * hour) }, session: { used: 100 } },
};
const details = { availableCount: 1, credits: [credit] };
const params = { params: Promise.resolve({ connectionId: "a" }) };
const patch = (enabled) =>
  PATCH(
    new Request("http://localhost/", { method: "PATCH", body: JSON.stringify({ enabled, workspace: "w" }) }),
    params,
  );

describe("weekly or expiry policy", () => {
  it.each([
    [100, 24 * hour, hour + 1, "weekly"],
    [100, 24 * hour - 1, hour + 1, null],
    [100, -1, hour + 1, null],
    [99, 72 * hour, hour + 1, null],
    [0, 1, hour, "expiry"],
    [50, hour, 1, "expiry"],
    [100, hour, hour, "expiry"],
    [100, 24 * hour, 0, null],
    [100, 24 * hour, -1, null],
  ])("usage %i, refill in %i, expiry in %i", (used, refill, expiry, expected) => {
    const weekly = { ...usage.quotas.weekly, used, resetAt: at(refill) };
    expect(
      resetDecision(
        { ...usage, quotas: { ...usage.quotas, weekly } },
        {
          ...details,
          credits: [{ ...credit, expiresAt: at(expiry) }],
        },
        now,
      ),
    ).toBe(expected);
  });
  it("never spends on five-hour exhaustion, missing duration or an unverified account", () => {
    for (const override of [
      { quotas: { session: { used: 100 } } },
      { quotas: { weekly: { used: 100, resetAt: at(72 * hour) } } },
      { accountMatches: false },
      { resetCredits: { availableCount: 1 } },
      { resetCredits: { availableCount: 1, applicableCount: 0 } },
    ]) {
      expect(resetDecision({ ...usage, ...override }, details, now)).toBeNull();
    }
  });
  it("rejects unsupported, missing, inconsistent or pending grants", () => {
    for (const override of [
      { supported: false },
      { id: null },
      { resetType: "other" },
      { redeemStartedAt: at(-1) },
      { redeemedAt: at(-1) },
      { expiresAt: null },
      { status: "expired" },
    ]) {
      expect(resetDecision(usage, { ...details, credits: [{ ...credit, ...override }] }, now)).toBeNull();
    }
  });
  it("does not depend on consumption order for mixed deadlines", () => {
    const two = { ...usage, resetCredits: { availableCount: 2, applicableCount: 2 } };
    const grants = { availableCount: 2, credits: [credit, { ...credit, id: "two", expiresAt: at(hour) }] };
    expect(resetDecision({ ...two, quotas: {} }, grants, now)).toBeNull();
    expect(resetDecision(two, grants, now)).toBe("weekly");
  });
});

describe("automatic reset lifecycle", () => {
  let db, connection;
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ now });
    db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE kv(scope TEXT, key TEXT, value TEXT, PRIMARY KEY(scope,key))");
    getAdapter.mockResolvedValue({
      run: (sql, args) => db.prepare(sql).run(...args),
      get: (sql, args) => db.prepare(sql).get(...args),
    });
    connection = {
      id: "a",
      provider: "codex",
      isActive: true,
      authType: "oauth",
      accessToken: "fake",
      providerSpecificData: { workspaceId: "w" },
      codexAutoResetAccount: "w",
      modelLock_test: at(hour),
    };
    getProviderConnectionById.mockImplementation(async () => ({ ...connection }));
    getProviderConnections.mockImplementation(async () => [{ ...connection }]);
    updateProviderConnection.mockImplementation(async (_, data) => Object.assign(connection, data));
    getCodexUsage.mockResolvedValue(usage);
    getCodexRateLimitResetCredits.mockResolvedValue(details);
    consumeCodexRateLimitResetCredit.mockResolvedValue({ ok: true, code: "reset", windowsReset: 1 });
  });
  afterEach(() => {
    vi.useRealTimers();
    db.close();
  });
  it("rejects stale workspace consent after reconnecting", async () => {
    connection.providerSpecificData.workspaceId = "other";
    expect((await patch(true)).status).toBe(409);
    expect(updateProviderConnection).not.toHaveBeenCalled();
  });
  it("does not spend again after a manual timeout", async () => {
    consumeCodexRateLimitResetCredit.mockRejectedValueOnce(new Error("timeout"));
    expect((await POST(null, params)).status).toBe(500);
    vi.advanceTimersByTime(16 * 60000);
    getCodexUsage.mockResolvedValue({
      ...usage,
      quotas: { weekly: { ...usage.quotas.weekly, resetAt: at(72 * hour) } },
    });
    await runCodexResetTick();
    expect(consumeCodexRateLimitResetCredit).toHaveBeenCalledTimes(1);
  });
  it("will not overwrite an uncertain multi-credit attempt when one grant disappears", async () => {
    const two = { ...usage, resetCredits: { availableCount: 2, applicableCount: 2 } };
    getCodexUsage.mockResolvedValue(two);
    getCodexRateLimitResetCredits.mockResolvedValue({
      availableCount: 2,
      credits: [credit, { ...credit, id: "second" }],
    });
    consumeCodexRateLimitResetCredit.mockRejectedValueOnce(new Error("timeout"));
    await runCodexResetTick();
    vi.advanceTimersByTime(16 * 60000);
    getCodexUsage.mockResolvedValue({
      ...usage,
      quotas: { weekly: { ...usage.quotas.weekly, resetAt: at(72 * hour) } },
    });
    getCodexRateLimitResetCredits.mockResolvedValue(details);
    await runCodexResetTick();
    expect(consumeCodexRateLimitResetCredit).toHaveBeenCalledTimes(1);
  });
  it("blocks a pending grant even without timestamps", () => {
    expect(
      resetDecision(
        usage,
        { ...details, credits: [credit, { ...credit, id: "pending", status: "pending" }] },
        now,
      ),
    ).toBeNull();
  });
  it("requires explicit opt-in and binds it to the current workspace", async () => {
    delete connection.codexAutoResetAccount;
    await runCodexResetTick();
    expect(getCodexUsage).not.toHaveBeenCalled();
    expect((await patch("true")).status).toBe(400);
    expect((await patch(true)).status).toBe(200);
    expect(connection.codexAutoResetAccount).toBe("w");
    connection.providerSpecificData.workspaceId = "different";
    await runCodexResetTick();
    expect(consumeCodexRateLimitResetCredit).not.toHaveBeenCalled();
    expect((await patch(false)).status).toBe(200);
    expect(connection.codexAutoResetAccount).toBeNull();
  });
  it("checks again before spending and respects a late disable", async () => {
    getCodexRateLimitResetCredits.mockImplementationOnce(async () => {
      connection.isActive = false;
      return details;
    });
    await runCodexResetTick();
    expect(consumeCodexRateLimitResetCredit).not.toHaveBeenCalled();
  });
  it("rechecks provider eligibility before consumption", async () => {
    getCodexUsage.mockResolvedValueOnce(usage).mockResolvedValueOnce({ ...usage, quotas: {} });
    await runCodexResetTick();
    expect(consumeCodexRateLimitResetCredit).not.toHaveBeenCalled();
  });
  it("clears locks, records the reason and refreshes both balances after a single success", async () => {
    await runCodexResetTick();
    expect(consumeCodexRateLimitResetCredit).toHaveBeenCalledTimes(1);
    expect(consumeCodexRateLimitResetCredit).toHaveBeenCalledWith(
      "fake",
      expect.any(String),
      expect.any(Object),
      connection.providerSpecificData,
    );
    expect(connection.modelLock_test).toBeNull();
    expect(getCodexUsage.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      consumeCodexRateLimitResetCredit.mock.invocationCallOrder[0],
    );
    expect(getCodexRateLimitResetCredits.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      consumeCodexRateLimitResetCredit.mock.invocationCallOrder[0],
    );
    expect(
      db
        .prepare("SELECT value FROM kv")
        .all()
        .map((r) => JSON.parse(r.value)),
    ).toContainEqual(expect.objectContaining({ reason: "weekly", outcome: "reset", weeklyUsed: 100 }));
    await runCodexResetTick();
    expect(consumeCodexRateLimitResetCredit).toHaveBeenCalledTimes(1);
  });
  it("releases a reconciled guard when the previous grant has left the list", async () => {
    await runCodexResetTick();
    vi.advanceTimersByTime(16 * 60000);
    getCodexRateLimitResetCredits.mockResolvedValue({ ...details, credits: [{ ...credit, id: "new" }] });
    expect((await POST(null, params)).status).toBe(200);
    expect(consumeCodexRateLimitResetCredit).toHaveBeenCalledTimes(2);
    const history = db.prepare("SELECT value FROM kv WHERE scope='codexResetHistory'").all();
    expect(history.map((row) => JSON.parse(row.value).reason).sort()).toEqual(["manual", "weekly"]);
  });
  it("does not submit a second manual reset after a lost automatic response", async () => {
    consumeCodexRateLimitResetCredit.mockRejectedValueOnce(new Error("timeout"));
    await runCodexResetTick();
    vi.advanceTimersByTime(16 * 60000);
    expect((await POST(null, params)).status).toBe(409);
    expect(consumeCodexRateLimitResetCredit).toHaveBeenCalledTimes(1);
  });
  it("does not treat an explicit rejection as a successful or uncertain spend", async () => {
    consumeCodexRateLimitResetCredit.mockResolvedValueOnce({ ok: false, status: 401 });
    await runCodexResetTick();
    expect(connection.modelLock_test).toBeTruthy();
    vi.advanceTimersByTime(16 * 60000);
    getCodexUsage.mockResolvedValue({
      ...usage,
      quotas: { weekly: { ...usage.quotas.weekly, resetAt: at(72 * hour) } },
    });
    await runCodexResetTick();
    expect(consumeCodexRateLimitResetCredit).toHaveBeenCalledTimes(2);
  });
  it("keeps the same-grant guard past the next check even with a valid weekly trigger", async () => {
    getCodexUsage.mockResolvedValue({
      ...usage,
      quotas: { weekly: { ...usage.quotas.weekly, resetAt: at(72 * hour) } },
    });
    consumeCodexRateLimitResetCredit.mockRejectedValueOnce(new Error("timeout"));
    await runCodexResetTick();
    vi.advanceTimersByTime(16 * 60000);
    await runCodexResetTick();
    expect(consumeCodexRateLimitResetCredit).toHaveBeenCalledTimes(1);
    expect((await POST(null, params)).status).toBe(409);
  });
  it("rejects opt-in if the DB cannot durably claim the credit", async () => {
    getAdapter.mockResolvedValue({ driver: "sql.js" });
    expect((await patch(true)).status).toBe(409);
    expect(updateProviderConnection).not.toHaveBeenCalled();
  });
  it("shares the account guard with manual redemption", async () => {
    let release;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    consumeCodexRateLimitResetCredit.mockImplementationOnce(async () => {
      release(await POST(null, params));
      return { ok: true, code: "reset" };
    });
    await runCodexResetTick();
    expect((await pending).status).toBe(409);
    expect(consumeCodexRateLimitResetCredit).toHaveBeenCalledTimes(1);
  });
  it("runs at startup and every 15 minutes without a dashboard or auto-ping", async () => {
    connection.codexAutoResetAccount = null;
    const timer = startCodexAutoReset();
    try {
      await vi.advanceTimersByTimeAsync(15 * 60000 - 1);
      expect(getProviderConnections).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(getProviderConnections).toHaveBeenCalledTimes(2);
    } finally {
      clearInterval(timer);
    }
  });
});
