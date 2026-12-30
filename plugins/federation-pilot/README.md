# OXI Federation [Experimental]

Requires BB 0.50.1+ (Plugin SDK 0.6.157+) and SSH access between the machines.

## Remote threads in the context card and Info tab

When federation is enabled and a server permits agent reads, a live local
thread shows **Remote threads** even with no bindings. **+ Attach** opens a
page-limited picker. Search checks at most four remote pages per request;
**More** continues at the next remote offset, up to the read API's offset limit.
At that limit the picker asks for a narrower search. Selection attaches an existing
remote thread to that local owner, and × removes only that binding. The UI uses BB's local-origin JSON routes,
checks the primary SDK thread and project, and reuses the scoped read path;
these actions send no remote mutation. The server never treats the slot's
thread ID as an agent tool context.

Clicking an attached title verifies its server, project and thread through the
configured read bridge and opens it inside BB. This also works before the
remote project has been opened in the sidebar. If verification fails, the
attachment shows an inline error. The picker hides for
remote, archived, deleted, disabled or unverified local threads. Attachment
read failures show an unavailable row without an active picker. Browser
origins are enforced by BB's `local` HTTP auth mode; the SDK exposes no
per-user HTTP principal, so this is a BB-local UI feature rather than
per-user authorization.

Work with independent BB servers in one ordinary BB thread tree. Each configured remote project keeps its original threads, provider and execution environment. The plugin merges lists, routes HTTP to the owning server, and forwards change notifications into BB's native client. It does not modify BB core, copy conversations or enroll the primary machine on a remote server.

This is an **experimental client transport**, built and checked against BB 0.50.1 and plugin SDK 0.6.157. It replaces browser `fetch` and the core WebSocket constructor; BB updates can break it. Pin and test upgrades. This is not a native BB multi-server API or a per-user access-control system.

## Install

On the primary BB installation:

```sh
bb plugin install git:https://github.com/OXI-717/bb-plugins.git@^0.2.2 --subdirectory plugins/federation-pilot --tag-prefix federation-pilot/
```

Or add the `oxi-public` marketplace and install `federation-pilot@oxi-public`. The plugin starts disabled. Configure it on the primary server; no plugin installation on the remote BB is needed.

## Configure arbitrary remote servers

Open the plugin settings. `servers` is a JSON array, with one independently selected project per entry and up to eight entries. Replace these synthetic examples with your own IDs and SSH profiles:

```json
[
  {
    "serverId": "alpha",
    "label": "Alpha",
    "projectId": "proj_alpha",
    "bridgeHostId": "host_bridge",
    "sshTarget": "bb-alpha",
    "remotePort": 38886,
    "permissions": ["list", "read"],
    "allowAgentReads": false
  },
  {
    "serverId": "beta",
    "label": "Beta",
    "projectId": "proj_beta",
    "bridgeHostId": "host_bridge",
    "sshTarget": "bb-beta",
    "remotePort": 38886,
    "permissions": ["list", "read"],
    "allowAgentReads": false
  }
]
```

- `serverId` is a stable, unique connection name, not an account identity. Use lowercase letters, digits and hyphens, starting with a letter.
- `projectId` is an existing project on that remote BB. `proj_personal` is excluded. IDs of configured projects must be distinct. A connection currently exposes one project, not the entire remote installation.
- `bridgeHostId` is an **already enrolled primary-side machine** with working SSH access to the remote. Several remotes can use the same bridge machine. Do not enroll it on the remote BB.
- `sshTarget` is an SSH host alias or `user@host`. Configure any custom SSH port in the alias. SSH keys and credentials remain on the bridge machine; the plugin does not collect them.
- `remotePort` is the remote BB HTTP port on loopback. Verify it for that installation.
- `permissions` accepts any subset of `list`, `read`, `send`, `spawn`, `stop` and `archive`. Omission grants exactly `list` and `read`. Legacy `allowWrites` is ignored, including when it was true. An explicit empty list grants nothing.
- `allowAgentReads` is a separate opt-in, false by default. Agent discovery exposes only `list` or `read` grants opted in this way. An attachment binding needs `read`. Direct requests to the read proxy, saved images, live updates and the handoff source follow it too; the BB page and other plugins read as before. This is not authentication: to close a connection to every local process, omit `list` and `read` from its `permissions`. See [agent reading](AGENT-READ.md).
- `requireApproval` defaults to false. Either the installation-wide setting or the selected entry can require native BB confirmation before a send or stop. A per-entry false cannot relax the installation-wide requirement.
- To enable native send, grant `send` and set `relayThreadId` to a dedicated existing leaf thread in the same project. The request must come from the owner in a local root thread. Child threads and the first message of a new thread do not authorize a send or stop. This check does not replace `requireApproval`. See [agent actions](LEVEL-B.md) for admission, notification barriers and audit.
- Set an entry's `enabled` to false to remove it; set the plugin's top-level `enabled` to true to activate configured entries. Open tabs notice settings changes within about five seconds and reconnect.

