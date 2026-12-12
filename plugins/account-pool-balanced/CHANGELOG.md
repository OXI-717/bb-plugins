# Changelog

## 0.4.131

**Before upgrading**, make and verify a separate private backup of `account-egress-v1` from BB `plugin_kv`. Older readers cannot load `z1:` values. Reconcile later changes and restore compatible state before rolling back.

- Recognize early Codex overloads in streams with service metadata and headers, even when Content-Type is missing (#382). Service headers are neither forwarded as HTTP headers nor logged.
- Count each early overload once per upstream attempt for circuit breaker health, regardless of retry eligibility. Record circuit openings and the first reserve dispatch in the request journal.
- Losslessly compress large egress decision maps in a single write. Expire routes by age only when both last use and confirmed thread deletion are more than 30 days old.

## 0.4.130

- Count each completed Codex response once, whether it arrives as SSE or JSON (#380). A stream ending without a completion event no longer counts as success.
- Detect overloads across fragmented SSE frames regardless of the reported content type. Opt-in retries use a bounded buffer and deadline. Scoped clients keep their original account and egress profile version.
- Use a circuit breaker to avoid overloaded routes. Only authenticated internal threads with portable, unbound text input can switch to an explicit project reserve.
- Shorten the update pause by running preflight checks before `--pause-sessions` takes effect. Add `--pause-sessions --stop-warm-native` for verified idle shutdown and log phase timings, including the full pause.

## 0.4.129

- Buffer up to 512 KiB or 64 chunks before output for opt-in Codex overload retries (#378). Default limits are unchanged.
- Record `retry_skip_reason` in the stream journal for each observed overload.
- Allow eligible internal BB threads to retry once on a reserve account. Scoped external clients stay on their original account and egress profile.

## 0.4.128

- Allow local Claude catalog fallback during initial authenticated machine discovery when project rules exclude all enabled accounts (#375).
- Isolate pooled OpenCode Go credentials from saved logins and report quota exhaustion to authenticated threads.
- Support authenticated GET catalog requests for Go and Z.ai, honor project restrictions for AGY catalogs and keep Grok routing isolated.
- Retain hourly Codex overload counts by account, model and error code. Diagnostics show totals and omitted counts.

## 0.4.127

- Preserve scoped Pooler credentials when the remote BB proxy replaces Authorization (#373). Native admission accepts the dedicated pool header and keeps legacy Bearer support for direct clients.
- Pass the dedicated header to Claude Code and through the Cursor gateway. Add a loopback bridge for pooled Grok and OpenCode sessions. Follow the [remote launcher instructions](docs/remote-admission.md) after updating the server.
