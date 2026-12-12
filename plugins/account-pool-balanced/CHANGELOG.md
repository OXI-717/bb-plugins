# Changelog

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
