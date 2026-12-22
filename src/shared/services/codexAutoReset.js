import { CODEX_WEEK_SECONDS } from "open-sse/config/appConstants.js";
import { getCodexAccountId } from "open-sse/services/usage/codex.js";
import {
  consumeCodexRateLimitResetCredit,
  getCodexRateLimitResetCredits,
  getCodexUsage,
} from "open-sse/services/usage.js";
import { buildClearModelLocksUpdate } from "open-sse/services/accountFallback.js";
import { getProviderConnectionById, getProviderConnections, updateProviderConnection } from "@/lib/db/index.js";
import { getAdapter } from "@/lib/db/driver.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { refreshAndUpdateCredentials } from "@/app/api/usage/[connectionId]/route.js";

const HOUR = 3600000;
const INTERVAL = HOUR / 4;
const running = (globalThis.__codexResetAccounts ??= new Set());

function pendingGrant(credit) {
  return (
    !["available", "redeemed", "consumed", "expired"].includes(credit.status) ||
    (credit.redeemStartedAt && !credit.redeemedAt)
  );
}

export function resetDecision(usage, details, now = Date.now()) {
  const summary = usage?.resetCredits;
  if (!usage?.accountMatches || !Array.isArray(details?.credits) || !summary) return null;
  const available = details.credits.filter((c) => c.status === "available");
  if (
    !available.length ||
    available.length !== details.availableCount ||
    available.length !== summary.availableCount ||
    !Number.isInteger(summary.applicableCount) ||
    summary.applicableCount <= 0 ||
    summary.applicableCount > available.length ||
    details.credits.some(pendingGrant) ||
    new Set(available.map((c) => c.id)).size !== available.length ||
    available.some(
      (c) =>
        !c.id ||
        c.resetType !== "codex_rate_limits" ||
        c.supported !== true ||
        c.redeemStartedAt !== null ||
        c.redeemedAt !== null ||
        !(Date.parse(c.expiresAt) > now),
    )
  )
    return null;

  // OpenAI chooses the grant. A mixed set cannot guarantee expiry-first consumption.
  if (
    available.every((c) => c.expiresAt === available[0].expiresAt) &&
    Date.parse(available[0].expiresAt) <= now + HOUR
  )
    return "expiry";
  const weekly = usage.quotas?.weekly;
  return weekly?.windowSeconds === CODEX_WEEK_SECONDS &&
    weekly.used === 100 &&
    Date.parse(weekly.resetAt) >= now + 24 * HOUR
    ? "weekly"
    : null;
}

function optedIn(connection, account) {
  return Boolean(
    account &&
    connection?.provider === "codex" &&
    connection.isActive === true &&
    ["oauth", "access_token"].includes(connection.authType) &&
    connection.codexAutoResetAccount === account &&
    getCodexAccountId(connection.providerSpecificData) === account,
  );
}

async function snapshot(connection, proxy) {
  const args = [connection.accessToken, proxy, connection.providerSpecificData];
  const [usage, details] = await Promise.all([getCodexUsage(...args), getCodexRateLimitResetCredits(...args)]);
  return { usage, details };
}

const conflict = {
  ok: false,
  status: 409,
  code: "reset_pending",
  message: "A reset was already requested. Refresh the quota before retrying.",
};

