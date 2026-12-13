# PCC fork maintenance

For feature descriptions, examples and controls, see the
[writing plugins user guide](WRITING-PLUGINS.md).

This guide covers the changes on `codex/writing-plugins`, originally based on upstream
VansRouter v0.91.21 (`cbbeccc8cf5989210459de007721428975710c3d`).
The original implementation commits are `9f689cc` (writing plugins and npm lockfile) and
`302a6c3` (Docker runtime security updates). It does not describe features on
the fork's default branch until these commits are merged there.

## Current release and deployment policy

Publish versioned fork images directly to `registry.pcc.fyi/pcc/vansrouter`.
Do not push to `pcc-staging` or attempt staging promotion: that registry was deleted.
Earlier staging references below are historical. Verify the published digest and both
Linux architectures. Before an authorized deployment, retain the previous Compose
configuration and back up SQLite. Pin the verified digest on srv0, preserve the
existing volume and environment, and verify health, readiness and version.
AK scans remain operator-owned.

## SOP: Update OpenAI and Codex model pricing

Run this check before publishing a fork update that imports new models, and when OpenAI announces a price change. Discovery supplies model IDs, not billing rates.

1. **Identify the model.** Compare the OpenAI and Codex IDs in the candidate’s authenticated `/v1/models` response with `MODEL_PRICING` in `open-sse/providers/pricing.js`. For `cx/gpt-6.2-sol`, look up `gpt-6.2-sol`. Check exact entries: a wildcard match or a displayed zero does not verify a rate.
2. **Verify the rates.** Use [OpenAI’s API pricing table](https://developers.openai.com/api/docs/pricing) or the official page for the exact model. Use Standard short-context USD per million tokens, not Batch, long-context, or priority rates. Record the source URL, date checked, and any effective date in the change description. If no official rate is available, leave the entry unchanged and note the gap in the release notes. Do not copy a sibling model’s rate.
3. **Update the table.** Add or edit the exact ID in `MODEL_PRICING`. Map input, output, cached input, and 30-minute cache writes to `input`, `output`, `cached`, and `cache_creation`. Use the output rate for `reasoning` when the provider bills reasoning as output. For supported OpenAI ID patterns, `openAiDefaults` exposes the same row to OpenAI and Codex; do not duplicate it or change discovery. Codex values are API-equivalent estimates, not subscription charges.
4. **Verify before publishing.** Add or update the model’s expected row in `tests/unit/openai-current-pricing.test.js` using the official values. From the repo root, run `node_modules/.bin/vitest run -c tests/vitest.config.js tests/unit/openai-current-pricing.test.js`. The test checks both providers, the settings defaults, and a sample cost with cached input. Do not publish the pricing change if any check fails.
5. **Check the running release.** In Pricing Settings, confirm the model and rates for the relevant provider. A saved per-provider/model override takes precedence over the shipped default; do not reset it without the operator’s approval. New requests use the effective rate. Updating the table does not recalculate historical usage.

### Optional: reprice retained history

Use `scripts/reprice-usage.mjs` manually with a Node runtime that supports `node:sqlite` backup (Node 22.16+ on the 22.x line). Discovery and startup never run it. It considers **every retained call** for each exact stored provider/model pair in each UTC window, not just zero-cost calls. It updates estimates, not provider invoices. The historical token breakdown and daily buckets must still exist. No history can be recovered from a daily total alone.

1. Prepare a private, consistent SQLite snapshot using the online backup API. Do not copy only the main file from a live WAL database. Use the deployment timezone for day buckets. For a read-only mount, convert the **disposable snapshot only** to DELETE journal mode before mounting if the SQLite reader cannot open a WAL database there.
2. **Default: preview the whole database, no dates or model list.** From the checkout containing the script and pricing table, run `node scripts/reprice-usage.mjs --db /path/to/snapshot.sqlite --timezone UTC` (use the deployment’s timezone). This enumerates every retained provider/model pair and uses current exact catalog rates, including base-model rates for generated Codex `-review` aliases. It reports unknown rates, saved overrides, and unsupported token shapes as blocked rather than guessing. One blocked row prevents the entire apply. This mode estimates all history at current catalog prices; it does **not** reconstruct past invoices. Run the same command against the target for a fresh review hash before an authorized apply.
3. **Optional: historical rate windows.** Create a JSON rate file. Verify every rate and its effective period with the provider before applying. Split windows at rate changes. `from` is inclusive; `until` is exclusive. Both are UTC timestamps with milliseconds. Record the dated source alongside the file. Example **shape**, not evidence that these rates applied for your chosen dates:

   ```json
   {"timeZone":"UTC","windows":[{"provider":"codex","model":"gpt-6.2-sol","from":"2026-12-01T00:00:00.000Z","until":"2026-12-02T00:00:00.000Z","reasoning":"included","rates":{"input":2,"output":10,"cached":0.1,"cache_creation":2.5,"reasoning":10}}]}
   ```

   Rates are USD per million tokens. Use `included` when reasoning is part of the saved completion count (OpenAI/Codex), `additional` only when the provider reports it separately. Do not use one rate window for mixed billing tiers or cache-retention rates unless a single-rate estimate is intentional. Review estimated token counts as estimates. Missing canonical cache counts, ambiguous Gemini reasoning, or endpoint buckets that no longer agree with history block the run. A saved model-specific override blocks the run; investigate rather than clearing it to force a result.
4. Preview specific windows: `node scripts/reprice-usage.mjs --db /path/to/snapshot.sqlite --rates rates.json`. Review each window’s counts, old and proposed totals, blocked reasons, and `review` hash. No keys or individual requests are printed. Blocked rows refuse the entire apply; partial totals are not a final estimate.
5. After approval, pause usage writes and preview again against the actual target. Run the same command with `--apply REVIEW_HASH`. The script obtains a write lock, checks the reviewed inputs, makes an integrity-checked backup in a private sibling directory, and updates history and daily cost breakdowns in one transaction. Keep enough free space for a full database backup and the transaction. Never pass the live database path for a rehearsal.
6. Repeat the preview: `changed` and `blocked` should both be zero. Compare independent totals and verify unchanged request/token counts. Restart the router to clear in-memory recent usage before checking the dashboard. If rollback is necessary, stop writers and restore the verified pre-apply database using the deployment recovery procedure; do not overwrite an active database or reuse stale WAL files. Restoring a backup discards later writes, so verify before resuming traffic.

#### Production command (srv0)

From the fork checkout, stream the committed script to Node in the `9router` container. Use `/app/open-sse` as the working directory: the production image has no `/app/scripts`. The script reads the pricing catalog **from the deployed image**, not from the local checkout. Deploy verified rate changes first if that catalog is stale.

```bash
umask 077
ssh srv0 'docker exec -i -w /app/open-sse 9router node --input-type=module - --db /app/data/db/data.sqlite --timezone UTC' \
  < scripts/reprice-usage.mjs > production-reprice-preview.json
jq '.windows[] | select(.blocked > 0) | {provider,model,blocked,reasons}' production-reprice-preview.json
```

By default a missing exact rate blocks the entire run. Only if the operator explicitly authorizes a zero estimate for unpriced calls, add `--zero-unpriced` to both preview and apply. Windows marked `zeroFallback: true` use zero, including when replacing a previous nonzero estimate. This does not change the catalog or mark the provider as free. All other checks remain active.

A nonzero exit with a blocked-row report means **no write is permitted**, even for the priced models. An empty or malformed report is an execution failure. Investigate exact IDs, provider-specific rates and aliases; never set an unknown rate to zero to pass this check. On 2026-12-13 the production preview found 13 calls missing exact catalog rates across Codex, Kiro and NVIDIA. Terra and Luna were not blocked. Always use a fresh report rather than assuming these counts are current.

After the report has zero blockers and the write is authorized, pause usage traffic, repeat the preview, and use the fresh `review` hash as `--apply REVIEW_HASH` on the same command before the input redirection. Follow the backup and verification steps above. Do not switch to a subset of models to bypass a blocked whole-database run.

## Production deployment, 2026-11-29

The operator promoted `0.92.8-writing.1`. Production now runs
`registry.pcc.fyi/pcc/vansrouter:0.92.8-writing.1@sha256:fb5ae0f0072f219cceed23c4cd5ef9460abb332badd261d52d72916ec4fd9282`.
The normal amd64 pull on srv0 returned the same index digest before activation.
Application source is `4d36b0c2cb2247102fd2b864766f000bfc383402`. The source
branch and candidate verification were pushed to `pcc/codex/writing-plugins`.

Production verification:
- Container health is `healthy`. Public health/readiness and login return 200,
  version reports `0.92.8`, and dashboard access redirects with 307. A genuine
  navigation-style OIDC initiation redirects with 307 to `https://sso.pandino.co`.
  Full human OIDC sign-in was not tested.
- Authenticated public discovery returns 38 models and includes GPT-6.2 Sol
  and Astra with their live limits and reasoning levels. Both models returned
  HTTP 200 and exactly `OK` through the production router with effort `low`.
- SQLite integrity is `ok`. Stored setting hashes and all key, connection,
  node and combo ID sets match the fresh preactivation baseline: 12 keys,
  nine connections, zero nodes and ten combos.
- The exact original volume `9router_9router-data:/app/data:rw` remains attached.
  `DATA_DIR=/app/data` and `NINEROUTER_MAX_BODY_BYTES=33554432` remain configured.
- Authenticated requests at exactly 33,554,432 bytes reach missing-model
  validation (400), while 33,554,433 bytes returns 413, both internally and
  through the public URL. These requests contain no model and cannot invoke a
  provider. Remote anonymous requests are rejected by the API-key guard first.
  All 16 public login JS/CSS assets return 200.

The fresh online SQLite backup is `preactivate-0.92.8-writing.1-20261129.sqlite.gz`
in `r2:pcc-9router/backups/pcc-soho-srv0/`. Download verification reported zero
differences and one matching file. Its uncompressed SHA-256 is `0b5cf1a2d123f3c106f46e3e5b1c4513d5fb57f1d536ab5481d96b4dedd67f17`.
The earlier full volume snapshot remains available. Recovery files and the
previous immutable image configuration are retained under
`/home/pcc/builds/vansrouter-0.92.8-writing.1-20261129/`, including
`compose.preactivate.yaml`. Rollback changes the image and retains the same volume.

AK scans are operator-owned. Agents must not trigger or review them.

## Upstream 0.92.8 and automatic OpenAI discovery, 2026-11-29

Merge commit `2084248b` imports upstream `9b98668b` (tag `v0.92.8`).
Feature source `4d36b0c2cb2247102fd2b864766f000bfc383402` builds candidate
`0.92.8-writing.1`, OCI index:
`sha256:fb5ae0f0072f219cceed23c4cd5ef9460abb332badd261d52d72916ec4fd9282`.

Active OpenAI API-key and Codex OAuth connections now add live chat model IDs
on catalog reads, cached per connection for five minutes. Explicit enabled-model
selections and disabled models remain in force. New IDs appear in `/v1/models`
and the dashboard alias/ACL catalog. Codex discovery carries the backend's
Responses Lite flag, reasoning levels, vision support and context window into
routing. Catalog failures retain static models and the last successful live
result. No polling service or guessed prices were added. Ordinary OpenAI API
catalog discovery was fixture-tested; no active API-key connection was available
for a live OpenAI API test.

Verification:
- The same five regression checks on the unmodified merged source produced
  three failures and two passes. All nine new discovery tests pass after the
  change. The expanded discovery, Codex Lite, review-routing and ACL selection
  passed 38 tests. Both HTTP/2 tests pass.
- Full macOS suite: 5,652 passed, nine failed, 123 skipped, one todo. All nine
  failure names match the fresh pre-merge baseline of 5,623 passed, nine failed,
  123 skipped, one todo. The full suite remains non-green.
- Frozen pnpm install and production build passed. The standalone verifier
  reported 110 normalized symlinks, 21 required files and `coldStart:true`.
- Both Linux architectures built from the committed source with provenance and
  SBOM attestations. Registry inspection matches the exact index and contains
  amd64 and arm64 manifests. Actual runtime architectures were `x64` and `arm64`.
- Both isolated containers returned version 0.92.8, health/readiness 200,
  login 200, dashboard redirect 307 and authenticated discovery 200 with 38
  models, including `cx/gpt-6.2-sol` and `cx/gpt-6.2-astra`. Unauthenticated
  discovery returns 401. Both models returned HTTP 200 and exactly `OK` through
  the amd64 router's chat endpoint with reasoning effort `low`.
- SQLite integrity is `ok`; all stored setting hashes and entity ID sets match
  production: 12 API keys, nine connections, zero nodes and ten combos. The test
  database copy had refresh tokens removed to prevent isolated tests from
  rotating production credentials.
- On both architectures, 33,554,432 bytes reaches authentication (401), one
  extra byte returns 413, and all 16 login JS/CSS assets return 200. Full human
  OIDC sign-in was not exercised.

The new image was pushed successfully to `pcc-staging`. Its automatic image and
Grype scans report `failed`, not a clean security result. The dependency scan
completed with zero findings. Image scan `1eb9c16f-25a1-41d3-9eb9-f88660b79ce5`
and Grype scan `6ae57cd6-a917-46ce-b84a-230047c6155e` expose no findings through
the CLI. A rescan request returned HTTP 403. No scan failures or findings were
suppressed, and no policy was changed. The operator's earlier promotion covered
0.92.6, not this candidate. The operator subsequently promoted this exact digest; production deployment is recorded above.

Recovery files are retained on srv0 under
`/home/pcc/builds/vansrouter-0.92.8-writing.1-20261129/`. The full volume snapshot
and online SQLite backup were uploaded to `r2:pcc-9router/backups/pcc-soho-srv0/`
as `9router_9router-data-20261129-0928.tar.gz` and
`predeploy-0.92.8-writing.1-20261129.sqlite.gz`. Downloaded rclone checks reported
zero differences and two matching files. SQLite SHA-256:
`cbb2f93dc8ca8e5819faa592486378e0bf71aa1dc5bb2eb735e1e123b0893f2b`.
The proposed Compose pin retains `9router-data` and the 32 MiB limit. This candidate snapshot preceded activation; the fresh online backup and production results are recorded above.

## Upstream synchronization candidate, 2026-11-28

Source merge `5c5daf70` imports `origin/main` at `b6e40533` (0.92.6).
The candidate image is `0.92.6-writing.1`, with OCI index:
`sha256:aab6880edbfd9197ea43b52954645761c88eedc108bc6b29aa21eaff72aa19b0`.

The merge retains the PCC writing controls, patched runtime dependencies, OIDC
behavior, and 32 MiB deployment limit. The only merge conflict was a historical
audit document changed only by whitespace in PCC and deleted upstream. Upstream's
deletion was retained. A new Headroom fixture explicitly disables the three PCC
writing defaults so its compressed-message assertion remains isolated. One extra
blank line at EOF was removed for the whitespace check.

Verification:
- macOS baseline: 5,142 passed, ten failed, 121 skipped, one todo. Final:
  5,623 passed, nine failed, 123 skipped, one todo. Eight final failures match
  baseline names. The additional CLI process-name assertion also fails on a
  pristine `origin/main` worktree with the same dependencies (26 passed, one
  failed). Full suite remains non-green. All 109 focused writing/Headroom tests
  and both HTTP/2 tests passed.
- Frozen pnpm installation, production build, and the standalone cold-start
  verifier passed. The verifier reported 110 normalized symlinks, 21 required
  files, and `coldStart:true`.
- Linux arm64 and amd64 images built with provenance and SBOM attestations.
  Isolated containers using the online production SQLite backup returned
  version 0.92.6, health/readiness 200, login 200, dashboard redirect 307,
  authenticated discovery 200 with 36 models, and unauthenticated discovery 401.
  SQLite integrity is `ok`; all persisted setting hashes and ID sets match
  baseline: 12 API keys, nine provider connections, zero nodes, ten combos.
- On both platforms, exactly 33,554,432 bytes reaches authentication (401),
  33,554,433 bytes returns 413, and all 16 login JS/CSS assets return 200.
  Node 22.23.4, npm/npx 12.2.1, and Tailscale 1.102.4 built with Go 1.26.10
  were checked. Full human OIDC sign-in and live inference were not exercised.

Publication is blocked. Docker push returned exactly
`error from registry: Repository storage quota exceeded`. The staging quota is
2,147,483,648 bytes; reported usage after the partial upload is 2,141,652,064
bytes. AK lists no artifact for this version and normal registry inspection
returns `not found`. No candidate scan or promotion is established. Production
still uses `0.91.90-writing.2`; its Compose file and data volume are unchanged.

The tested OCI archive is retained locally at
`/Users/joseybv/.local/share/vansrouter/releases/0.92.6-writing.1/image.oci.tar`.
Other local evidence is under `/tmp/vansrouter-20261128/`. Resume with this exact
artifact after staging capacity is available; verify scans and promotion before
activating the proposed digest pin.

Before activation, a verified online SQLite backup and full volume snapshot
were uploaded to `r2:pcc-9router/backups/pcc-soho-srv0/` as
`predeploy-0.92.6-writing.1-20261128.sqlite.gz` and
`9router_9router-data-20261128.tar.gz`. Downloaded rclone checks returned zero
differences and two matching files. SQLite backup SHA-256:
`a43c78bab8076bd0b6b08f5adb295bbeaac6d425471167ee89abd0ebf56c2dc5`.
Remote backups, baseline, and prior Compose file remain in
`/home/pcc/builds/vansrouter-0.92.6-writing.1-20261128/`.

## Payload follow-up, 2026-11-02

A later request reached 21,067,575 bytes, 96,055 bytes above the verified
20 MiB limit. The exact reported 413 and message were reproduced before the
change. srv0 Compose now sets `NINEROUTER_MAX_BODY_BYTES` to 33,554,432 (32 MiB);
the fork Compose default matches through `VANSROUTER_MAX_BODY_BYTES`.
Retain the promoted writing.2 digest and `9router_9router-data` volume.

After recreation, the reported size and exactly 32 MiB reach authentication
(401 with no key); 32 MiB plus one byte returns 413. A public-endpoint probe
at the reported size also returns 401. Public health/readiness return 200,
version remains 0.91.90, OIDC initiation redirects to the configured SSO origin,
SQLite integrity is `ok`, and authenticated discovery still returns 43 models.
Checked persisted settings, key/provider/combo ID sets and counts match the
pre-change baseline. The four request-body configuration tests pass before and
after. No new image build or full application suite was needed for this runtime
configuration change; no live inference or full human OIDC login was tested.

A fresh integrity-checked SQLite online backup, SHA-256
`3d22d5cab887a5a444767e487a3980a972b6eb21520ef07cd3e505b043886d95`,
and `compose.previous.yaml` remain in
`/home/pcc/builds/vansrouter-payload-32m-20261102T182003Z/` on srv0.
Local evidence is in `/tmp/vansrouter-payload-20261102/`.
The larger ceiling does not compact retained client history. The new payload's
contents were not inspected; the earlier screenshot-growth diagnosis remains
recorded below.

## Production deployment, 2026-11-02

After operator promotion and deployment selection, srv0 uses:

`registry.pcc.fyi/pcc/vansrouter:0.91.90-writing.2@sha256:a4d6ad09b958817889be4efd49c118e290a4a0a5dbb7312bf5c32938613955a1`

Production registry metadata matches the tested staging index. A normal Linux
amd64 pull succeeded before activation. Only the Compose image reference changed;
the 20 MiB environment value and `9router_9router-data` volume remain intact.
The deployment checkout records the pin and checks in commit `181badd`.
The operator selected writing.2; writing.3 publication is no longer pursued in
this rollout. No registry quota or security policy changed.

The running container is healthy. Public health/readiness return 200 and version
returns 0.91.90. SQLite integrity is `ok`; authenticated model discovery returns
200 with 43 models, while an unauthenticated request returns 401. Exact
17,837,120-byte and 20 MiB requests reach authentication; 20 MiB plus one byte
returns 413. Public OIDC initiation redirects 307 to `https://sso.pandino.co`.
Login-page CSS and JavaScript assets return 200. Full human OIDC sign-in and
live external inference were not tested.

Persisted settings and ID sets match the baseline: 12 API keys, nine provider
connections, zero provider nodes and ten combos. The initial live model count
was 56. An isolated old-image container using the online SQLite backup, no
network and the internal skip-dynamic-fetch header returned 51 models versus
43 on the new image with the same header. Fourteen IDs were removed, six added.
The differences follow upstream's GPT-5.5 retirement and OpenCode free-model
curation. This is a catalogue behavior change, not deleted provider/key/combo
records. The isolated baseline container was removed after verification.

Before activation, an integrity-checked SQLite online backup and full volume
snapshot were uploaded to `r2:pcc-9router/backups/pcc-soho-srv0/`:

- `predeploy-0.91.90-writing.2-20261102T004446Z.sqlite.gz`
- `9router_9router-data-20261102T004446Z.tar.gz`

Downloaded `rclone check` comparisons returned zero differences for both.
Remote backups and `compose.previous.yaml` remain in
`/home/pcc/builds/vansrouter-0.91.90-writing.2-20261102T004446Z/`.
SQLite backup SHA-256:
`3237d95e5f5362cc148ea31ffc40870cd679d1879d6d4deb8f88a6d870e486b8`.
The previous v0.91.61-writing.1 image remains cached for rollback. No persisted
Tailscale daemon overrides the bundled executable. Production promotion does
not close the 26 recorded amd64 Trivy findings in this release.

## Dependency remediation, 2026-11-01

The `0.91.90-writing.2` source updates Next.js and `@next/env` to 16.4.3,
ESLint's Next config to 16.4.3, DOMPurify to 3.4.17, and node-forge to 1.4.2
in both app and CLI manifests. Both lockfile formats were refreshed within
existing dependency ranges. Next's dependency graph resolves Sharp 0.35.5,
PostCSS 8.5.23, source-map-js 1.2.2, nanoid 3.3.20, and
baseline-browser-mapping 2.11.34. The top-level PostCSS minimum is 8.5.23.
No new dependency override was needed beyond the existing Monaco sanitizer
policy.

The Docker builder and runner use npm 12.2.1, whose published engine range
includes pinned Node 22.23.4. Its bundled packages include brace-expansion
5.0.12, http-cache-semantics 4.3.0, ip-address 10.7.2,
postcss-selector-parser 7.1.6, and undici 6.29.0. Tailscale is rebuilt with
checksum-pinned Go 1.26.9. The Node base, SQLite native binary pins, persistent
volume contract and runtime paths retain their existing policy.

Verification before publication:

- Full macOS suite before and after dependency changes: 5,145 passed, seven
  failed, 121 skipped, one todo. Failure names are identical. Final focused
  suite: 124 passed in ten suites. HTTP/2: two passed.
- Frozen pnpm install, npm lockfile/manifest consistency, macOS production
  build and Linux amd64/arm64 image builds passed. The local CSS optimizer
  warning about `shadow-[var(...)]` also appears in the pre-update build log.
- Local containers on both platforms passed version/login, independent writing
  settings and validation, authenticated models, mock chat/streaming tools,
  429 account fallback, single prompt injection, bypass, payload, SQLite,
  npm 12 install/ci/npx as the node user, and Tailscale startup to `NeedsLogin`.
  Published-image scan and runtime evidence follow separately.

The available dependency updates target the original Grype findings; closure
must be established by the new registry scan. Alpine's configured v3.24
repositories have no newer fixed packages for several media/system findings.
The official CVE record for `CVE-2026-107675` affects FFmpeg through 9.0.2,
the latest version listed at `https://ffmpeg.org/releases/` when checked.
Alpine's security database lists no fix for that finding. FFmpeg/media support
is retained; no finding is suppressed or treated as resolved without evidence.

Evidence is under `/tmp/vansrouter-sync-20261101/security-*`. Live providers,
browser UI and full desktop runtimes were not tested. The new image is a
staging publication; production still runs v0.91.61 with the 20 MiB ceiling.

### Published writing.2 result and remaining patches

Source `194fbe31d915eb19804e3b4d81db6295a8f6e270` published as
`registry.pcc.fyi/pcc-staging/vansrouter:0.91.90-writing.2@sha256:a4d6ad09b958817889be4efd49c118e290a4a0a5dbb7312bf5c32938613955a1`.
Registry metadata, both platform manifests, SLSA provenance and SPDX SBOMs
match. Forced platform pulls, standard container smoke and expanded runtime
checks passed on amd64 and arm64, including WAV-to-24-kHz-PCM conversion.
Application inventory: 211 components. Syft image inventories: 744/743 packages
and 1,902/1,899 CycloneDX components for amd64/arm64 respectively.

The amd64 platform Trivy scan `ca6f1e17-8c5f-419b-88db-e7356ff7975d`
completed with 26 findings (13 high, 13 medium), compared with 137
(nine critical, 53 high, 60 medium, 15 low) in writing.1 platform scan
`2eff6f12-7c78-46b4-9bf5-b5cc82fd5c74`. Reading every page and matching
scanner/component/advisory removes 111 rows, adds none, retains 26. This is
a Trivy comparison, not a comparison with the 190-row Grype baseline.

The tag-level Grype scan `143c9460-4b7c-4079-9d8c-a4191e3884c9` and image
scan `878e1300-4bcf-4bbd-a000-21a8b49d4de2` failed. The arm64 platform scans
also failed. Empty findings from those attempts are not clearance. Dependency
scan `1bbeb29d-6ced-4698-acc2-7ad24271a44a` completed with zero findings.
Direct DTrack project discovery found writing.1 but no writing.2 project.
No scan was retriggered, BOM uploaded, finding suppressed, or policy changed.

### writing.3 follow-up source

The remaining Trivy records identify fixes newer than the Grype baseline:
Go 1.26.10 and `golang.org/x/net` 0.62.0 (which requires
`golang.org/x/crypto` 0.58.0). npm 12.2.1 still bundles affected
undici, ip-address, glob and minimatch. `docker/npm-runtime` supplies a separate
runtime manifest and lockfile for npm's existing dependency graph, updating
those packages to 6.29.1, 10.7.5, 14.0.2 and 11.0.1 respectively. The Docker
builder and runner install this graph with `npm ci --ignore-scripts` after
installing npm 12.2.1. Root-package overrides alone do not replace npm's bundled
dependencies; the installed dependency versions were checked directly.

Both Go command dependency graphs exclude `golang.org/x/crypto/openpgp` and
its subpackages: 828 imports on amd64, 827 on arm64, checked using Go 1.26.10,
`CGO_ENABLED=0`, and the final module pins. This is linked-code evidence;
module-level advisory rows remain visible if scanners report them.

### writing.3 publication blocked by registry quota

Source `aa144542377ed3480b40ea4332b22f9e75d3aef8` is pushed to the fork.
The multiarch build and local amd64/arm64 runtime checks passed, including
npm install/ci/npx, package-content glob matching, exact patched dependency
versions, mock routing/streaming/fallback, settings, payload, SQLite, audio
conversion, and Tailscale startup. The same package-content check passed on
writing.2 before this update. Application source/lockfiles are unchanged from
the full 5,145-passed/seven-failed run; that full suite was not repeated for
Docker-only changes.

The registry upload failed with HTTP 507, `Repository storage quota exceeded`.
`pcc-staging` reports a 2,147,483,648-byte quota and 2,104,843,375 bytes used.
The writing.3 tag was still absent when checked after the rejection. No older
artifact was deleted and no quota/security policy was changed. Publication
requires additional registry capacity; writing.2 remains the latest published
image. writing.3 has no completed registry scan and is not security-cleared.

## Upstream synchronization and payload limit, 2026-11-01

The fork imports upstream v0.91.90 (`4da89c6a`), 191 commits beyond its
v0.91.61 base. Both package manifests and npm lockfile roots are 0.91.90.
The merge retains independent PCC writing controls beside upstream custom
system prompts, provider overrides, and the locally bundled Monaco editor.
Monaco 0.57.0 changed its package exports; the sanitizer postinstall and local
worker imports now use supported exports. The sanitizer bytes match installed
DOMPurify. Node follows upstream's checksum-pinned 22.23.4 image. Existing npm
and rebuilt Tailscale security patches remain. The Tailscale upgrade step now
resolves both command packages before building to populate transitive sums.

Upstream scope includes AWS Bedrock, Codex STT, System One, provider/model
updates, Gemini schema handling, custom system prompts, Responses/tool fixes,
and dashboard performance work. Upstream release entries below v0.91.90 in
`CHANGELOG.md` retain the detailed shipped scope.

Verification before publication:

- macOS baseline: 4,164 passed, four failed, 121 skipped, one todo. Candidate:
  5,145 passed, seven failed, 121 skipped, one todo. The baseline's two platform
  header snapshots, temporary DATA_DIR guard, and SQLite webpack fixture still
  fail. The three additional System One authentication/validation assertions
  also fail on pristine upstream v0.91.90 with the same installed dependencies
  (eight passed, three failed). The full suite is not green.
- Focused final run: 124 tests passed in ten suites. A previous focused run
  timed out importing the MiniMax test; its isolated rerun and final focused
  run passed. HTTP/2 tests: two passed. Monaco version/sanitizer tests: two
  passed. Undefined-variable and React hooks lint passed. Frozen pnpm install,
  macOS production build, and Linux amd64/arm64 image builds passed.
- A local arm64 container passed version/login, independent writing settings,
  invalid boolean rejection, authenticated model discovery, mock chat dispatch,
  streaming tool calls, 429 account fallback, single prompt injection, request
  bypass, the reported payload size, SQLite integrity, npm/npx availability,
  and Tailscale version. Published-image verification is recorded separately.

### Published staging image and final checks

Published source commit `bbda7fe953fa0e3ecc1479a98ebc069d82a75e35` as:

`registry.pcc.fyi/pcc-staging/vansrouter:0.91.90-writing.1@sha256:96db647561913bd0d78ea4cd44bb2b2da4c89485abb67944250542c28e7da027`

Artifact Keeper metadata matches that index digest. Registry inspection confirms
Linux amd64 and arm64 manifests, with readable SLSA provenance and SPDX SBOM
attestations for both. Platform-specific pulls and the repository container
smoke script passed for both architectures, including readiness, health,
version, password login, remote default-password restrictions, architecture,
and runtime dependency closure.

Additional published-digest checks passed on both platforms: independent writing
settings and invalid-value rejection, authenticated model discovery, mock chat
and streaming tool dispatch, 429 account fallback, one copy of each writing
prompt, request bypass, the reported payload size, SQLite integrity, npm
install/ci/npx as the node user, and Tailscale userspace startup to `NeedsLogin`.
These checks use a local mock provider, not a live external AI provider.

Application CycloneDX 1.5 inventory: 210 components. Syft 1.55.0 final-image
inventories contain 1,886 amd64 and 1,883 arm64 CycloneDX components. These
inventories do not establish vulnerability clearance.

AK's automatic Grype scan `eb76f4d1-3aa5-491f-aba9-f08655e3cbbb` completed on
2026-11-01 with 190 findings: six critical, 88 high, 91 medium and five low.
All 190 finding records were read across both pages. Critical findings flag
Next.js 16.2.9 and Go stdlib 1.26.8; scanner-reported fixes include Next.js
16.3.6 and Go 1.26.9. No findings were suppressed or acknowledged.
The separate image scan `5eeb35bb-3f5e-4a80-bba6-c28e209579ae` failed; its
findings endpoint reports no findings, which is not a passing scan. Dependency
scan `46c46dfe-f4e8-4098-bbda-d2fcde2043e8` completed with zero findings.
A `not_applicable` scan is also present and is not security clearance.
No new vulnerability scan was triggered by the agent; these are registry
results produced automatically on upload.

The image remains in staging. Production retains v0.91.61 with the payload
setting change below. No new image was promoted or deployed to production.

Production's payload ceiling was changed from 15 MiB to 20 MiB, retaining image
`0.91.61-writing.1` and volume `9router_9router-data`. Health/readiness returned
200, SQLite integrity was `ok`, and authenticated model discovery returned 200
with 56 models. Exact 17,837,120-byte and 20 MiB requests reached authentication;
20 MiB plus one byte returned 413. A SQLite online backup and the previous
Compose file remain in `/home/pcc/builds/vansrouter-20261101-payload/` on srv0.
The separate deployment checkout records this setting in commit `d7bfcee`.

The failing client session contained 23 inline screenshots across five tool
outputs: 17,428,686 data-URL bytes (16.62 MiB). Their timestamps match outgoing
body growth from 3,050,621 to 13,805,585 bytes before the reported
17,837,120-byte rejection. This establishes accumulated client screenshot
history as the growth source. The byte limit runs before token savers; RTK
also skips bodies over its default 512 KiB threshold. More screenshots can
exceed 20 MiB; reduce screenshot size/frequency or start a fresh session.

Evidence remains in `/tmp/vansrouter-sync-20261101/`. Live external providers,
full human OIDC login, browser UI, and full desktop runtimes were not tested.
No upstream npm package or upstream release tag is created by this fork sync.

## Production deployment, 2026-10-02

After operator promotion and deployment authorization, srv0 deployed:

`registry.pcc.fyi/pcc/vansrouter:0.91.61-writing.1@sha256:7a3506a6ff74430222af19f8ba7d9218f9f2ce75ebca2b24e460cfc436c9bcbb`

Production artifact metadata matched the tested staging digest, but its Docker
manifest was missing. Pushing the identical multiarch image restored the
manifest without changing its digest. srv0 pulled the pinned Linux amd64 image
before activation.

Container `9router` became healthy. Public version returned `0.91.61`, health
returned `ok: true`, and readiness reported `ok: true`, `database: ready`.
SQLite integrity was `ok`, schemaVersion remained `8`, and the existing API key
returned HTTP 200 with 50 models (49 before). Checked authentication and writing
settings were unchanged. The original `9router_9router-data` volume remains
mounted at `/app/data`; no persisted Tailscale daemon override exists.
Dashboard returned 307 to `/masuk`; OIDC initiation returned 307 to
`https://sso.pandino.co`. Full human OIDC sign-in was not tested.

An integrity-checked SQLite online backup and full volume backup were uploaded
to `r2:pcc-9router/backups/pcc-soho-srv0/` as `predeploy-0.91.61.sqlite.gz` and
`9router-volume-20261002.tar.gz`. Download-based verification reported zero
differences for both. Evidence, backups and `compose.previous.yaml` remain in
`/home/pcc/builds/vansrouter-0.91.61-deploy-20261002/` on srv0.
Rollback uses that previous Compose file and
`registry.pcc.fyi/pcc/vansrouter:0.91.51-writing.1@sha256:4453909a91bbbbb9284c7fd13a38263bbb2bef5a4c7d41fe522349d93ec618ea`,
retaining the same volume. The local deployment checkout now matches the image
pin, preserving its other existing edits. Deployment does not establish new
vulnerability scan evidence; the scan limitations below remain applicable.

## Upstream synchronization and staging image, 2026-10-02

Merge `0ea505680ddfa9968bb7e59ed1f048a3642fd15f` includes upstream v0.91.61
(`f3da996e`): 132 commits beyond the previous fork branch. Both package versions
and npm lockfile roots are 0.91.61. The chat-core conflict retains independent
writing controls alongside upstream's `providerOverrides` parameter. Existing
writing prompts, Monaco sanitizer patch, Docker security pins, pnpm dependencies
and persistent volume configuration are unchanged.

Upstream additions include Muse, v1m, Hive and aggregator providers, GLM OAuth,
GPT-6.1 and Claude/Kiro model updates, CLI connect/profile tools, provider header
overrides, Gemini Live STT, Responses completion handling and dashboard usage
performance changes. See the upstream v0.91.61 changelog for the complete scope.

Published staging image:

`registry.pcc.fyi/pcc-staging/vansrouter:0.91.61-writing.1@sha256:7a3506a6ff74430222af19f8ba7d9218f9f2ce75ebca2b24e460cfc436c9bcbb`

The index contains Linux amd64 and arm64 images, with registry-readable
provenance and SBOM attestations. Artifact Keeper metadata and platform-specific
Docker pulls match the digest. Labels identify the merge commit and PCC fork.
Both platforms passed smoke checks again using the published digest.

Verification and limitations:

- macOS baseline: 3,751 passed, four failed, 82 skipped. Candidate: 4,164 passed,
  the same four failure names, 121 skipped, one todo. Failures cover two platform
  header snapshots, the temporary DATA_DIR guard and the SQLite webpack fixture.
- Linux amd64 baseline: 3,751 passed, four Devin CLI failures, 82 skipped.
  Isolated baseline and candidate Devin suites each passed all eight tests.
  Candidate full runs passed all 4,168 assertions, but exited 1; the text reporter
  exposed `[vitest-worker]: Timeout calling "onTaskUpdate"`. These are not clean
  full-suite passes.
- Native Linux arm64 baseline: 3,754 passed, one failed, 82 skipped. Candidate:
  4,167 passed, the same one failure, 121 skipped, one todo. Neither native run
  reported an unhandled worker error. The Kimi snapshot expects `Linux x64` but
  receives `Linux arm64`; the complete 198-test header suite passed on amd64.
- Fork-focused suite: 106 passed. HTTP/2 server suite: two passed. Undefined
  variable lint, React hooks lint, frozen pnpm production build and fork-diff
  whitespace checks passed. Imported upstream whitespace was retained.
- Both image architectures passed readiness, health, version, password login,
  remote default-password restrictions, runtime dependency resolution,
  independent writing toggles and invalid-value rejection, authenticated model
  discovery, rejection without an API key, SQLite integrity, npm install/ci/npx
  as the node user and Tailscale startup to `NeedsLogin`. The builder's private
  Monaco sanitizer matches installed DOMPurify bytes.
- Application CycloneDX 1.5 inventory: 188 components. Final-image Syft 1.52.0
  inventories: 515 packages per architecture, with 1,077 amd64 and 1,076 arm64
  CycloneDX components. Inventories do not establish vulnerability clearance.

AK scan triggering returned HTTP 403 on 2026-10-02, correlation ID
`56ea1611a58c245e29d58e4a17c6609a`; no scan for this version was found in the
staging listing. Security verification remains pending. Alpine repository TLS
errors interrupted initial image builds; unchanged retries succeeded.
Evidence is retained in `/tmp/vansrouter-sync-20261002/` on the workstation.
Browser UI, live provider integration and full desktop runtimes were not tested.
No upstream release tag or npm package was published. Production was not changed.

## Production deployment, 2026-09-28

After operator promotion, srv0 deployed the tested multiarch image:

`registry.pcc.fyi/pcc/vansrouter:0.91.51-writing.1@sha256:4453909a91bbbbb9284c7fd13a38263bbb2bef5a4c7d41fe522349d93ec618ea`

Production metadata matched the staging digest, but the Docker manifest was
missing. Pushing the identical multiarch image restored it without changing the
digest. The production manifest matched the tested staging index; srv0 pulled
the pinned Linux amd64 image before activation.

Container `9router` became healthy. Public version returned `0.91.51`, health
returned `{"ok":true}`, and readiness reported `ok: true`, `database: ready`.
SQLite integrity was `ok`, schemaVersion remained `8`, and the existing API key
returned HTTP 200 with 73 models, matching the baseline. Checked authentication
and writing settings were unchanged. The original `9router_9router-data` volume
remains mounted at `/app/data`; no persisted Tailscale daemon override exists.
Dashboard returned 307 to `/masuk`; OIDC initiation returned 307 to
`https://sso.pandino.co`. Full human OIDC sign-in was not tested.

Before deployment, an integrity-checked SQLite online backup and full volume
backup were uploaded to `r2:pcc-9router/backups/pcc-soho-srv0/` as
`predeploy-0.91.51.sqlite.gz` and `9router-volume-20260928.tar.gz`.
Downloaded R2 verification reported zero differences for both files.
Baseline, post-deployment evidence, backups and `compose.previous.yaml` remain
in `/home/pcc/builds/vansrouter-0.91.51-deploy-20260928/` on srv0.
Rollback uses that previous Compose file and
`registry.pcc.fyi/pcc/vansrouter:0.91.33-writing.1@sha256:7877675ae8d374eb496755afbbba731875d13a80f008147c9bb5fb651cbd3681`,
retaining the same data volume. The local deployment checkout now matches the
production image pin. Operator promotion does not establish new vulnerability
scan evidence; the scan limitations recorded below remain applicable.

## Upstream synchronization and staging image, 2026-09-28

Merge `e54a2d5d95eee7444f2a5c11b18b740aaad1750c` includes upstream v0.91.51
(`ad591d72`) on `codex/writing-plugins`. Both package versions are 0.91.51.
Changes include cross-provider long tool-name fitting, CodeBuddy channel/error
handling, OpenCode model/auth fixes, Antigravity validation cooldowns, password
bootstrap restrictions, persistent runtime paths, safer volume migration,
standalone dependency closure and cross-platform release tooling.

The fork retains independent writing controls, the local patched Monaco editor,
Node/npm security pins and rebuilt Tailscale. Docker now follows upstream's
frozen pnpm application install and separately locked, checksum-verified
better-sqlite3 12.10.0 binaries. Both npm lockfiles and the pnpm lockfile were
reconciled without a general dependency refresh. The settings API test now
supplies a real signed session through a mocked Next.js cookie store. The
Docker contract test verifies the fork's source-built Tailscale instead of
upstream binary archive checksums. SBOM workflow steps retain pinned actions
and reference upstream's renamed build step.

Published index, verified against AK metadata and platform-specific Docker pulls:

`registry.pcc.fyi/pcc-staging/vansrouter:0.91.51-writing.1@sha256:4453909a91bbbbb9284c7fd13a38263bbb2bef5a4c7d41fe522349d93ec618ea`

The index contains Linux amd64 and arm64 images, each with registry-readable
provenance and SBOM attestations. Image labels identify the merge commit and PCC
fork. AK scan triggering returned HTTP 403 on 2026-09-28, correlation ID
`7ee54693f2ab97edf09806ae52948ec7`; the paginated staging scan listing has no
result for this version. No vulnerability-clean claim is made. Production
deployment subsequently completed as recorded above.

Verification:

- macOS baseline: 3,559 passed, six failed, 82 skipped. Final candidate: 3,751
  passed, four failed, 82 skipped. All four candidate failure names reproduced
  on pristine upstream with the same installed dependencies: two platform header
  snapshots, the temporary DATA_DIR guard and the SQLite webpack fixture.
- Initial paired Linux amd64 runs counted 3,565 baseline and 3,755 candidate
  passing tests, but both exited 1 with a Vitest `onTaskUpdate` worker timeout.
  The isolated candidate rerun, using `--pool=forks --maxWorkers=2 --silent
  --reporter=dot`, exited 0: 339 suites passed, 3,755 tests passed, 82 skipped,
  no unhandled errors. Test dependencies came from the candidate npm lockfile
  for both Linux source snapshots.
- Fork-focused suite: 106 passed. HTTP/2 server suite: two passed. Production
  build, undefined-variable lint, hooks lint, workflow YAML parsing and the
  fork diff whitespace check passed. Upstream's imported whitespace was retained.
- Both architectures passed native SQLite, readiness, health, version, password
  login, remote password-change restrictions and runtime dependency resolution.
  Smoke checks were repeated after pulling the published digest. The local
  smoke harness used platform-aware Docker inspection because upstream's helper
  assumes one local architecture and attempts to remove an existing image.
- Both architectures passed independent writing toggles, rejected invalid
  booleans, API-key model discovery, SQLite integrity, npm install/ci/npx as the
  node user and Tailscale startup to `NeedsLogin`. Monaco's build-time sanitizer
  matched the patched DOMPurify source.
- Application CycloneDX 1.5 SBOM: 188 components. Final-image Syft inventories:
  515 package records per architecture, with 1,077 amd64 and 1,076 arm64 CycloneDX
  components. Inventories do not replace vulnerability scans. Evidence remains
  in `/tmp/vansrouter-sync-20260928/` on the workstation.

Browser UI, full Windows/macOS application runtime and opt-in provider
integration were not verified. No upstream npm release or Git tag was published.

## Production deployment, 2026-09-25

After the operator confirmed promotion and requested deployment, production
artifact metadata matched the tested image digest
`sha256:7877675ae8d374eb496755afbbba731875d13a80f008147c9bb5fb651cbd3681`.
The promoted Docker manifest was initially unavailable. Pushing the identical
image to `registry.pcc.fyi/pcc/vansrouter:0.91.33-writing.1` retained its digest;
srv0 then pulled the digest successfully before activation.

Production Compose now pins that tag and digest. Container `9router` is healthy,
still using `9router_9router-data` at `/app/data`. Public version is 0.91.33 and
health returned `{"ok":true}`. SQLite integrity is `ok`; the existing API key
returned HTTP 200 with 72 models, matching the predeployment count. Dashboard
redirects to `/masuk`; OIDC initiation redirects to `https://sso.pandino.co`.
The checked authentication and writing settings match the baseline, including
Caveman/Ponytail ultra. Full human OIDC sign-in was not tested.

A verified online SQLite backup and full volume snapshot were uploaded to
`r2:pcc-9router/backups/pcc-soho-srv0/` as `predeploy-0.91.33.sqlite.gz` and
`9router-volume-20260925.tar.gz`. Download-based R2 verification reported zero
differences for each. Evidence, backups and `compose.previous.yaml` remain in
`/home/pcc/builds/vansrouter-0.91.33-deploy-20260925/`. Rollback uses that previous
Compose file and the retained 0.91.30-writing.1 image with the same data volume.
The local deployment checkout's image pin was also updated, preserving its
other existing edits. This rollout does not establish vulnerability-scan results
or resolve the publisher's earlier scan-trigger HTTP 403.

## Upstream synchronization and staging image, 2026-09-25

Merge commit `a057e63953783ac4a18a69af815d047f28928e1f` includes upstream
v0.91.33 (`1750d6ee`) on `codex/writing-plugins`. Both package versions are
0.91.33. This brings TokenHarbor, Cursor ConnectRPC error handling and token
checks, OpenCode Zen's keyed lane, and bounded loop detection from v0.91.31-33.
The fork's independent writing plugins, patched Monaco sanitizer, runtime
security pins and persistent Docker volume remain. The pnpm conflict retains
undici 7.29.1 while removing upstream's unused uuid dependency. Both npm
lockfiles were refreshed without a general dependency upgrade.

Published Linux amd64 image, verified by normal Docker pull:

`registry.pcc.fyi/pcc-staging/vansrouter:0.91.33-writing.1@sha256:7877675ae8d374eb496755afbbba731875d13a80f008147c9bb5fb651cbd3681`

Image labels identify the merge commit and PCC fork. AK artifact metadata
matches the digest. Scan triggering returned HTTP 403 on 2026-09-25,
correlation ID `639300c2cddd377da80403bd3eb3e697`; the repository scan listing
contains no result for this version. Security verification and promotion remain
pending. Production deployment configuration, containers and data were not changed.

Verification:

- macOS baseline: 3,524 passed, six failed, 82 skipped. Candidate: 3,559 passed,
  the same six failure names, 82 skipped. Failures cover platform header snapshots,
  `/var` versus `/private/var`, and the SQLite fixture's macOS temporary path.
- Linux amd64 baseline: 304 suites, 3,530 tests passed, 82 skipped. Final candidate:
  307 suites, 3,565 tests passed, 82 skipped, exit 0. The candidate used Vitest
  `--pool=forks --maxWorkers=2` under emulation. An initial threads run stalled;
  a four-process run passed every assertion but reported an `onTaskUpdate` RPC
  timeout. The final run had neither test failures nor unhandled errors. Isolated
  migration tests also passed with both worker modes. Earlier builder-only runs
  lacked CLI fixtures and used an ARM64 builder; final runs used complete source
  and the amd64 native-dependency images.
- Fork-focused suite: 106 tests passed. Undefined-variable lint, hooks lint,
  Git whitespace checks, production build and native SQLite query passed.
- Disposable-container health/version, password login, persisted independent
  writing toggles, invalid boolean rejection, API-key model discovery and SQLite
  integrity passed. Health, login and settings were repeated on the labeled image.
  npm install/ci/npx as the node user passed; Tailscale reached `NeedsLogin`.
  Monaco's build-time sanitizer matched the patched DOMPurify source.
- Application CycloneDX 1.5 SBOM: 188 components. Final-image Syft inventories:
  1,005 CycloneDX components and 479 package records. These are inventories, not
  completed vulnerability scans. Logs and inventories are retained locally in
  `/tmp/vansrouter-sync-20260925/`.

ARM64 runtime, browser UI and opt-in provider integration were not verified.
No upstream npm release or upstream Git tag was published.

## Production deployment, 2026-09-23

After the operator promoted `0.91.30-writing.1` and requested deployment,
production artifact metadata matched the tested digest
`sha256:714672966583c07b42aa4f479027fc13c5b30cb82ca05e4216c4318bd0324f5f`.
The registry Docker endpoint again lacked the promoted manifest. Pushing the
identical image to `registry.pcc.fyi/pcc/vansrouter:0.91.30-writing.1` preserved
that digest, and srv0 pulled it successfully before activation.

The production Compose image is pinned to that tag and digest. Container
`9router` is healthy, still mounting `9router_9router-data` at `/app/data`.
Public version returns 0.91.30; health returns `{"ok":true}`. Dashboard access
redirects to `/masuk`; OIDC initiation redirects to `https://sso.pandino.co/`.
Full human OIDC sign-in was not tested. SQLite integrity is `ok`, API-key model
discovery returns HTTP 200 with 44 models (43 before), and the checked API-key,
OIDC and Caveman/Ponytail settings match the predeployment baseline.

Before activation, a verified online SQLite backup and full volume snapshot
were uploaded to `r2:pcc-9router/backups/pcc-soho-srv0/` as
`predeploy-0.91.30.sqlite.gz` and `9router-volume-20260923.tar.gz`.
Remote backups and `compose.previous.yaml` are retained under
`/home/pcc/builds/vansrouter-0.91.30-deploy-20260923/`. Rollback uses that previous
Compose file and the cached `0.91.22-7466e144-security.2` image with the same
volume. The local deployment checkout's Compose image was updated as well;
its other existing edits were preserved. Deployment does not establish a clean
vulnerability scan or resolve the earlier scan-request authorization failure.

## Upstream synchronization and staging image, 2026-09-23

Merge commit `8b147bfa3aa8e2253b5d186c8bdc6422c36f388b` includes all
history through upstream v0.91.30 (`a4b18802`) on `codex/writing-plugins`.
Both package versions are 0.91.30. The fork image version is
`0.91.30-writing.1`; no upstream release tag or npm package was published.

The chat-handler conflict preserves the independent writing settings and adds
upstream's `clientBodyBytes` parameter. The Docker conflict retains the fork's
lockfile-based native dependency installation and security-updated base instead
of upstream's separate, unlocked SQLite install. Writing prompts, Monaco's local
sanitizer patch, rebuilt Tailscale binaries and persistent volume names remain.

Dependency refresh: Next.js and its related packages 16.3.6, React/React DOM
19.3.0 in both packages, DOMPurify 3.4.16, marked 18.0.14, open 11.0.4,
compatible transitive updates, Node 22.23.2 and npm 11.20.0. Both npm lockfiles
and the pnpm lockfile were refreshed. Tailscale stable remains 1.102.4.
Updates outside existing compatibility ranges were reviewed but deferred:
better-sqlite3, confbox, ESLint, js-yaml, material-symbols, Monaco, undici,
uuid, Vitest, and the CLI's esbuild/open. No claim of a clean vulnerability scan
is made from dependency freshness.

Published and verified by normal Docker pull:

`registry.pcc.fyi/pcc-staging/vansrouter:0.91.30-writing.1@sha256:714672966583c07b42aa4f479027fc13c5b30cb82ca05e4216c4318bd0324f5f`

The Linux amd64 image labels identify source commit `8b147bfa` and the fork
repository. Production promotion is pending: AK's scan request returned HTTP
403 on 2026-09-23, correlation ID `c35df8934875982e0d8083e12a296d84`.
The repository scan listing contained no scans for this version. An authorized
operator must complete the image scans before promotion. No production container,
deployment configuration, database or volume was changed.

Verification:

- Linux amd64 full suite: 304 files passed, 3,530 tests passed, 82 skipped,
  zero failures. The Next.js production build and native SQLite query passed.
- macOS before synchronization: 3,164 passed, five failed, 82 skipped. After
  synchronization and updates: 3,524 passed, six failed, 82 skipped. Pristine
  upstream with the same updated dependencies: 3,504 passed, the same six
  failures, 82 skipped. Failure names were compared directly. They cover two
  Linux header snapshots, three `/var` versus `/private/var` assertions and
  the new SQLite fixture's rejected macOS temporary path. All pass on Linux.
- An intermediate macOS run also hit a MiMo live bootstrap connection timeout;
  the final run passed that test. Opt-in provider tests remain skipped.
- Fork-focused suite: 106 tests passed in seven files. Undefined-variable lint
  and Git whitespace checks passed; the Linux suite includes the hooks lint gate.
- Disposable-container health/version, password login, independent writing
  toggles, invalid boolean rejection, API-key models access, migrations and
  SQLite integrity passed. Health/auth/settings checks were repeated on the
  final labeled image. npm install/ci/npx as the node user and Tailscale userspace
  startup (`NeedsLogin`) passed before the metadata-only labeling build.
- Bundled application CycloneDX 1.5 SBOM contains 189 dependency records.
  Syft generated final-image CycloneDX 1.5 and native JSON inventories with
  1,005 components and 479 package records respectively. Inventory generation
  is not vulnerability scanning. Evidence is in
  `/tmp/vansrouter-sync-20260923/` on the build workstation.

ARM64 runtime, browser UI, full external-provider integration and production
deployment were not verified for this image.

## Upstream synchronization, 2026-09-15

`codex/writing-plugins` now includes upstream v0.91.22, commit
`a4bc6a11d58be1da342204dba3908b8556835ea4`, through a merge that preserves
the published fork history. The writing plugins, independent settings,
dashboard controls, attribution, npm lockfile and runtime security pins remain.

Upstream's Kiro injector now appends guidance directly to conversation content
without creating `systemPrompt` metadata. Use this implementation together with
the fork's Responses string-input handling. The Docker builder runs on
`BUILDPLATFORM`; a separate stage compiles SQLite for the target architecture.
Both dependency stages use the committed npm lockfile. Keep Alpine/npm updates
in the builder and target base, plus the pinned Tailscale checksums.

For future synchronization, fetch the upstream branch explicitly. Older clones
may have only a release-tag fetch refspec. Disable tag pruning when fetching
multiple remotes, because the fork may not contain upstream's tags:

```sh
git -c fetch.pruneTags=false fetch --no-prune --no-tags origin \
  refs/heads/main:refs/remotes/origin/main
git -c fetch.pruneTags=false fetch --no-prune --no-tags pcc
```

Start with a clean checkout and record the unit/translator baseline before
merging. Merge `origin/main` into the fork branch, reconcile shared injection
and Docker changes, and refresh `package-lock.json` with
`npm install --package-lock-only --ignore-scripts --no-audit --no-fund`.
Run the same tests again, the focused suite below, and the Docker build/runtime
checks before committing and pushing the fork branch. Do not reapply the old
deployment patches to this branch. This source synchronization does not update
the separate deployment checkout or publish a release.

Push a source synchronization with `git push --no-follow-tags pcc HEAD`.
The 2026-09-15 push inherited global `push.followTags=true` and also copied
upstream's annotated tags to the fork. No release workflow appeared in the
subsequent GitHub Actions checks. The tags were not deleted or moved.
This checkout now sets `push.followTags=false` locally; use the explicit flag
in other clones to avoid repeating this side effect.

Validation for this synchronization:

- Focused suite: 106 passed in seven suites.
- Linux amd64: 295 passed in nine suites (the focused suite plus
  `golden-url-header.test.js` and `deploy-atomic.test.js`). The full Linux run
  was stopped because of emulation overhead; full-suite comparison used macOS.
- macOS unit/translator baseline: 3,086 passed, 3 failed, 82 skipped.
  After merging: 3,164 passed, 5 failed, 82 skipped. Pristine v0.91.22:
  3,144 passed, the same 5 failures, 82 skipped. The failures are two
  Linux-specific header snapshots and three deployment tests comparing
  `/var` with macOS's canonical `/private/var` paths. Upstream resolved the
  earlier CLI SQLite packaging test failure.
- Linux amd64 Docker/Next build and native SQLite query passed. The local image
  is `vansrouter:0.91.22-writing-sync-final`, image manifest
  `sha256:dc6eb5493a24b9335a155daa139dd5e9eb3a9f44b36484de013fa41f80fc85ce`.
- Disposable-container checks passed: version/health, login, SQLite file,
  default settings, boolean validation, independent toggles, save/reload,
  API-key requests, request bypass, streaming tool calls and 429 account
  fallback. Each enabled writing prompt occurred once per outbound request.
  These used a local mock provider, not a live external AI provider.
- As the node user, npm install/ci and npx execution of a local fixture passed.
  Tailscale 1.102.4 started in userspace mode; its socket reported `NeedsLogin`.
- Upstream's new line-ending attributes normalized seven files during the
  merge. Trailing whitespace was removed in two of those files; no additional
  behavior changes were made there. Both staged and unstaged diff checks passed.

No production deployment, registry publication, vulnerability rescan, arm64
runtime validation or browser UI validation was performed for this sync.
The previously recorded security findings below are not resolved by this sync.

## Writing behavior and settings

Dashboard → Token Saver exposes five independent plugins. Caveman and Ponytail
keep their existing toggles and levels. The three additions are:

| Plugin | Boolean setting | Prompt source |
| --- | --- | --- |
| Plain English | `plainEnglishEnabled` | `open-sse/rtk/plainEnglishPrompts.js` |
| STE-inspired | `steEnabled` | `open-sse/rtk/stePrompts.js` |
| Action-first (i-have-adhd) | `actionFirstEnabled` | `open-sse/rtk/actionFirstPrompts.js` |

Each new setting defaults to true when absent; an explicit false persists.
The existing authenticated `GET /api/settings` and `PATCH /api/settings` expose
them. PATCH accepts actual booleans, not strings, numbers or null. For example,
`{"steEnabled":false}` disables only STE-inspired. No schema migration is needed.

These are bundled router prompts, not downloaded skills or client plugins.
They guide newly generated replies and instructions without an extra model
call or rewriting incoming task text. They add input tokens. Laconic is excluded.
STE-inspired is guidance, not an ASD-STE100 dictionary or compliance checker;
model adherence is not guaranteed.

The existing request header `x-9router-token-saver: off` bypasses all these
injectors for that request. Disabling the three additions leaves the original
Caveman/Ponytail behavior. Do not combine their settings or couple their toggles.

## Where to make changes

| Responsibility | Files |
| --- | --- |
| Wording and individual injection | `open-sse/rtk/{plainEnglish,ste,actionFirst}{,Prompts}.js` |
| Rules when enabled styles overlap | `open-sse/rtk/writingCompatibility.js` |
| Provider dispatch after translation | `open-sse/handlers/chatCore.js` |
| Forward effective settings to dispatch | `src/sse/handlers/chat.js` |
| Defaults and persistence | `src/lib/db/repos/settingsRepo.js` |
| Boolean API validation | `src/app/api/settings/route.js` |
| Dashboard controls and save/error state | `src/app/(dashboard)/dashboard/token-saver/TokenSaverClient.js`, `TokenSaverSettings.js` in the same directory |
| Shared provider-aware injection | `open-sse/rtk/systemInject.js`, `open-sse/rtk/formatInjectors.js` |
| Source revisions and MIT attribution | `open-sse/rtk/writing-plugin-NOTICES.txt` |

The compatibility prompt is conditional on the enabled plugins. It preserves
grammar, meaningful uncertainty, exact technical artifacts, required detail and
requested formats when they conflict with compression. It does not merge the
plugins. Keep their individual prompts and toggles independent.

Preserve these injection details when editing shared code:

- Prompts use a single paragraph (`join(" ")`). String deduplication splits on
  double newlines; adding paragraph breaks requires revisiting deduplication.
- Responses string input without `instructions` must still receive guidance.
- Kiro uses conversation content on the wire. Its injector must not create
  `systemPrompt`; it must not appear as a top-level JSON field.
- Repeated injection on the same body must not duplicate guidance. Test actual
  translators and JSON serialization, not just an intermediate object.
- Preserve original task text, tool definitions, schemas and requested formats.
  Arbitrary external cloning/reuse of mutable request bodies is not guaranteed.

When adapting newer source skills, review their instruction changes and license,
then update the pinned revisions and notices. Do not fetch skills at runtime.

## Verification for future changes

With dependencies installed, run the focused suite from the repository root:

```sh
npx --no-install vitest run -c tests/vitest.config.js \
  tests/unit/writing-plugins.test.js \
  tests/unit/system-inject.test.js \
  tests/unit/system-inject-responses-chat.test.js \
  tests/unit/caveman-ponytail.test.js \
  tests/unit/settings-revision.test.js \
  tests/unit/headroom-chat-core.test.js \
  tests/unit/minimax-transport-target-format.test.js
git diff --check
```

Cover absent defaults, persisted false, rejected invalid API values, each toggle
in isolation, request bypass, overlapping styles, Responses string input and
Kiro serialization. For UI edits, check successful save/reload and failed-save
state at desktop and mobile widths. For dispatch edits, exercise streaming,
tool calls and retries/fallback against a disposable staging provider; verify
that each enabled prompt occurs once in each outbound request.

Historical validation on 2026-09-13: the focused suite passed 106 tests in seven
suites. The broader unit/translator run reported 3,086 passed, 3 failed and 82
skipped. All three failures reproduced on pristine upstream: two Linux-oriented
golden URL/header snapshots on macOS and one CLI SQLite packaging fixture that
requires bundled runtime directories. These results are a baseline, not a
substitute for checking a future change. Linux amd64 Docker/Next builds and
staging request/dashboard checks also passed.

An observed upstream limitation remains: non-streaming Responses requests sent
through a chat provider can return a `chat.completion` envelope. The native
Responses path passed; this fork does not fix that envelope conversion.

## Runtime dependencies and image updates

### Project-generated SBOMs

Use native npm for the application lockfile and upstream Syft for the final
Docker image. No custom generator, vulnerability scan or DTrack upload is involved.
Install Syft through its official installation instructions (macOS: `brew install syft`).

`npm run build` (and direct `node scripts/build.js` builds) automatically writes
`<distDir>/standalone/sbom/application.cdx.json`. Generation errors fail the build.
The standalone artifact and Docker image include this file; Core CI also uploads
it as a build artifact. The Docker release workflow installs pinned Syft, catalogs
the newly built image by digest for both amd64 and arm64, and uploads CycloneDX
and native Syft JSON artifacts. Image SBOM generation errors fail that build job.
This post-image step runs in the release workflow, not inside a bare local
`docker build` invocation.

For ad-hoc generation outside the build:

```sh
mkdir -p sbom
npm run --silent sbom > sbom/application.cdx.json.tmp && \
  mv sbom/application.cdx.json.tmp sbom/application.cdx.json
npm run --silent sbom:image -- docker:vansrouter:0.91.22 \
  --source-name vansrouter-image --source-version 0.91.22 \
  --output syft-json=sbom/image.syft.json \
  > sbom/image.cdx.json.tmp && mv sbom/image.cdx.json.tmp sbom/image.cdx.json
```

Replace the image reference and version with the exact release. Use an immutable
image reference where available. Both commands emit CycloneDX 1.5 JSON; `--silent`
keeps npm's banner out of the output. The additional native Syft JSON preserves
image-source metadata that the CycloneDX conversion can omit. Generated `sbom/`
files are excluded from Git and the Docker build context.

The application SBOM uses `package-lock.json` with development dependencies
omitted and production optional dependencies retained. It describes the npm
lockfile, not the installed pnpm tree or traced Next.js bundle. The image SBOM
catalogs the selected image's OS packages, npm packages and embedded Go modules.
Generate separate image inventories for each released architecture. Keep
application and image projects/versions separate in any later DTrack imports.
License metadata does not establish policy compliance or release approval.

Local verification on 2026-09-15: npm emitted 189 production dependency records,
all with license metadata and package URLs. Syft 1.51.1 cataloged 479 package
records from the Linux arm64 `vansrouter:0.91.22-sbom-review` image, including
Alpine packages, Next.js and embedded Go modules. Its CycloneDX output contains
1,004 components including file records; 340 components have license metadata.
Both CycloneDX outputs parsed as 1.5 with unique references and valid dependency
links. These are inventory checks, not vulnerability or policy validation.

`Dockerfile` pins the Node base digest, upgrades Alpine packages and installs
global npm 11.20.0 in the host builder and runtime stage. It rebuilds both
Tailscale 1.102.4 binaries from a SHA-256-verified source archive using a pinned
Go 1.26.8 image. The build upgrades `golang.org/x/crypto` to v0.56.0,
`golang.org/x/image` to v0.45.0 and `github.com/insomniacslk/dhcp` to
v0.0.0-20260719225207-c76316d4aa82. These fixes are not in the upstream 1.102.4
binary archives. Return to upstream binaries when their module inventory covers
these fixes. The custom long version identifies this downstream build.

Monaco's private DOMPurify copy is replaced during `postinstall` with the
installed DOMPurify 3.4.16 ESM source. Both npm and pnpm override its nested
dependency. `TranslatorEditor.js` loads the local editor and local JSON/editor
workers; the loader's default CDN would bypass the patched source. Keep the
private sanitizer instance separate because Monaco modifies its hooks.

Keep `package-lock.json` committed for the application SBOM and npm validation.
The Docker builder uses `pnpm install --frozen-lockfile`; keep `pnpm-lock.yaml`
in sync too. The native stage uses its separate `docker/native-deps/package-lock.json`
with `npm ci --ignore-scripts`, then installs the checksum-verified SQLite binary.
Review each lockfile with its corresponding package manifest.

For a runtime update:

1. Update the Node digest/npm version as needed. When changing Tailscale, update
   the source archive checksum with `TAILSCALE_VERSION`, review the Go dependency
   upgrades and toolchain digest, and verify every supported architecture.
   Overriding only the version will fail checksum verification.
2. Keep npm/npx: PXPIPE installation and updater paths use them at runtime.
   Keep both Tailscale binaries and existing paths. Check for persistent
   `/app/data/bin` overrides, which may supersede bundled binaries.
3. Build under a new image tag. Verify native SQLite, npm install/ci/npx as the
   node user, and Tailscale userspace daemon/socket startup. Repeat relevant
   router staging checks. Only Linux amd64 was exercised for this release.
4. Upload to staging and use Artifact Keeper for vulnerability scanning. Record
   the completed scan ID, image digest and remaining findings. Do not install
   or run a separate local/host scanner for this workflow.
5. Promote the verified image through the deployment workflow. Preserve the
   existing data volume, back it up, and check health and authenticated traffic.

Builds are not byte-for-byte reproducible: `apk add` and `apk upgrade` use the
current Alpine repositories. Record and
deploy the tested image digest; do not overwrite an already published tag.

### Staging remediation, 2026-09-16

Built Linux amd64 from base commit `7466e144` plus the dependency/security changes
above. Published `pcc-staging/vansrouter:0.91.22-7466e144-security.2`, digest
`sha256:a8c81a6abd113685de7aab6696a6aeb906204be7b57212cbd9fb9f929c6eb540`.
This image was scanned in staging, then deployed unchanged on 2026-09-16 as
recorded below. Deployment does not resolve the remaining findings.
The publisher cannot request scans (AK returns 403). The administrator-triggered
verification scans completed, starting at 2026-09-16 15:34:10 UTC:

| Source | Verification scan ID | Result |
| --- | --- | --- |
| Trivy | `8c34fe8e-3ec8-4392-8ac5-f1a029e5b051` | Completed: 2 high, both GO-2026-5932; down from 31 findings |
| Grype | `8cf1845d-e4c4-4575-b87c-ca2cf237b687` | Completed: 3 medium, all CVE-2025-60876; down from 6 findings |
| Dependency | `649c308a-2751-445d-aa5e-2c01694dfeb9` | Completed: 0 findings; does not replace image scanning |

No new component/advisory pairs appeared in either image scanner. The reported
DOMPurify, x/image and fixable x/crypto findings are absent. The separate
`not_applicable` result is not clean-scan evidence. Registry metadata still
matches the published candidate digest. Remaining findings were not suppressed.

The baseline `0.91.22-7466e144-security.1` results were:

| Source | Scan ID | Result |
| --- | --- | --- |
| Trivy | `61ce0017-ea34-4052-a6cb-731b33075dfc` | Completed: 0 critical, 6 high, 21 medium, 4 low |
| Grype | `572d1387-9021-444d-9d15-7e468bea0996` | Completed: 0 critical, 3 high, 3 medium |
| Dependency | `16efdabc-342f-4dcd-87f7-7f56e391c273` | Completed: 0 findings; does not replace image scanning |

These scans started at 2026-09-16 14:27:27 UTC. Counts overlap and are not a
unique vulnerability total. Original findings were not acknowledged/suppressed.
The image source inventory and version-specific DTrack mapping are recorded in
`security-inventory.yaml`.

Validation: Docker build, native SQLite query, health/version, login, migrations,
npm install/ci/npx as the node user, and Tailscale userspace daemon/socket startup
passed. `go version -m` on both image binaries confirms the upgraded modules.
The GHSA-55q2-fjhq-7xh7 browser reproducer executed with DOMPurify 3.2.7 and did
not execute with 3.4.15; ordinary headings/links survived sanitization. Monaco's
private sanitizer matches the official patched ESM bytes. Before and after
`npm test`: 3164 passed, 5 failed, 82 skipped, with identical failure names. The
five failures are macOS/Linux header snapshots and `/var` versus `/private/var`
deployment assertions. Opt-in provider integration tests were not enabled.
Chrome checks passed for local editor/worker loading, JSON formatting and
diagnostics, plaintext editing and theme switching, with jsDelivr blocked and
no page exceptions. The missing `vllm.webp` (404) and model-less translation
request (500, `startsWith` on undefined) reproduced identically on both baseline
and candidate images; those unrelated defects remain. Desktop and mobile
screenshots were captured; mobile layout polish was not part of this patch.

Remaining findings and coverage limits:

- BusyBox CVE-2025-60876 has no fixed Alpine package in the Grype result; it is
  unresolved. Alpine v3.24's current security database also lists no fix for this
  CVE. Updating the Go/npm dependencies does not fix it.
- GO-2026-5932 covers the unmaintained `golang.org/x/crypto/openpgp` packages.
  Linux amd64 dependency traversal for both rebuilt commands contains none of
  those imports. Repeating `go list -deps` in the cached Docker Tailscale stage,
  using the pinned Go 1.26.8 toolchain with `CGO_ENABLED=0 GOOS=linux GOARCH=amd64`,
  checked 828 package imports and confirmed their absence. Trivy's two high
  module-level findings therefore do not identify linked OpenPGP code in these
  binaries. The findings remain visible in AK.
- DTrack's candidate findings endpoint returned 43 rows while its current metrics
  recorded 23 findings (14 high, 5 medium, 4 unassigned). All 43 rows were checked
  against upstream OSV ranges: 41 are outside the affected ranges; the other two
  are the OpenPGP advisory above. The baseline had 60 endpoint rows and 32 metric
  findings. These reporting discrepancies were not suppressed or counted as
  vulnerabilities fixed by this patch. The DHCP advisory is absent from the
  candidate findings.
- DTrack's candidate BOM import timestamp is 15:34:44.252 UTC and its recorded
  vulnerability analysis timestamp is 15:34:46.338 UTC on 2026-09-16. It reports
  219 license-policy rows (117 allowlist checks, 102 empty/custom license-expression
  checks) and two security-policy rows, versus 221 license and three security
  rows for the baseline. These remain open; package upgrades do not establish
  license compliance. No policy was relaxed.
- Persisted `/app/data/bin/tailscaled` can override the bundled daemon. Existing
  volumes require separate binary inspection before rollout. The srv0 rollout
  confirmed that no persisted override exists. Only Linux amd64 was built/tested; live
  Funnel authentication/traffic and other architectures were not exercised.

### Production deployment, 2026-09-16

Source commit `7685b034` was pushed to `pcc/codex/writing-plugins`. A separate
committed-tree Docker build completed successfully; deployment retained the
exact previously scanned image rather than substituting the rebuilt artifact.
The production Compose image is pinned to
`registry.pcc.fyi/pcc/vansrouter:0.91.22-7466e144-security.2@sha256:a8c81a6abd113685de7aab6696a6aeb906204be7b57212cbd9fb9f929c6eb540`.

Administrator promotion created production artifact
`c725a27b-aab9-4422-9b17-7f3062eefab1`. The Docker API initially lacked the
manifest after promotion. Pushing the identical image through Docker retained
its digest, and a normal Docker pull on srv0 succeeded before activation.
This verifies this image's availability, not historical promoted images.

Production container `9router` became healthy. Public version returned
`0.91.22`, health returned `{"ok":true}`, and `/dashboard` returned 307 to
`/masuk`. SQLite integrity returned `ok`; authenticated `/v1/models` returned
200 with 33 models. OIDC initiation returned 307 to `https://sso.pandino.co`.
API-key requirements, OIDC settings, and Caveman/Ponytail ultra settings matched
the predeployment baseline. The original `9router_9router-data` volume remains
attached. Full human OIDC sign-in was not tested.

Before activation, a full volume backup and a verified SQLite online backup
were uploaded to `r2:pcc-9router/backups/pcc-soho-srv0/` as
`9router_9router-data_13.tar.gz` and
`predeploy-0.91.22-security.2-20260916.sqlite.gz` respectively.
Remote baseline, verification output, database backup, and previous Compose
configuration are retained in
`/home/pcc/builds/vansrouter-0.91.22-deploy.Yv5s3m`.
Rollback uses `compose.previous.yaml` and the cached
`registry.pcc.fyi/pcc/vansrouter:0.91.21-writing.2`, preserving the same volume.

The fresh macOS suite reported 3164 passed, 5 failed, 82 skipped, matching the
recorded baseline failures. The two affected suites passed in Linux Docker:
189 tests passed. No scan findings or policy violations were suppressed.

### Recorded security result, 2026-09-13

Artifact Keeper scan `c8e269d8-ae12-4a6e-9e5c-07b448650361` for writing.2
reported 6 findings (0 critical, 3 high, 3 medium), down from 128 in writing.1.
This is a historical result, not a claim about today's advisory database.

- Three high findings affected Tailscale's bundled `golang.org/x/crypto v0.54.0`:
  CVE-2026-56855, CVE-2026-56854 and CVE-2026-78662. The scan listed v0.56.0 as
  resolving all three. Updating application npm dependencies cannot fix these
  compiled Go modules; use binaries built with the fixed module.
- Three medium rows were CVE-2025-60876 in `busybox`, `busybox-binsh` and
  `ssl_client` 1.37.0-r31. No fixed Alpine package was listed at validation time.
  The raw-control-character wget issue was reproduced. It remains unresolved.

## Relationship to deployment configuration

The source commits above match the patches used for image
`0.91.21-writing.2`, digest
`sha256:cf476efe166b3f07395ce31851cc8330441d352e597f281cf5abb128843dcee9`.

The separate `pcc-docker-srv0` deployment checkout, under `apps/9router`, still
builds from pinned upstream plus `patches/writing-plugins.patch` followed by
`patches/runtime-security.patch`. Pushing this fork branch does **not** update
that build source. For a future release, either regenerate and validate those
patches or explicitly change the deployment builder to a pinned fork commit.
Do not apply these patches again to this already-patched branch.

That deployment directory contains `WRITING-PLUGINS-VALIDATION.md` (historical
writing.1 evidence) and `IMAGE-SECURITY-REMEDIATION.md` (writing.2 scan and rollout
record). Its rollout record also documents an unresolved registry Docker API
`MANIFEST_UNKNOWN` after promotion. Verify normal pulls before relying on that
registry copy for recovery; a cached image is not proof of registry availability.

Rollback changes the deployed image while retaining the existing `9router-data`
volume. The older version ignores the new settings. Follow the deployment
repository's backup/rollback procedures and `.agent/cicd.md` for upstream release
work; an ordinary fork branch push does not publish a release.
