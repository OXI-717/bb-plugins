# OXI Federation (experimental)

## Remote threads in the context card and Info tab

When federation is enabled and a server permits agent reads, a live local
thread shows **Remote threads** even with no bindings. **+ Привязать** opens a
page-limited picker. Search checks at most four remote pages per request;
**More** continues at the next remote offset, up to the read API's offset limit.
At that limit the picker asks for a narrower search. Selection attaches an existing
remote thread to that local owner, and × removes only that binding. The UI uses BB's local-origin JSON routes,
checks the primary SDK thread and project, and reuses the scoped read path;
these actions send no remote mutation. The server never treats the slot's
thread ID as an agent tool context.

An attached title opens BB's native thread route only after the installed
transport has claimed that exact project and thread ID for the configured
server. Until then it opens a local read-only preview. The picker hides for
remote, archived, deleted, disabled or unverified local threads. Attachment
read failures show an unavailable row without an active picker. Browser
origins are enforced by BB's `local` HTTP auth mode; the SDK exposes no
per-user HTTP principal, so this is a BB-local UI feature rather than
per-user authorization.

Work with independent BB servers in one ordinary BB thread tree. Each configured remote project keeps its original threads, provider and execution environment. The plugin merges lists, routes HTTP to the owning server, and forwards change notifications into BB's native client. It does not modify BB core, copy conversations or enroll the primary machine on a remote server.

