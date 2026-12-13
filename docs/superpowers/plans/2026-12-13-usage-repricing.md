# Historical usage repricing implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reprice every retained call in the operator’s selected scope, including stale nonzero estimates, without changing live request handling.

**Architecture:** A standalone Node CLI reads explicit provider/model/rate windows, computes corrections from recorded tokens, and adjusts stored daily costs by the differences. Preview is read-only; apply is explicit, backed up and transactional.

**Tech Stack:** Node `node:sqlite`, existing `open-sse/providers/pricing.js`, SQLite fixtures and Vitest.

**Spec:** Pricing maintenance SOP in `FORK-MAINTENANCE.md` plus the approved requirement to cover nonzero estimates.

## Global constraints

- No implicit production path, network pricing fetch, automatic deployment action, API key output, wildcard price guesses or changes to router behavior.
- Scope windows are UTC, start inclusive and end exclusive. Only apply rates the operator verified for that period; split a window at a price change. Support multiple pairs/windows in one run and reject overlaps.
- Account for every matched row as changed, unchanged or blocked. Refuse the entire write on ambiguous inputs, unreviewed overrides, or inconsistent aggregates. Never infer token usage from a price.

## Review focus

- Stale positive costs can decrease as well as increase. A zero price can be legitimate.
- A malformed token record, absent billing detail or ambiguous rate cannot silently zero existing cost.
- Use the deployment’s day/time-zone convention and mirror all five stored daily breakdown keys. Preserve unrelated aggregate history.
- Preserve request, token and lifetime counters. Duplicate time windows must not double-count corrections.
- Simulated failure rolls back both tables; a second identical run changes nothing. Reports must not expose raw keys.

### Task 1: Implement and test the maintenance CLI

**Files:** `scripts/reprice-usage.mjs`, `tests/unit/reprice-usage.test.js`.

- [ ] Create temporary SQLite fixtures for a zero, stale high, stale low, unchanged and out-of-scope request; cover the review focus cases above. Assert preview leaves both tables unchanged and reports every matched row.
- [ ] Run `node_modules/.bin/vitest run -c tests/vitest.config.js tests/unit/reprice-usage.test.js` and verify failure before implementation.
- [ ] Implement `node scripts/reprice-usage.mjs --db PATH --rates FILE` with explicit effective windows and verified rates. Print counts and old/new totals per window. Validate the router’s token conventions for cache and reasoning against real stored shapes before using its calculator. Block ambiguous shapes rather than inventing prices.
- [ ] Add `--apply` for an explicitly reviewed run: create a fresh verified backup, check preview assumptions under a write lock, update request costs and daily deltas atomically, and reconcile before committing. Test backup refusal and rollback paths.
- [ ] Run focused tests and compare full non-live suite failures with baseline. Verify a second apply changes zero rows.

### Task 2: Document and exercise the read-only workflow

**Files:** `FORK-MAINTENANCE.md`.

- [ ] Document rate-file format, preview/apply, verified effective dates, custom overrides, backup, rollback, and refreshing cached dashboard data.
- [ ] Run preview on an isolated copy of the preactivation snapshot, never on the live DB. Reconcile matched counts for Sol and Astra with independent SQL. Report exceptions and estimate deltas without identifiers; no production writes.