Use a dedicated SSH profile without `LocalForward`, `RemoteForward`, `DynamicForward`, `ForwardAgent` or `Tunnel`. The plugin checks `ssh -G`, rejects implicit forwarding, and disables agent/X11/tun forwarding and local commands. It creates only a loopback `ssh -L` tunnel to remote loopback. Host-key verification is not disabled; establish and verify trust on the bridge machine beforehand. Noninteractive SSH must work in the BB host daemon's environment, which may differ from your terminal's SSH agent.

The legacy single-server fields remain readable for existing pilot installations. A nonempty `servers` value takes precedence; `[]` deliberately selects no remotes.

## Working in the native client

Remote project names include their configured label. Healthy connections leave native BB thread indicators unchanged: running, pending interaction and unread attention remain visible. A connection override appears only while connecting or offline; idle alone does not mean the task is complete. Open the conversation for saved messages and live timeline updates. Interact with approvals and compose on the original BB server.

Remote machine names carry a globe and their remote server label/ID in native selectors. Machine settings show separate **Machines on remote BB servers** groups, without local machine management controls. **Permissions on remote server: Full Access** describes execution permissions on that remote machine, not a grant to primary. Remote machine detail links return to these read-only groups. No machine records or provider IDs are fabricated. When an older remote server omits fields of BB's machine record, the browser copy gets neutral values (no route or warnings, an active lifecycle, the narrowest permission mode); reported values are never replaced. Provider CLI status and install job reads for remote machines are answered in the browser with empty results, and installs stay refused. Host mutations are refused by both the client transport and backend policy.

Machine grouping uses the content-script DOM seam (`data-machine-row` and exact settings links), because this BB version has no machine-row extension slot. It is version-sensitive like the transport; verify the machine page and disable cleanup after upgrades.

Remote execution selectors use the selected remote environment when the route has read scope. Ordinary browser creation, message and mutation requests remain local or receive an explicit federation refusal for a remote target.

The ordinary `bb thread` CLI and built-in tools address their own BB installation. Use `bb federation` and the dedicated native tools for the configured remote scopes.

## Images

Read scope preserves viewing of saved PNG, JPEG, GIF and WebP attachments through the bounded image route. New remote uploads are disabled. The legacy upload endpoint returns a scope error before reading the upload body.

Image/link URL adaptation touches only exact same-origin BB project-attachment URLs. Like the machine presentation, it depends on native browser/BB behavior and must be checked after BB updates. The plugin restores its own attributes and property hooks when disabled; ordinary primary and external image URLs are unchanged.

## Ownership and failure behavior

Primary objects always take precedence. Before forwarding a scoped read, the server checks primary ownership through BB's SDK. Only an explicit 404 establishes absence. A new remote ownership assignment is also checked against the other configured servers. Verified assignments persist in plugin storage across reloads; labels and write permissions do not invalidate them. Changing connection identity requires revalidation.

An unavailable neighbor blocks **new, unverified IDs**; already verified threads remain usable. Remote failures never retry a message on primary. Each remote has its own WebSocket, reconnect delay and cached lists, so one channel's outage does not disconnect primary or the others. Socket readiness includes an upstream handshake and heartbeat.

Cloned databases with the same IDs on different remotes are unsupported: conflicting objects are refused rather than guessed. There is no namespace translation. Do not repoint an existing connection identity to a different database; configure a new identity and revalidate it.

After an ambiguous send or stop outcome, inspect the original thread. A retry with the same key never issues another stop.

## Scope and limits

The bridge serves scoped lists, native thread detail and history, live updates, remote execution selectors and saved raster images. Browser writes, file access, terminals, settings, credentials and interaction responses stay on the original server. Responses are bounded to 4 MiB. Native send and stop have separate admission checks and fixed transports on the primary server.

The bridge uses the BB installation's existing trust boundary. The owner configures outbound project grants. Agents with other network access or shell tools retain those external capabilities.

Normal disposal closes owned sockets, timers and SSH children. Abrupt host-worker termination may leave an SSH child until the operating system or an administrator cleans it up.

The bridge creates an outbound SSH local forward, not remote machine enrollment. This does not establish independent network isolation: existing network routes, firewall rules and externally exposed BB endpoints remain the operator's responsibility. SDK local authentication is a browser Origin/JSON guard, not a scoped credential for arbitrary network clients.

Archived or deep-linked threads absent from sidebar-bootstrap must be revalidated after inventory refresh; live updates can pause until their next read. Ownership records in plugin storage are not currently pruned.