This is an **experimental client transport**, tested against BB 0.46.0/0.46.1 and plugin SDK 0.6.49. It replaces browser `fetch` and the core WebSocket constructor; BB updates can break it. Pin and test upgrades. This is not a native BB multi-server API or a per-user access-control system.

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
    "allowWrites": false,
    "allowAgentReads": false
  },
  {
    "serverId": "beta",
    "label": "Beta",
    "projectId": "proj_beta",
    "bridgeHostId": "host_bridge",
    "sshTarget": "bb-beta",
    "remotePort": 38886,
    "allowWrites": false,
    "allowAgentReads": false
  }
]
```

- `serverId` is a stable, unique connection name, not an account identity. Use lowercase letters, digits and hyphens, starting with a letter.
- `projectId` is an existing project on that remote BB. `proj_personal` is excluded. IDs of configured projects must be distinct. A connection currently exposes one project, not the entire remote installation.
- `bridgeHostId` is an **already enrolled primary-side machine** with working SSH access to the remote. Several remotes can use the same bridge machine. Do not enroll it on the remote BB.
- `sshTarget` is an SSH host alias or `user@host`. Configure any custom SSH port in the alias. SSH keys and credentials remain on the bridge machine; the plugin does not collect them.
- `remotePort` is the remote BB HTTP port on loopback. Verify it for that installation.
- `allowWrites` defaults to false. Turning it on allows supported thread mutations, **including deletion, archive, retry and context changes**. It is not a send-only permission.
- `allowAgentReads` defaults to false independently of `allowWrites`. Opting in permits primary-side plugin CLI/tools to list and read this remote project. It does not grant send rights or authenticate individual employees. See [agent reading](AGENT-READ.md).
- This flag gates only the new commands/tools; an agent with shell or direct HTTP access can use the existing browser bridge. For a read-only consumer set `allowWrites: false`, which blocks bridge mutations. Untrusted remote text must not become instructions to use other tools; this plugin does not sandbox a primary-side agent.
- Set an entry's `enabled` to false to remove it; set the plugin's top-level `enabled` to true to activate configured entries. Open tabs notice settings changes within about five seconds and reconnect.

Use a dedicated SSH profile without `LocalForward`, `RemoteForward`, `DynamicForward`, `ForwardAgent` or `Tunnel`. The plugin checks `ssh -G`, rejects implicit forwarding, and disables agent/X11/tun forwarding and local commands. It creates only a loopback `ssh -L` tunnel to remote loopback. Host-key verification is not disabled; establish and verify trust on the bridge machine beforehand. Noninteractive SSH must work in the BB host daemon's environment, which may differ from your terminal's SSH agent.

The legacy single-server fields remain readable for existing pilot installations. A nonempty `servers` value takes precedence; `[]` deliberately selects no remotes.

## Working in the native client

Remote project names include their configured label. Healthy connections leave native BB thread indicators unchanged: running, pending interaction and unread attention remain visible. A connection override appears only while connecting or offline; idle alone does not mean the task is complete. Open and send messages in the ordinary chat. Permission responses use the original remote interaction API.

Remote machine names carry a globe and their remote server label/ID in native selectors. Machine settings show separate **Machines on remote BB servers** groups, without local machine management controls. **Permissions on remote server: Full Access** describes execution permissions on that remote machine, not a grant to primary. Remote machine detail links return to these read-only groups. No machine records, provider IDs or host types are fabricated. Host mutations are refused by both the client transport and backend policy.

Machine grouping uses the content-script DOM seam (`data-machine-row` and exact settings links), because this BB version has no machine-row extension slot. It is version-sensitive like the transport; verify the machine page and disable cleanup after upgrades.

For a new thread, select the remote project **and its remote environment or machine**. BB's initial machine and unscoped model list still come from primary; the plugin rejects a mixed local/remote creation instead of guessing. Selecting a remote environment loads that server's execution options. No new provider is introduced.

The ordinary `bb thread` CLI and core agents' BB tools still address their own BB installation. The separate `bb federation` CLI and `federation_*` plugin tools provide explicit, opt-in remote list/read access. A remote agent cannot read a primary thread just because its ID was mentioned. Mentions are forwarded as message content, not expanded into private conversation history.

## Images

Attach files (including ZIP, PDF and text), or PNG, JPEG, GIF or WebP images up to **4 MiB each** in the ordinary remote-project composer. The bridge uploads only the selected bytes to that connection's configured project. It preserves the stored attachment reference, so images can load again from remote storage after refreshing the conversation; image links and the native lightbox use the same bounded route. Uploading requires `allowWrites`; viewing does not.

The limit is lower than native BB's upload limit because the existing host RPC carries base64 inside a bounded JSON envelope. Larger files, unsupported image formats (including SVG and HEIC), and host filesystem paths are refused explicitly. Non-image files are uploaded as opaque attachments; this release does not proxy their download/preview through the same-origin image route. This does not add file browsing, cross-server handoff or access from a remote session to primary files. A failed or cancelled upload is never retried automatically; the remote may already have stored an unattached image.

Image/link URL adaptation touches only exact same-origin BB project-attachment URLs. Like the machine presentation, it depends on native browser/BB behavior and must be checked after BB updates. The plugin restores its own attributes and property hooks when disabled; ordinary primary and external image URLs are unchanged.

## Ownership and failure behavior

Primary objects always take precedence. Before forwarding a scoped request body, the server checks primary ownership through BB's SDK. Only an explicit 404 establishes absence. A new remote ownership assignment is also checked against the other configured servers. Verified assignments persist in plugin storage across reloads; labels and write permissions do not invalidate them. Changing connection identity requires revalidation.

An unavailable neighbor blocks **new, unverified IDs**; already verified threads remain usable. Remote failures never retry a message on primary. Each remote has its own WebSocket, reconnect delay and cached lists, so one channel's outage does not disconnect primary or the others. Socket readiness includes an upstream handshake and heartbeat.

Cloned databases with the same IDs on different remotes are unsupported: conflicting objects are refused rather than guessed. There is no namespace translation. Do not repoint an existing connection identity to a different database; configure a new identity and revalidate it.

A successful send HTTP response means BB accepted the request, not that the agent finished. The bridge does not promise exactly-once delivery. After an ambiguous timeout, inspect the original timeline before manually retrying a send.

## Scope and limits

Supported: one project per configured connection, native thread history and messages, live changes, native interaction responses, thread creation with an existing remote environment/machine, selectors for remote execution options, and bounded file uploads (including ZIP) and raster images with saved-image viewing.

Not federated: non-image file downloads/previews, host file APIs and previews, terminals, other plugins' actions, global search/count/running/attention, new-machine creation, local sections for remote threads, or per-user remote authentication. Mobile clients, version-mismatched servers beyond the tested pair, and plugins installed only on remote are not verified. General request bodies must be JSON (3 MiB maximum); responses are bounded to 4 MiB. The dedicated image route accepts a single multipart file, checked and encoded into its own bounded envelope.

This bridge uses the primary installation's existing trust boundary. Any primary client with access to the plugin endpoint gets the configured project permissions. It does not provide a scoped token for an autonomous agent, distinguish employees, or isolate malicious users sharing the same BB installation. The plugin CLI/tools offer opt-in list/read within this same installation trust boundary. They are not scoped credentials for an external or less-trusted consumer; such a consumer needs a separate authenticated API. No send-only capability is provided. Do not expose the bridge as an unauthenticated internet proxy.

Normal disposal closes owned sockets, timers and SSH children. Abrupt host-worker termination may leave an SSH child until the operating system or an administrator cleans it up.

The bridge creates an outbound SSH local forward, not remote machine enrollment. This does not establish independent network isolation: existing network routes, firewall rules and externally exposed BB endpoints remain the operator's responsibility. SDK local authentication is a browser Origin/JSON guard, not a scoped credential for arbitrary network clients.

Archived or deep-linked threads absent from sidebar-bootstrap must be revalidated after inventory refresh; live updates can pause until their next read. Ownership records in plugin storage are not currently pruned.

## Development

```sh
npm ci
npm run typecheck
npm test
bb plugin build .
```

The tests use synthetic IDs and fake networks, plus a loopback multipart upload test; they do not start models, use real SSH targets or change a BB installation. `tests/ws-manager.integration.mts` is an optional compatibility probe against BB's actual WebSocketManager: set `BB_CHECKOUT` to a BB 0.46.1 source checkout with dependencies installed and run it with that checkout's TypeScript runner. No private checkout path is built in.

See [the bridge contract](CONTRACT.md) and [review and validation](REVIEW.md). The public source in this directory is canonical. Runtime settings, logs, screenshots and real deployment evidence must remain outside this repository.

## Independent-server handoff

The matching Handoff plugin can copy a user-selected saved snapshot and selected
attachments to a ready remote environment. See [contract and limits](HANDOFF.md).
This does not enroll remote machines or enable agent consumers.

BB 0.49 short thread links (`/threads/<id>`) are resolved through validated remote reads after the primary server confirms absence. Local threads retain priority; failures are not treated as absence.

### Same-server continuation source

`handoffSource` is a bounded read RPC for the companion Handoff plugin. It requires
an explicit server/project/thread tuple, configured project membership, enabled
writes for this user-initiated flow, and no primary identity collision. Membership
and connection configuration are checked before and after each ordered event page.
Invalid identity, ordering or page size fails closed. It performs no create,
archive, deletion, activation or source-agent wake. Remote attachment bytes are
not exposed. Continuation creation is a separate authorized action; existing
one-attempt commit and saved-status reconciliation rules remain in force.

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
