# Changelog

## 0.1.33

- Setting up agent access works again with recent versions of 1Password CLI (seen with 2.40 and 2.41). They word the refusal of a write by a read-only account differently and exit with 12, so the check of the reader ended with `probe-inconclusive`. Only the exact text of the refusal counts, and only when the test item did not appear; any other failure still blocks activation.
- Projects left in `needs-review` for this reason can be finished with `bb oxi-op automate --resume-only`: it uses the saved tokens and issues no new accounts.
- A project that needs review now also has `detail`, a fixed code of the step that failed, for example `item-create-exit-12` or `vault-create-exit-1`. It never contains the output of the CLI.

## 0.1.32

- Command output conceals a key also in base64 (standard and URL-safe, with or without padding, inside a longer encoded text), hexadecimal, percent-encoded and JSON-escaped form, and at the cut end of a long output. Values shorter than 6 bytes are concealed only as they are, so that ordinary output stays readable.
- The documentation says plainly what this gives: protection against accidental printing. The command receives the key and can do anything with it, so keep only narrowly scoped keys in automation vaults.
- The broker service no longer serves vault deletion and service accounts. `tidy`, `automate` and `connect-many` keep working: for these calls the plugin starts `op` itself on the owner Mac after the same approval, and macOS or 1Password can ask for confirmation again.
- If you use the broker, update the plugin first, then replace `op_broker.py` on the Mac and restart its service.

## 0.1.31

- Listing agent keys again (`oxi_op_keys`, `bb oxi-op keys`) costs one `op` call when nothing has changed, instead of one per item plus one. The list of items is always requested from 1Password; field names of items with the same version and date come from the memory of the machine, and only new and changed items are read. The memory never holds values, is separate for each project, profile, machine, vault and service account, and is emptied by `cache-clear`, by writes through the plugin and by settings changes. `cacheTtlSeconds` 0 turns it off.
- A key list is refused by a daily limit only if the items that must be read do not fit, not the whole vault.
- Key lists bypass the cache of `op` itself, so a change made in 1Password is seen by the next list.

## 0.1.30

- An open window follows a language chosen in another OXI plugin or in another tab at once, without a reload, and keeps the values already typed (#605).

## 0.1.29

- The window that approves a secret or accepts a new one is available in Russian and English. It follows the browser language, and a choice made with RU/EN is remembered and shared with other OXI plugins. Both languages name the same vaults, items, machines and commands; a purpose written by a person or an agent and the command itself are not translated. The line above the window shows the action in both languages (#594, #598).
- An item with a very long title no longer fails to open the window: the line above it shortens the title, and the window shows it in full (#598).
- Access rules, commands and result codes are unchanged.

## 0.1.28

- The plugin page has a short overview and its own icon instead of a lightning bolt. The recommended stack moved to the README, which now names the same BB version as the package.

## 0.1.27

- Add one hard limit on the service-account `op` calls of all projects together in 24 hours (`totalDailyUpstreamHardLimit`, 900 by default, `0` disables it) on top of the project limits. Calls are set aside in both limits before the work starts and settled by what `op` really did, so parallel commands cannot pass a limit; warm cache hits and `--fallback-desktop` keep working with every limit used up (#533).
- Keep the last calls below that limit as an emergency reserve (`totalDailyUpstreamEmergencyReserve`, 100 by default, `0` disables it). Only `exec --use-emergency-reserve` (`useEmergencyReserve: true` in `oxi_op_exec`) can open it, and once ordinary calls are used up the owner must approve a card with the whole command for that one start. The option lifts neither the shared nor the project limit, is refused in automation-originated threads (`reserve-not-in-automation`), cannot be combined with `--fallback-desktop` or a desktop profile, and is marked in the operation history (#533).
- Name the limit that was in the way: `account-reserve-protected` when only the reserve would cover the work and `account-budget-exceeded` when the shared limit has no room, next to the unchanged `project-budget-exceeded` (#533).
- Report the shared limit, the reserve, calls in flight and calls left for ordinary and emergency work in `budget24h` of `status` and `diagnose`; `totalState` can now also be `reserve` or `exceeded`. Existing settings, `budget24h` fields and project limits stay as they were. With the new defaults ordinary work of all projects together stops at 800 calls in 24 hours (#533).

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