## Recommended Stack

Part of **Stack C · Multi-Host Federation & Automation Control** (project -> thread tree -> federation & automations):

- **[OXI Projects](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-projects)** — pair cross-server sessions with GitHub, Linear, and Jira issue boards.
- **[OXI Session Tree](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-thread-list)** — organize multi-machine and federated threads under per-project machine groups.
- **[OXI Automation Catalog](https://github.com/OXI-717/bb-plugins/tree/main/plugins/automation-catalog)** — inspect scheduled automations across every host in one panel.
- **[OXI Auto Archive](https://github.com/OXI-717/bb-plugins/tree/main/plugins/auto-archive)** *(optional, `oxi-public` only)* — keep long-running workspaces clean safely.

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install oxi-projects@oxi-public
bb plugin install oxi-thread-list@oxi-public
bb plugin install federation-pilot@oxi-public
bb plugin install automation-catalog@oxi-public
# Optional (oxi-public only): bb plugin install auto-archive@oxi-public
```

## Development

```sh
npm ci
npm run typecheck
npm test
bb plugin build .
```

The tests use synthetic IDs and fake networks, plus isolated loopback transport fixtures; they do not start models, use real SSH targets or change a BB installation. `tests/ws-manager.integration.mts` is an optional compatibility probe against BB's actual WebSocketManager: set `BB_CHECKOUT` to a BB 0.46.1 source checkout with dependencies installed and run it with that checkout's TypeScript runner. No private checkout path is built in.

See [the bridge contract](CONTRACT.md) and [review and validation](REVIEW.md). The public source in this directory is canonical. Runtime settings, logs, screenshots and real deployment evidence must remain outside this repository.

## Independent-server handoff

The bounded continuation source and legacy operation status remain available. Remote handoff preparation, upload and creation are disabled. See [handoff compatibility](HANDOFF.md).

BB short thread links (`/threads/<id>`) are resolved through validated remote reads after the primary server confirms absence.

### Connection recovery

The configured bridge machine remains the only SSH origin. The plugin never
moves a bridge to another host, changes authentication or network settings, or
starts an agent to repair connectivity.

Connection status stays in the existing session indicator; no floating panel
is added over the conversation or composer (including mobile screens).
`GET /connections` exposes bridge machine offline, bridge worker unavailable,
SSH unavailable, or remote BB unavailable, plus last successful probe, outage
duration, and next check. A successful probe verifies the configured project identity.
Health probes are single-flight per configured server. Failed probes back off
from one second to a 60-second cap with jitter; healthy connections are checked
every 30 seconds. Pending recovery deadlines are not postponed by user traffic.

A safe GET/HEAD can run at most twice, with a successful health probe before its
one retry. Writes, messages, creates and uploads are never retransmitted after
an ambiguous result. Realtime subscriptions reconnect independently with capped
jitter and catch up via reads; outbound user messages are not queued for replay.

Tunnel reuse checks the SSH child and loopback listener. Broken resources are
replaced at most once per acquisition; concurrent callers share establishment.
The SSH child owns a worker retention lease. Idle cleanup preserves active
WebSockets; idle expiry after socket closure, configuration reconciliation and plugin disposal
release resources. Configuration is inspected every five seconds; reconciliation
only runs when the destination set changes, with at most five attempts after
failure. Socket cleanup and child exits address the exact tunnel generation,
so late cleanup cannot close its replacement. Configuration is revalidated
after waiting for a probe, immediately before any request or upload.

After two minutes of continuous outage, the plugin attempts one standard BB
push notification. Successful delivery suppresses further notices until recovery;
failed delivery can be retried on a later health check. Notification settings
and availability remain owned by the installed push-notifications plugin.
Diagnostics expose categories, never raw SSH stderr.

Synthetic tests cover outage/recovery, single-flight backoff, safe-read retry
bounds, once-only mutation attempts, notification deduplication, pinned tunnels,
and timer disposal. Live bridge failure injection is deliberately excluded.

### BB realtime compatibility

Both single-target and batched subscriptions are routed per verified owner, including
reconnects before sidebar bootstrap. Timeline resume tags stay with their target.
The bridge supports current BB thread-timeline subscriptions and only forwards frames
for a subscribed thread in the configured project. Opening a thread retains native
read/unread behavior; the bridge does not manufacture completion or mark rows read.

Acceptance covers cold load, reconnect, late ownership discovery, native attention
fields, and remote timeline updates. No status overlay is mounted.

Server and host share the request-path guard, including the bounded stop-boundary
metadata read used by BB. Encoded event-name separators are permitted only for that
read; encoded route separators and unrelated query values remain rejected.