// Manual and scheduled requests share the same workspace guard, including across Next.js bundles.
export async function redeemCodex(connection, proxy, automatic = false) {
  const account = getCodexAccountId(connection.providerSpecificData);
  const key = account || connection.id;
  if (running.has(key)) return conflict;
  running.add(key);
  try {
    const db = await getAdapter();
    const previous = db.get("SELECT value FROM kv WHERE scope='codexReset' AND key=?", [key])?.value;
    const last = previous && JSON.parse(previous);
    const guarded = last && !["rejected", "no_credit"].includes(last.outcome);
    if (guarded && Date.now() - last.time < INTERVAL) return conflict;
    let reason = "manual";
    let weeklyUsed = null;
    let ids = [];
    if (!automatic && account) {
      const { usage, details } = await snapshot(connection, proxy);
      weeklyUsed = usage.quotas?.weekly?.used ?? null;
      if (details.availableCount === 0 && usage.resetCredits?.availableCount === 0) {
        return { ok: false, noCredit: true, windowsReset: 0 };
      }
      ids = details.credits.filter((c) => c.status === "available").map((c) => c.id);
      if (
        !usage.accountMatches ||
        ids.length !== details.availableCount ||
        ids.length !== usage.resetCredits?.availableCount ||
        !ids.length ||
        !ids.every(Boolean) ||
        details.credits.some(pendingGrant)
      )
        return conflict;
    }
    if (automatic) {
      if (!optedIn(connection, account) || db.driver === "sql.js") return;
      const first = await snapshot(connection, proxy);
      reason = resetDecision(first.usage, first.details);
      if (!reason) {
        if (
          first.details.credits.some(
            (c) =>
              c.status === "available" &&
              Date.parse(c.expiresAt) > Date.now() &&
              Date.parse(c.expiresAt) <= Date.now() + HOUR,
          )
        ) {
          console.warn("[Codex reset] Expiring grant not eligible or ambiguous", connection.id);
        }
        return;
      }
      const { usage, details } = await snapshot(connection, proxy);
      const latest = await getProviderConnectionById(connection.id);
      if (
        !optedIn(latest, account) ||
        latest.accessToken !== connection.accessToken ||
        resetDecision(usage, details) !== reason
      )
        return;
      ids = details.credits.filter((c) => c.status === "available").map((c) => c.id);
      weeklyUsed = usage.quotas?.weekly?.used ?? null;
    }

    if (guarded && last.ids.length) {
      const remaining = last.ids.filter((id) => ids.includes(id));
      // An uncertain spend cannot be attributed to one grant in a mixed set.
      if (last.outcome === "reset" ? remaining.length === last.ids.length : remaining.length > 0) return conflict;
    }

    // Compare-and-swap before the irreversible call. Lost responses leave a durable pending record.
    const redeemRequestId = crypto.randomUUID();
    const attempt = {
      time: Date.now(),
      connectionId: connection.id,
      reason,
      weeklyUsed,
      ids,
      redeemRequestId,
      outcome: "pending",
    };
    const pending = JSON.stringify(attempt);
    const claim = db.run(
      `INSERT INTO kv(scope,key,value) VALUES('codexReset',?,?)
      ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value WHERE kv.value=?`,
      [key, pending, previous ?? null],
    );
    if (!claim.changes) return conflict;
    let result;
    try {
      const consume = () =>
        consumeCodexRateLimitResetCredit(
          connection.accessToken,
          redeemRequestId,
          proxy,
          connection.providerSpecificData,
        );
      result = await consume();
      if (!automatic && result.status === 401 && connection.authType === "oauth" && connection.refreshToken) {
        const refreshed = await refreshAndUpdateCredentials(connection, true, proxy);
        if (getCodexAccountId(refreshed.connection.providerSpecificData) !== account) return conflict;
        connection = refreshed.connection;
        result = await consume();
      }
      attempt.outcome = result.ok
        ? "reset"
        : result.noCredit
          ? "no_credit"
          : [400, 401, 403, 422, 429].includes(result.status)
            ? "rejected"
            : "unconfirmed";
    } finally {
      const record = JSON.stringify(attempt);
      db.run("UPDATE kv SET value=? WHERE scope='codexReset' AND key=? AND value=?", [record, key, pending]);
      db.run("INSERT INTO kv(scope,key,value) VALUES('codexResetHistory',?,?)", [redeemRequestId, record]);
      console.info("[Codex reset]", attempt.time, connection.id, reason, weeklyUsed, attempt.outcome);
    }
    if (result.ok) {
      try {
        await updateProviderConnection(connection.id, {
          testStatus: "active",
          ...buildClearModelLocksUpdate(connection),
        });
      } catch {
        console.warn("[Codex reset] Could not clear locks", connection.id);
      }
      if (automatic) await snapshot(connection, proxy);
    }
    return { ...result, redeemRequestId };
  } finally {
    running.delete(key);
  }
}

export async function runCodexResetTick() {
  const connections = await getProviderConnections({ provider: "codex", isActive: true });
  for (const connection of connections) {
    if (!optedIn(connection, connection.codexAutoResetAccount)) continue;
    try {
      const proxy = await resolveConnectionProxyConfig(connection.providerSpecificData, connection.id);
      const current =
        connection.authType === "oauth"
          ? (await refreshAndUpdateCredentials(connection, false, proxy)).connection
          : connection;
      await redeemCodex(current, proxy, true);
    } catch {
      console.warn("[Codex reset] Check failed", connection.id);
    }
  }
}

export function startCodexAutoReset() {
  if (globalThis.__codexResetTimer) return globalThis.__codexResetTimer;
  const tick = () => runCodexResetTick().catch(() => console.warn("[Codex reset] Could not check accounts"));
  const timer = (globalThis.__codexResetTimer = setInterval(tick, INTERVAL));
  timer.unref?.();
  tick();
  return timer;
}
