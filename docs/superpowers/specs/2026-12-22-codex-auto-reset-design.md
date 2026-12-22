# Codex automatic reset credits and account balance

## Goal

Prevent expiring Codex resets from going unused without requiring an open dashboard. Keep routing, account priorities, manual redemption and five-hour behavior unchanged. Do not generate traffic to use quota. Show the account credit balance separately from reset credits.

## Approaches

- **Expiry only:** Simple, but leaves an exhausted account waiting for days.
- **Weekly exhaustion plus expiry (selected):** Restore exhausted weekly capacity unless a natural refill is less than 24 hours away. Otherwise preserve the credit until the final hour.
- **Prefer accounts with expiring credits:** Could recover more capacity but changes routing. Excluded.

## Decision rules

Automatic redemption is off by default. Enable it explicitly per active Codex connection in the Quota Tracker. Bind consent to the displayed workspace and reject stale confirmations. Warn that spending is irreversible. Automatic redemption requires native SQLite because the sql.js fallback delays writes. On server startup and every 15 minutes, check opted-in accounts independently of auto-ping. Downtime or provider failures can still cause missed expirations.

1. Require fresh, matching workspace usage and credit details. Confirm a positive applicable count, an available unexpired `codex_rate_limits` credit supported by the plan, and no pending redemption. Fail closed on missing or inconsistent evidence. When a due credit is not applicable, warn and check again next tick.
2. Redeem one if a credit expires in more than zero and at most 60 minutes, even at 0% usage or just before a natural reset. Credit IDs identify grants but the consume request does not select one. Until redemption order is verified, skip and log expiry-only spending that could consume a later grant with a different deadline.
3. Independently, redeem one when the standard weekly quota is 100% used and its natural reset is at least 24 hours away (inclusive). Identify seven days by `limit_window_seconds === 604800` in either primary or secondary position. Never infer exhaustion from the overall limit flag, session, review, Spark, or a missing or stale reset time.
4. Otherwise wait. No forecasts, account balancing, or other exceptions.

## Operation and safeguards

- Reuse credential refresh, proxy resolution and redemption logic. Scope usage, credit lookup and consumption to the same account. Check opt-in and eligibility immediately before spending. Coordinate manual and automatic redemption per account and submit at most one redemption per check. Persist an attempt before spending. Reconcile against fresh usage and credit IDs rather than blindly retrying an uncertain outcome. After a successful or uncertain spend, block duplicate requests for 15 minutes. If the outcome is uncertain, wait while any previously available grant remains. Keep a local SQLite history of attempts.
- After success, refresh usage and credit data and clear local rate-limit locks. Log timestamp, account, reason, previous weekly usage if known, and outcome without credentials. Preserve the existing manual confirmation and credit details dialog.
- In the same Quota Tracker show **Account credit balance** in credits, not currency or a percentage, using `credits.balance` from the existing usage response. Show zero and unlimited distinctly. Missing or invalid is not zero. Do not let this informational value affect sorting, routing, quota logic, or reset decisions.

## Verification

Use mocked OpenAI responses only. Cover both weekly layouts, five-hour isolation, 0%, partial and full usage, both time boundaries, expiry overriding imminent refill, missing data, expired or mixed credits, inapplicable or pending grants, disabled accounts, competing redemption, uncertain outcomes, and balance rendering. Do not enable automation or spend live credits during testing.
