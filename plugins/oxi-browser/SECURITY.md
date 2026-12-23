# Security boundary

`oxi-browser` is an explicit adapter between BB agents and a local BrowserOS
neo instance (`http://127.0.0.1:9010/mcp` on the configured enrolled host).

## Enforced adapter boundaries

- **Explicit binding required:** Projects and threads receive no browser tools
  unless explicitly mapped in `projectProfiles` or `threadProfiles`. There is no
  fuzzy matching and no fallback to the Default browser profile.
- **Privileged operations denied locally:** `run`, raw CDP, profile/target
  management, saved credential/payment tools, and skill management are omitted
  from discovery and rejected in both server and host policy before any network
  request. No JavaScript regex or parser is claimed as a sandbox.
- **Per-thread session isolation:** Each thread owns an independent MCP session
  and serialized request queue. On HTTP 404, the stale session is retired. Only
  a plain tab listing, which changes nothing, continues once in a new session
  after the same profile is confirmed again. No other call is retried.
- **Errors do not quote arguments:** A refused `pursue` call names the field, its
  rule and, for a label, the reserved word in it. Values, whole labels and
  unknown names stay out of errors and logs.
- **Bounded payloads and timeouts:** Arguments are capped at 256 KiB and
  upstream responses at 6 MiB. Host deadlines are 90s (130s for `pursue`).
- **Loopback-only transport:** BrowserOS remote MCP and external agent
  integrations stay disabled; the BB host adapter connects only to local
  `127.0.0.1:9010/mcp`.

## Limitations

`evaluate_in_page` executes page-context JavaScript inside the assigned browser
tab. Web pages and downloaded files remain untrusted; this plugin is not an OS
sandbox.
