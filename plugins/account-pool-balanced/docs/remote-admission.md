# Pool authentication on remote BB hosts

The BB machine proxy can replace `Authorization`. A pooled client can carry
its issued credential in `x-bb-account-pool-token`. When present, this header
takes precedence even if it is empty or invalid. Pooler verifies the credential
and its scope. The machine bearer alone cannot authorize a pool request.

## Delivery order

1. Update the server plugin. Start fresh sessions for the new environment.
   Codex needs a bridge that maps `CODEX_POOL_AUTH_TOKEN` to the dedicated
   header. Claude Code uses `ANTHROPIC_CUSTOM_HEADERS` for messages and
   model discovery. The Devin launcher already sends the dedicated header.
2. Update the [native launcher](native-agy.md) and the separate
   [Cursor gateway](cursor-paths.md) on the machines that run them.
3. For pooled Grok and OpenCode on remote hosts, install
   `scripts/acp-pool.mjs` from the same package on the host. It requires
   Node.js 22 or later. Compare its SHA-256 with the package before use.

## Grok and OpenCode

Use launchers in a BB-only executable directory ahead of the original
commands in the remote daemon's PATH. Keep the original executables and
the provider IDs. Pin the absolute paths of Node, the installed script and
the original commands at installation time. Keep this directory out of the
interactive shell's PATH. The following examples use shell variables for
those paths. Never forward a credential in an argument.

For the built-in Grok provider, the launcher named `grok` should run:

```sh
if [ "$1" = agent ]; then
  exec "$NODE" "$BRIDGE" "$REAL_GROK" "$@"
fi
exec "$REAL_GROK" "$@"
```

For the pooled OpenCode routes, the launcher named `opencode-route`
should run:

```sh
if [ "$1" = --pool-only ] && [ "$3" != --bb-models ]; then
  exec "$NODE" "$BRIDGE" "$REAL_OPENCODE_ROUTE" "$@"
fi
exec "$REAL_OPENCODE_ROUTE" "$@"
```

The original commands must be named `grok` and `opencode-route` and live
outside the launcher directory. Keep `--pool-only` first, followed by
`opencode-go`, `opencode-opendesign`, `opencode-zai`, `opencode-neuraldeep`,
`opencode-kimi` or `opencode-kimi-highspeed`, then `acp`. The catalog-only OpenCode command
reads its static model list without opening a session.

The bridge requires the exact provider mount under the BB loopback
origin. It generates a fresh local key for each launch and replaces the
provider key and URL in the child environment. Only authenticated requests
to listed paths reach the proxy. The bridge refuses redirects and exits
with the child. Keep HTTP debug tracing disabled.

Grok takes its address from `GROK_CLI_CHAT_PROXY_BASE_URL` or, in newer
versions with an API key, from `GROK_XAI_API_BASE_URL`. Pooler and the bridge
set both. A bridge installed before 0.4.179 sets only the first one, so Grok
gets 401 through it: install the current `scripts/acp-pool.mjs`.

Verify model discovery and one streamed turn per enabled provider. Check
the selected account, Guard decision and stream completion in the pool
journal. To roll back the launchers, restore the previous BB-only command
paths and start a fresh session.

The OpenCode Go bridge gives the child a dedicated, persistent
`XDG_DATA_HOME` under the user's data directory. This keeps interactive
saved connections from overriding the fresh loopback key. For OpenCode v2,
the bridge runs Go `api` calls with `--standalone` so BB reads and updates
session permissions in that same database even when an interactive background
server is running. The ACP launch command itself is unchanged. Sessions created
in the interactive profile are outside this profile. Keep the pooled profile
free of manual logins. A stale key still gets a local 401. The bridge refuses
to launch if the parent pool key is duplicated in the child environment or
arguments. Authenticated Go threads receive a terminal 400 with a pool
error code when all usable accounts are quota blocked.

For the initial Claude catalog request, BB can use its local fallback when
project restrictions exclude every enabled account. The hub returns an
empty, non-cacheable 404 for this authenticated machine request without a
thread or project. The hub never selects a restricted account for discovery.

BB 0.52 resolves provider environment entries for catalog launches with
both thread and project unset. A workspace can still affect the catalog
cache key. Verify the returned model list and bridge errors even when the
process exits successfully. A Claude 404 uses the CLI initialization
models. Codex needs a usable model list from its configured provider.

OpenCode can use a separate listing command. For clients that query the
gateway directly, Go, OpenDesign, Z.ai and NeuralDeep accept authenticated GET model
requests. The existing Go and Z.ai POST paths remain available. With Grok
routing enabled, missing accounts keep the isolated profile and the pool
route so the gateway can report `POOL_NO_ACCOUNTS`.
