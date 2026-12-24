# Changelog

## 0.1.26

- Add explicit manual emergency fallback `--fallback-desktop` (`fallbackDesktop: true` in `oxi_op_exec`) to read keys from the project's agent automation vault through the same project's `default` 1Password Desktop profile with owner approval and Touch ID when the service account is blocked by rate limits or project budget caps — with zero automatic fallback, zero RAM cache reuse, zero service-account quota consumption, server-side rejection in automation-originated threads (`fallback-not-in-automation`), and fail-closed rejection on disallowed profiles or shared vaults (#528).
- Harden owner-approved `exec` cancellation and route checks: close pending approval cards and abort before `resolveKeys`/`execResolved` when the caller disconnects before approval, reject route changes during approval (`routes-changed`), fix CLI handling of `Cancelled: ...` responses, and record `fallbackDesktop: true` in operation history without secrets (#528).

## 0.1.25

- Add a strictly in-memory secret cache for unattended `service-account` `exec` runs (30-minute default TTL, configurable LRU cap, `Buffer.fill(0)` zeroing on eviction/invalidation/dispose, strict `(projectId, profile, hostId, vaultId, tokenFingerprint, cacheEpoch, item, field)` isolation, permission checks before cache lookup, and single-flight deduplication; interactive and approval-gated profiles are never cached) (#525).
- Add `--refresh` / `--no-cache` with bounded per-item refresh cooldown (default 60 s), `bb oxi-op cache-clear`, instant `cacheEpoch` invalidation on writes and route changes, and sliding 24-hour per-project upstream `op` call accounting with configurable soft/hard limits (`project-budget-exceeded` before invoking `op`, while warm cache hits keep working) plus non-secret `cache` and `budget24h` summaries in `diagnose` and `status` (#525).
- Preserve the real 1Password error code and failure category (`op-rate-limited`, `op-exit`, `key-field`, `invalid-key-reference`, `key-read-failed`, `key-unreadable`) when `exec` or `resolveKeys` cannot read a key, and stop emitting the misleading `"an interrupted write may need recovery"` message on read-only operations (#522).

## 0.1.24

- Make `bb oxi-op diagnose` tolerate offline or unavailable secondary hosts by reporting per-host availability instead of aborting the whole report with HTTP 404 (#495).
- Add `--source-host session|credential` to `bb oxi-op migrate` so cross-host desktop profiles can explicitly choose whether source files are read from the requesting session host or the credential host, with both hosts shown on the approval card (#495).
- Clarify vault inspection failure diagnostics and harden all approval-card fields and multiline tidy notes against control characters, line breaks, and bidirectional override injection (#495).

## 0.1.23

- Support cross-host `bb oxi-op migrate` when the requesting session runs on a different machine (`sourceHost`) than the owner 1Password desktop machine (`credentialHost`), showing both machines on the approval card and keeping the direct local path when they match (#489).
- Stream cross-host `import` files one at a time with per-kind size limits (256 KiB env, 2 MiB document), `O_NOFOLLOW`, SHA-256 verification, and `0700`/`0600` temp-file cleanup in `finally`; verify cross-host `reference` mode with per-file keyed HMAC-SHA256 digests so no plaintext values cross between machines (#489).
- Disable `op` cache on vault checks during migration, distinguish `vault-get-*` / `vault-item-list-*` / `vault-identity` failure stages without leaking stderr, and report `fs-*`/`file-locked` on local file errors (#489).

## 0.1.22

Standardized English marketplace overview with HTTPS links and category/keywords metadata (#476); includes closed-form receipt handling, sanitized errors, and Zod 4.6.6 update (#467).

## 0.1.21

- Check the pending delivery index with one lookup when idle (O(1) storage calls), instead of scanning the entire operation history. Pending notifications survive upgrades and restarts (#444).
- Clean up settled operations in small batches seven days after their last update. Keep unfinished operations, pending deliveries and records that need review (#444).
- Migrate legacy form display receipts and remove the old entries only after saving the latest 20 receipts per project and thread (#444).

## 0.1.20

- Enter up to 12 private fields for Login, API Credential, Password or Secure Note items. The existing Login form still works. Creation uses a private temporary template and verifies the saved fields by ID and section (#417).
- Run a manual service health check with a budget of one or two CLI calls. The optional second call reports available quota and reset information. No background checks are enabled (#417).
- Registry updates check the previous revision, reconcile vault references and verify the replacement before archiving the previous note. The doctor marks incomplete vault checks as unverified (#417).
- A read-only probe now requires a confirmed permission denial and a follow-up check. Diagnostics distinguish process failures, timeouts, cancellations, output limits and broker errors without exposing raw output (#417).
