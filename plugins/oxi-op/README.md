# OXI 1Password

Native BB tools for project-scoped 1Password credential intake and configured credential use. Requires BB 0.48+ (Plugin SDK 0.6.104+) and the 1Password CLI (`op`) on the selected enrolled host. Secrets come only from `op`, BB secret storage or host environment variables; the plugin never reads the OS keychain directly.

## Private intake

`oxi_op_store` accepts a public title and profile. Omitting `category` and `fields` opens the original Login form with an optional public `username`. Use the extended form for private usernames. Supply only metadata in the tool request, for example:

```json
{"title":"Example integration","category":"API_CREDENTIAL","fields":[{"id":"credential"},{"id":"recovery","section":"Backup"}]}
```

| Category | Required built-in field | Optional built-in field |
| --- | --- | --- |
| LOGIN | password | username |
| API_CREDENTIAL | credential | |
| PASSWORD | password | |
| SECURE_NOTE | notesPlain | |

Each custom field needs a section ID and is concealed. Use unique field IDs, starting with a letter, followed by letters, digits or underscores (48 characters total). Request 1–12 fields. Enter values only in BB's private form. BB passes them in memory to the selected host. Both direct and broker calls use `op item create --template` with a 0600 file in a 0700 directory removed in a finally block. Independent read-back checks vault, item ID, title, category, field IDs, sections and values. After interruption, inspect history and check the same title before any retry. An existing item with different values is never overwritten.

## Manual service checks

`bb oxi-op service-health --profile routine --budget 2` checks the current project's profile. Budget 1 runs only an uncached vault lookup. Budget 2 also calls `op service-account ratelimit --format=human-readable`, including when the lookup fails. Both calls share a 15-second deadline. The budget counts CLI calls. Provider request counts may differ. The check never lists items or schedules follow-up work. Approval-required profiles still require confirmation.

The [service account limits](https://developer.1password.com/docs/service-accounts/rate-limits/) cover hourly token reads and writes plus daily account usage. The parser accepts the English CLI table with TYPE, ACTION, LIMIT, USED, REMAINING and RESET. Reset times retain the CLI's relative precision. Unsupported output, unavailable counters and missing reset times are explicitly unknown. Zero remaining is a measured value.

A write probe requires an explicit create permission refusal and successful reconciliation before declaring read-only access. Other failures, including incomplete cleanup, block activation. Older hosts without this evidence also require review. The doctor reports `route-unverified` for inconclusive coverage. A desktop visibility list cannot establish deletion.

## Configured operations

`oxi_op_run` executes an owner-configured command using `op run`. The agent selects an operation name, never command arguments or secret references. Command stdout and stderr are discarded; only completion is returned. Approval is required by default. Disable approval only for routine operations you intend to run unattended.

`bb oxi-op run <operation> --profile <profile>` uses the same project scope and approval gate as `oxi_op_run`, including when newly registered agent tools are not yet available in an existing provider session. It accepts only a configured operation name.

Forms resolve the current project, thread and execution machine names directly from BB metadata before contacting 1Password. The invoking project and the configured access label are displayed separately. Unavailable names are explicit. IDs and exact secret references are collapsed under technical details. Set an operation's `label` and `referenceLabels` (environment name mapped to `{ "item": "Example server", "field": "Password" }`) for readable operation and record names; these labels stay in private plugin settings alongside the exact references.

## Configuration

For owner setup, `oxi_op_inventory` or `bb oxi-op inventory --profile <registry-profile> --title <registry-item-title>` first displays a contextual BB approval. Only after submission does it use desktop CLI access to read the configured service registry and return vault metadata matching the registry's IDs. Cancellation never invokes `op`. Prefer native tools: BB resumes the requesting agent when their form completes. A CLI caller must remain connected; a persistent BB terminal preserves the form but does not itself resume an idle agent.

Interactive operations automatically send a safe completion receipt to their original session, through both native tools and CLI; no `--notify` flag is needed after a form. BB can deliver the receipt into an active turn or start a follow-up turn when the session is idle. The receipt identifies the operation and distinguishes success, cancellation, failure and results needing review. It includes only validated status fields such as verification/cleanup booleans and command exit codes; no secret values, titles or command output. Results awaiting delivery are saved with the journal and retried by a background service, including after reload. Only delivery is retried, never the credential operation. A crash after BB accepted a receipt but before its acknowledgment was saved can produce a duplicate with the same operation ID; treat it as the same result. Explicitly stopped requests and moved, archived or deleted threads are not resumed. Ordinary noninteractive CLI calls do not send receipts unless explicitly requested with the compatibility `--notify` flag.

All credential intake and approval cards wait ten minutes. Timeout cancels the request; it is not proof of a user refusal or of form display.

`oxi_op_history` and `bb oxi-op history` recover the latest 30 retained operations for the invoking project and thread without contacting 1Password. The server persists preparation, approval, execution and completion states and strictly validated non-secret results. Cancellation records retain only a fixed reason code (for example, `timeout` or `user`); timeout is not a user rejection and does not prove the client displayed the form. Older records may have no reason. Form values, service tokens, command output and exception text are never journaled. Records survive plugin reload and server restart; unfinished records from a previous plugin instance are shown as `interrupted`, not as completed or undone. Check these records before repeating an uncertain write. Failed native operations return an explicit `completed: false` result so BB can deliver failure to an idle agent as well as success.

Daily maintenance removes completed, cancelled and failed records seven days after their last update. It keeps unfinished operations, records needing review and pending deliveries. Absence from history is not proof that an operation never ran.

The delivery worker reads a single directory key when idle. Only nonempty retry pages are indexed, so delivery needs no key listing and never replays an operation. On upgrade, background maintenance takes one snapshot of plugin keys, indexes pending receipts and migrates legacy form receipts. `bb oxi-op display-status` returns the latest 20 receipts in the same project and thread. Legacy entries are removed only after saving the bounded page. Interrupted or failed passes are retried. After a successful checkpoint only the daily retention sweep lists action keys; individual record processing yields every 32 entries or 4 ms. A missing or invalidated session index can be recovered from its key prefix during migration or after interrupted writes.

Configure `routes` in BB plugin settings, outside the source repository. Each project and access profile pair must have exactly one route. Omitted `profile` means `default`. Use separate profiles for routine API access and administrative credentials, with separate vault permissions. Example with synthetic identifiers:

```json
[
  {
    "projectId": "example-project",
    "profile": "routine",
    "label": "Example project: routine API access",
    "hostId": "example-host",
    "vaultId": "example-vault",
    "authentication": "service-account",
    "tokenSetting": "projectServiceAccounts",
    "requireApproval": true,
    "operations": []
  }
]
```

Choose an explicit supported `op` authentication mode. `desktop` requires `accountId` and uses the installed 1Password app's CLI integration and its owner approval. For `service-account`, prefer `tokenSetting: "projectServiceAccounts"`: the native encrypted secret setting holds a JSON object mapping project IDs to profile objects, each containing its own service token. For example, use the shape `{"example-project":{"routine":"<scoped-service-token>"}}` in the secret setting, never in routes JSON. A missing project/profile entry fails without a shared-token or desktop fallback. The legacy single `serviceAccountToken` setting remains supported for existing installations; a route can alternatively name a securely provisioned host variable with `tokenEnvironment`. Provision each account with the corresponding vault permissions; the map selects tokens but does not narrow their provider-side grants. A missing or expired service token fails without falling back to a personal account. The plugin never reads macOS Keychain directly or asks for the Mac login password. Tokens are never tool results.

A desktop route can set `credentialHostId` to the enrolled machine running the owner's 1Password app while `hostId` identifies a different execution machine. These routes always require BB approval. The form names the execution machine and describes where desktop authorization occurs. After approval, the credential host resolves only the configured references; the backend forwards their values through internal host RPC to the fixed command's environment on the execution machine. Values never become tool results, CLI arguments, files or journal entries. The execution machine needs no service token for that administrative vault. Intake and vault checks run on the credential host. Both hosts and the BB server must be trusted and available. This is a BB-mediated operation, not a remote biometric approval feature supplied by 1Password.

The host daemon must be able to find `op` on its PATH, or the route can specify `opBinary` with its installed executable path. `bb oxi-op check --profile <profile>` explicitly checks the configured vault. Desktop checks and synthetic verification require a contextual BB form before any CLI authorization dialog; automatic service-account checks follow the configured approval policy. Intake always shows the BB form first; cancellation makes no `op` call. The form identifies the configured project label, session, profile, host, vault, item and field. Optional `hostLabel` and `vaultLabel` give readable names alongside the exact identifiers. `bb oxi-op store <title> --username <name> --profile <profile>` opens the same native form used by the agent tool.

`bb oxi-op verify --profile <profile>` creates a uniquely named synthetic Login, compares its fields by a separate read and removes that test item. It returns only verification and cleanup status. Successful results, including their time, appear in `bb oxi-op status` so a disconnected caller can check before repeating a write. The host implementation targets macOS and Linux.

Each operation has `name`, optional `purpose` (a readable reason shown before approval), `argv` (the fixed executable and arguments) and `references` (environment variable names mapped to `op://<vaultId>/<item>/<field>`). Approval shows every exact reference from the owner configuration before contacting `op`; it never obtains these labels by reading credentials. References must use the route's exact vault ID; `OP_*` overrides are forbidden. Provision service accounts with the least required vault permissions. Writing requires read permission in 1Password. Keep administrative vaults separate and use expiring credentials for them.

1Password service-account vault grants and permissions are immutable after creation; plan the required scope before issuing a token. A service token can read the permitted vault, so a route profile is not an item-level permission boundary. Keep unattended API credentials out of a vault containing administrative passwords. Create additional vaults only when that access distinction is actually needed. See the [official service-account setup documentation](https://www.1password.dev/service-accounts/get-started).

The owner-approved `automate` workflow creates scoped service accounts and verifies their vault access before activating routes. Agents cannot issue accounts without that setup approval. It does not isolate other processes running as the same OS user. BB confirmation governs this plugin's operations; service-account permissions and host isolation define the underlying security boundary. Desktop CLI approval authorizes a terminal session to the account and is broader than one item; the BB form is not a replacement for that account-level authorization.

## Recommended Stack

Part of **Stack B · Zero-Secret-Leak Autonomous Ops** (project -> approved secret access -> network check):

- **[OXI Projects](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-projects)** — align per-project 1Password profiles with per-project repositories and issue trackers.
- **[OXI VPN Guard](https://github.com/OXI-717/bb-plugins/tree/main/plugins/vpn-guard)** — combine scoped secret approvals with fail-closed host VPN admission control for protected providers.

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install oxi-projects@oxi-public
bb plugin install oxi-op@oxi-public
bb plugin install vpn-guard@oxi-public
```

## Development

Run `npm ci`, `npm run typecheck`, `npm test` and `bb plugin build .` in this directory. Tests use synthetic values. Install with `bb plugin install <source> --subdirectory plugins/oxi-op`. A local path must be readable by the BB server; a Mac path cannot be installed directly by a remote Linux server.

Owner-requested project onboarding uses `bb oxi-op connect --project <project-id> --profile <desktop-setup-profile>` from an already configured setup session. It shows a ten-minute BB approval before desktop authorization, creates one project vault with an exact project marker, independently reads it back, and adds a default desktop route. Existing routes are preserved; an existing default or an unmarked namesake fails closed. No automatic read operations or service tokens are granted. After interruption, inspect history and settings before retrying; a created vault may remain and can be recovered by its exact marker. Use a persistent terminal when native tools are unavailable; completion after a form is delivered automatically.

For an owner-approved batch, use `bb oxi-op connect-many --projects '<JSON-array>' --profile <desktop-setup-profile>`. Each target has `projectId` and optionally `existingVaultId` from a verified service inventory and `vaultName` (default: the project name). Targets with the same `vaultName` in one batch share one vault created for the first of them; a later run joins it only through its exact `existingVaultId`. New routes inherit the setup route's owner machines. A tool call in a project without a route returns `project_not_connected` without opening a form. One ten-minute BB approval lists every pending project. Existing default routes are skipped; successful routes persist even if a later project fails. Inspect every returned project state and settings after interruption; `needs-review` is not success and must not trigger automatic retries. Existing vault IDs require matching project names and an independent vault read. This configures intake only; it does not grant unattended access, reactivate projects, or automatically onboard future projects.

## Prepared native tasks (optional, Linux, default off)

The ordinary `run` tool/CLI still requires its real BB thread. A prepared native
executor instead uses the existing Account Pooler admission endpoint. There is
no fabricated thread ID and no new daemon. BB must supply verified plugin RPC
attribution and cancellation context (BB 0.48.1+); an older runtime refuses this
optional path. Ordinary operations retain their existing policy.

Only Account Pooler's server plugin can invoke `runPreparedTask({requestId})`.
Oxi Op calls back through the SDK to `claimNativeUnlock`; only Oxi Op's verified
plugin caller can consume it. Account Pooler rechecks the actual admission,
Guard, project, purpose, executor and prepared route, then **persists** one consume
before returning the immutable host/executor/account/runtime/profile/version/
lease/session/caller tuple. A request ID is a locator, never a bearer capability.
Catalog leases cannot issue a request. The deadline is at most 25 seconds and
never beyond the issuing lease. Restart, failure and cancellation retain an
uncertain occupied lease; there is no automatic replay, alternate route or release.

An owner must explicitly prepare all three matching configurations later:

- Pooler executor `unlock: {"profile":"example-unlock","operation":"prepared-native-keyring-unlock"}` alongside its existing prepared `execution`.
- Oxi Op route for that exact admitted project and access profile, exact execution
  host, `authentication: "service-account"`, `tokenSetting: "projectServiceAccounts"`,
  `requireApproval: false`, no credential host, and exactly one named operation
  with empty `references`. Its fixed argv is the installed Python path, `-I`, the
  absolute path to the installed, fixed host-side unlock entrypoint, and `--automatic`.
- Root-owned unlock authority in the managed host runtime with matching `automaticProfile`, pinned
  manager binary digest, fixed vault/item and existing prepared runtime identity.
  The new field is absent by default. It does not enable any account or executor.

The encrypted project/profile token needs an owner-created read grant for the
single-purpose unlock vault; the route map cannot narrow a broad provider grant.
Missing configuration refuses without using a desktop route, another project's
mapping, `control-setup`, caller environment or arbitrary secret references. This
source change creates no token, route, grant, root authority or installation.

The actual host entry runs only that fixed operation through the pinned manager's
`run --` interface. A bounded length-prefixed stdin frame conveys the assignment
and expected wrapper PID; token context is confined to the operation chain.
Neither stdout, tool results nor environment passed to the scoped model/tools
contains the unlock value. The existing private Unix channel supplies it to the
launcher, which waits for operation cleanup before launching the native child.
The operation independently polls the real current consumed task before and
throughout lookup. Manual waiting operations refuse an automatic grant.

On Linux, the isolated bootstrap binds wrapper to host, operation to wrapper and
lookup to operation using kernel parent-death signals plus expected-parent checks.
Privileged/capability-bearing manager exec is refused. Abort/deadline also kills
the owned process group. This does not cover arbitrary self-detaching descendants
or same-UID hostile processes. An incompatible installed manager process topology
refuses; its real compatibility still needs a separately approved test window.

`task.test.mjs` exercises actual SDK validation/attribution, Pooler consumption and
Oxi Op server dispatch with synthetic host calls. The companion host integration
uses `test/native-task-host.mjs` to dispatch the **actual host handler**, fake
manager, private Unix channel and existing native supervisor. Set
`OXI_TEST_OP_SOURCE` to this prepared source directory for that optional test after
normal TypeScript test compilation. Root ownership and the loopback test CA are
explicit fixture seams. There is no installed-manager/grant/Google or Mac claim.

Agent access is issued with `bb oxi-op automate --projects <id,id> --profile <desktop-setup-profile> --host <proof-machine-id> --session-hosts '<JSON machine-id to op path>'`. After one ten-minute BB approval, the owner desktop account creates or recovers, per project, a dedicated `<Project> — Automation` vault and two service accounts limited to it, without an expiry unless `--expires-in` (for example `90d`) is given: `routine` (read only, no approval form, for agents) and `intake` (read and write, used by the private intake form). Neither can share items or create vaults. Each token is backed up with a private template into the project's owner-approved default vault before use, so a retry recovers it instead of issuing a duplicate. Tokens are kept only in the encrypted `projectServiceAccounts` setting. Each project's routes are activated only after the proof machine shows that the reader sees exactly that vault and cannot write, and that intake can write and verify a synthetic item. A failed issue or probe is `needs-review` for that project; do not retry automatically. `reason` names the outcome, and `detail`, when present, the step, the kind of failure and the exit status of `op` (for example `vault-create-exit-1`), never its output. `--reissue` replaces agent access, configured or not: after one approval every existing token backup is set aside under a dated title and new accounts are issued, so a leaked, expired or faulty token is never brought back. The working tokens and routes stay until the replacements prove their scope and are then swapped in one settings write. A failed reissue leaves its new accounts visible through their set-aside backups. Without `--reissue`, existing backups are recovered with the lifetime they were issued with. The replaced accounts remain valid until the owner deletes them in 1Password; the CLI cannot delete service accounts.

Three kinds of access. Agent keys (`routine`): a project's `<Project> — Automation` vault read by a scoped service account; agents use `oxi_op_keys` (titles and field names) and `oxi_op_exec` (command with keys in environment variables) on the machine of their session, without forms, when that machine is listed in the route's `sessionHosts`. The child never receives `OP_*` variables or the service token, and key values are replaced in returned output. The replacement covers the exact value and its base64, hexadecimal, percent-encoded and JSON-escaped forms. It protects against accidental printing only: the command receives the key and can use, change or send it. Keep only narrowly scoped keys in automation vaults. Key intake (`intake`): the private BB form writes to the same vault with a separate write-capable account. Critical passwords (`default` and other desktop profiles): a BB approval card, then the owner's 1Password confirmation on the first online Mac from `desktopHosts`; agents get these only through an owner-approved card.

**Vault scheme.** Each project has one vault named after the project for critical entries (owner card and 1Password confirmation every time) and, only when agents need keys, one `<Project> — Automation` vault. `OXI.Control` holds the service registry. Agents must never create vaults or items with `op` directly — use `oxi_op_store` (form), `bb oxi-op connect-many` and `bb oxi-op automate`; ad-hoc vaults such as a separate admin vault are what `doctor` reports. `bb oxi-op doctor --profile <setup>` checks the scheme after one approval: routes to missing vaults, routes into another project's vault, several vaults per project, names outside the scheme, unrouted vaults, empty automation vaults and routes pinned to one owner machine.

`bb oxi-op tidy --profile <setup> --plan '<JSON steps>'` applies an ordered clean-up after one ten-minute card: `same` compares two entries by value hash inside 1Password and stops if they differ, `move` moves an entry, `archive` archives it (recoverable), `delete-vault` deletes a vault only if no route uses it and it is empty including the archive. `note` writes a non-secret service note (shown in full on the card) and archives its previous version. To replace the registry, pass `expectedId` and `expectedVersion` from a successful `inventory` in the note step. Retain every previously referenced vault ID. Unresolved IDs, stale versions or failed read-back stop replacement. Concurrent changes may leave two copies for manual review.

**Broker service (macOS).** An `op` call started by the BB host is attributed by macOS to its parent, and wrappers started from BB are not remembered for app-data access, so every call raised a new prompt. `broker/op_broker.py` runs as a user LaunchAgent wrapped in a named app (for example with a launchd wrapper tool), owns the 1Password and macOS authorisation, and executes owner-approved `op` calls as its children: macOS asks once for the service, and 1Password keeps one authorisation instead of one per call. It listens on a Unix socket in a 0700 directory (socket 0600, same-user peers only), never receives service-account tokens, returns no standard error, and accepts only item, vault, document, read and account commands — `op run` and everything else are refused. Input reaches `op` on a socket, as it does from the BB host, and a call without input gets `/dev/null`: `op` reads a FIFO on standard input as an item template, which breaks `item edit` and `item create --template /dev/stdin`. A macOS app-data prompt that repeats for the service even after it was allowed means the ad-hoc signature is not remembered; grant the wrapper app Full Disk Access once instead. After updating the broker file, restart the service. Point an owner machine at it with `opBroker` (socket path) in the route's `desktopHosts` entry. Example LaunchAgent program: `/usr/bin/python3 -I <dir>/op_broker.py --op /opt/homebrew/bin/op --socket <dir>/run/broker.sock`.

The broker does not serve `vault delete` and `service-account`: for these the plugin starts `op` itself on the owner Mac, after the same approval card, so macOS and 1Password can ask again. When updating, install the plugin first, then replace the broker file and restart its service.

**Migrating local secret files.** `bb oxi-op migrate --profile <setup> --mode import --plan '<JSON [{file, title, kind, vaultId, vaultLabel}]>'` imports files after one ten-minute card that lists every file grouped by target vault: an env file becomes one Secure Note with a concealed field per variable in an "Environment" section, any other file (or an env file the reader cannot parse unambiguously) a document. Every value is read back and compared by hash; a rerun reuses an item only if all values match. `--mode reference` then rewrites each imported value in its file as `op://<vault>/<item>/Environment/<KEY>` (usable with `op run --env-file`) — only where the vault still holds identical values, keeping file mode and layout. Imported key files (documents) are never deleted: with `--archive-dir <absolute folder>` they are moved there under their path relative to home (folders 0700, created without following links — a link in the path fails with `archive-link`; an existing file there is never overwritten, `archive-exists`; on another file system the file is copied exclusively and checked byte for byte before the original is removed), without it they stay in place (`no-archive-dir`). The card names the folder. The env reader is deliberately strict: escapes or `$` expansion in double quotes, `$` outside quotes, unmatched quotes and duplicate keys make the file a document, and such an env file is never removed. The target vault's name is checked against the card before anything is written; titles must be unique per vault; one vault's failure does not hide the others' results. Both modes refuse symbolic links, anything that is not a regular file and files over 256 KiB (env) or 2 MiB (documents); reference mode also refuses hard links so no other path keeps the plaintext. Comments, empty values and Windows line endings are kept. A file the system refuses to change — the macOS immutable flag that a frozen project may carry, a read-only folder or volume — fails with `file-locked` and stays exactly as it was, with no rewritten copy left beside it; Oxi Op never unlocks files, that stays the owner's decision. Other file-system failures report `fs-<errno>`. `--source-host` says which machine holds the files: `session` (default) is the machine of the requesting session, `credential` is the owner machine that authorises 1Password, the first online one of the route. No other machine can be named. The first two lines of the card always name both machines, and so does the result (`sourceMode`, `sourceHost`, `credentialHost`): `fs-enoent` means the file is not on `sourceHost`, so check there before changing the plan. When both are the same machine, values stay on it; when they differ, `import` streams one size-bounded file at a time (verified by SHA-256) in memory over internal BB host RPC into a `0700`/`0600` temporary file removed in `finally`, while `reference` exchanges only per-file keyed HMAC-SHA256 digests so no plaintext values cross between machines. Vault-level failures keep a code and, when the `op` process ended by itself, its `exitStatus`, never its diagnostics. `vault-get-*` and `vault-item-list-*` mean 1Password did not answer at that stage; `op` ends the same way for a dismissed prompt, a locked app and a lost connection, so ask the owner to unlock 1Password on `credentialHost` before the next run and do not retry in a loop: every attempt can open another prompt. `vault-not-found` means this account does not list the vault ID from the plan, `vault-identity` that the vault has another name than the card shows. The journal keeps states and codes only.

**Critical one-off commands.** `oxi_op_exec` with a critical profile (for example `default`) shows one card with the exact command, the session machine and each requested entry; after the owner approves it and 1Password confirms on the owner Mac, the values are read there, passed only to that command on the session machine, and concealed in its output. For SSH with a password use `sshpass -e` with the `SSHPASS` variable. Keys are taken from the item itself (`op item get --reveal`, item by exact title or ID, field by exact label or ID), not through `op read` references: those reject titles with characters such as Cyrillic letters, which made a correctly stored password unreadable. A missing, empty or ambiguous field fails with `key-field`.

**Emergency manual access to agent keys.** While the service account is blocked (`op-rate-limited`, `project-budget-exceeded`, `account-budget-exceeded`), the owner can still run one urgent command with keys from the project's automation vault: `bb oxi-op exec --profile routine --fallback-desktop --keys '<JSON>' --argv '<JSON>'`, or `fallbackDesktop: true` in `oxi_op_exec`. The off-by-default option is the only way in: no failure ever switches to it, and every command needs its own card.

- The agent profile supplies only the vault and its label. The account, the owner machines, the `op` path and the broker come from the desktop `default` route of the same project, so no extra route is needed. The service token is not used.
- The card says that this is emergency access through 1Password Desktop / Touch ID and names the automation vault, the profile, the whole command, the machine that runs it, the machine that authorises 1Password and every requested entry. After approval the values go only to that command, as with other critical commands. The command runs on the machine of the session, as the card shows; the `sessionHosts` list of the agent profile does not limit it.
- Calls made this way use the owner's own account: they do not count in `budget24h`, work with a used-up budget, and are neither taken from nor added to the keys in memory.
- It is refused before any card with `fallback-profile-not-allowed` (the profile is not a service account that agents use without approval: `intake`, `default` and other desktop profiles), `fallback-not-configured` (the project has no single approved desktop route `default`), `fallback-vault-not-allowed` (a `default` route or another project uses the same vault, so it is not this project's separate automation vault), `fallback-not-in-automation` (BB records that the `automations` plugin started this session) or `invalid-input` (combined with `--refresh`, `--no-cache` or `refresh: true`: nothing is taken from memory, so there is nothing to refresh).
- If either route changes while the card waits, the command stops with `routes-changed` and no key is read. The same check applies to ordinary critical commands.
- The automation check covers the session itself. BB has no such mark for an automation that writes into an existing session, or for a session opened by an automation's agent; there the card is the only barrier, as it is for everybody else.
- History marks these commands with `fallbackDesktop: true`, also when they were cancelled or failed. Records of other commands do not have this field.

**Time limits, output and cancellation of approved commands.** This applies to emergency access and to ordinary critical commands.

- `--timeout` (`timeoutSeconds`, 1–600 seconds, 120 by default) limits only the command itself. The card waits up to ten minutes before it, and each read by `op` has its own limit of 90 seconds (100 through the broker), which includes the Touch ID prompt. A caller with its own time limit should allow for all three.
- The command runs in the folder of the session's environment, not in the folder where `bb` was called. The program is looked up on the machine of the session before the card.
- The result is one JSON object: `{"completed": true, "exitCode": 0, "output": "...", "truncated": false, "timedOut": false, "escapedProcess": false}`. `completed` means that the command was run, not that it succeeded. `output` holds standard output and standard error together. When the output was cut or the command timed out, its first line is dropped, because it could start inside a value. The CLI exits with 0 only for `exitCode` 0 and with 1 otherwise; the real code is in the JSON.
- A declined, expired or abandoned card gives the text `Cancelled: <reason>` instead of JSON: `user`, `timeout`, `request-aborted`, `thread-stopped` and others. The CLI prints it on standard output with exit code 1; the tool returns it as its result. Refusals before the card are an error on standard error with exit code 1 in the CLI, and `{"completed": false, "code": "...", "message": "..."}` in the tool.
- **If the `bb oxi-op exec` process ends before the approval, the command does not run.** BB notices the closed connection, closes the card, and a late approval is refused. If the approval arrives at the same moment, the plugin checks again after the approval, before the key is read and before the command is sent; history then shows `cancelled` with `request-aborted`, which means that the command was not started. After the command has been sent, an ended caller stops its process group, and history shows `needs-review`: a write may have happened, so check before repeating. A connection that is lost without being closed, for example when a remote machine disappears, is noticed only when the network reports it; the card can still be approved until then.
- A tool call is different: once the card is shown, BB lets the agent's turn go on and keeps the card. A time limit on the agent's side does not close it. It ends with an answer, after ten minutes, or when the session is stopped or deleted.

`oxi_op_keys` has no option for emergency access. Use the item title and field name that the command already uses in its configuration; a wrong name fails with `op-exit` or `key-field` without showing a value.

`bb oxi-op overview --profile <desktop-setup-profile> [--registry <title>]` maps service vaults after one approval: which routes use each vault, item titles, categories and dates (never values), empty and unused vaults, and titles repeated across vaults. Items are listed only in vaults named by routes, the service registry or the Oxi Op marker; other vaults the owner account can see appear by name only. All cards, including use of an existing secret, wait ten minutes.

Every approval card is also announced through the `push-notifications` plugin when it is installed: a notice with a link to the session and the card's deadline, without item, vault or project names. The card does not wait for the notice, and a failed notice changes nothing.

`bb oxi-op selftest --hosts <id,id>` proves agent keys of the session's own project end to end: the intake account stores one synthetic key, each listed machine lists it and reads it into a child command without `OP_*` variables, the value is compared by hash and concealed in output, and the key is always removed. Resuming an interrupted `automate` uses saved tokens only with the exact machines and op paths shown on the approved card. Agent commands run in their own process group: a timeout or cancellation ends every descendant. A process that escapes the group does not hold the call open: the command's exit code and output are returned with `escapedProcess: true`, and that process may still hold the keys.

`bb oxi-op diagnose --profile <profile>` inspects configuration and both machine statuses without contacting 1Password or opening a form. It distinguishes the credential machine from the execution machine; seeing the latter connected does not establish credential availability. Token configuration is not a provider authorization check; host-environment token presence is unknown until use. Intake, checks and execution verify machine availability before a form and again after submission. Known pre-dispatch failures carry a fixed failure code; a host transport failure after dispatch remains uncertain and must be inspected before retrying.

Interactive results distinguish a confirmed submission from an unobserved, mounted or visible form. Missing display evidence is not proof the owner ignored the form. Failures after submission preserve a bounded stage code (for example `op-item-create`); a lost host response is `store-host-failed`, so a write remains uncertain until checked. Raw host errors and submitted values are never journaled.

When `oxi_op_exec` cannot read a key, the result and history keep the cause as a fixed code: `op-rate-limited` (1Password refused the request because of a rate limit or quota), `op-exit` (the CLI failed; `opFailure` names the category), `key-field` (missing, empty or ambiguous field), `cancelled`, `invalid-key-reference`, `project-budget-exceeded`, `account-budget-exceeded` or `account-reserve-protected` (see below), or `key-read-failed` / `key-unreadable` when the cause is unknown. After `op-rate-limited`, wait for the reset instead of retrying; `service-health --budget 2` shows the reset time. For one urgent command the owner can ask for emergency manual access (see above). The plugin looks at no more than the first 512 bytes of the CLI's standard error, keeps only a yes or no answer and drops the text. A limit is not recognised in the output of commands started by `oxi_op_run`, or through the broker service, which returns no standard error: both report `op-exit`.

### Key reuse and the daily budget

A 1Password account has one daily quota for all its service accounts, shared by every project. A poller that reads its key on every tick can use it up for everyone. Three measures prevent that.

**Unattended commands reuse keys from memory.** `oxi_op_exec` and `bb oxi-op exec` with a service-account profile that needs no approval (`routine`) read an item once and reuse the requested fields for `cacheTtlSeconds`. Commands that need the same item at the same moment share one read. Profiles that need approval, critical one-off commands and configured operations always read 1Password.

- Values stay in the memory of the plugin process on the machine that read them. They are never written to storage, history, logs or reports, and the server never receives them. The process is kept running while it holds keys. Buffers are overwritten when an entry expires, is evicted or cleared, and when the process stops. The text printed by `op` and the environment of the command are ordinary short-lived process memory, and the operating system may swap any memory.
- An entry belongs to one project, profile, machine, vault, service account, item and field. The access profile in the settings, the session machine and the key names are checked before every command, so access removed there is refused even if the key is still in memory.
- Every write through the plugin (intake, import, `tidy`, `verify`, a reissue) and every settings change retires the affected entries at once, including on a machine that was offline. A change made directly in 1Password is seen after the TTL, after `--refresh`, or after `cache-clear`.
- A nonzero exit code never clears a key. `--refresh` (`--no-cache` is the same option; `refresh: true` in the tool) reads the item again unless it was read less than `cacheRefreshCooldownSeconds` ago; then the key in memory is used and the result says `refreshThrottled: true`. Pass it once after the target service has rejected the key, not on every run.
- `bb oxi-op cache-clear` forgets the keys, field names and cooldowns of the current project; `entriesCleared` counts the keys. Use it after you replace a key in 1Password and need it immediately. A machine reported as `unavailable` drops its entries before its next command.
- **Revoking access.** The plugin does not see that a service account or its vault grant was revoked in 1Password: keys already in memory keep working until the TTL ends. To cut access at once, revoke it in 1Password first, then remove the project's account or profile from the plugin settings, which forgets all keys, or run `cache-clear` in the project. In the opposite order a running poller can read the key again in between. A command that is already running keeps its key, and a leaked key must still be replaced at its own service.

**A repeated key list reads only what changed.** `oxi_op_keys` and `bb oxi-op keys` always ask 1Password for the list of items: one call. Field names of items whose ID, version and date are the same as before come from memory; each new or changed item costs one more call. The first list of a vault costs one call plus one per item, an unchanged vault then costs one. An agent that already knows the item title and the field name does not need the list at all.

- The memory holds item IDs, versions, dates and field names, never values, notes or tokens, and at most 2,000 items per machine. It is separate for each project, profile, machine, vault and service account, and is left out of the `cache` counters of `diagnose` and `status`.
- Names are kept for a day after their last use, and the plugin process keeps running for that time. `cacheTtlSeconds` does not shorten this, because every list checks the versions; with `cacheTtlSeconds` 0 nothing is reused and every list reads all items.
- `cache-clear`, every write through the plugin to the vault and every settings change forget the names. An item without a version or a date in the answer of `op` is read every time.
- These calls run with `--cache=false`: `op` otherwise [reuses item and vault information between commands](https://www.1password.dev/cli/reference/#cache-item-and-vault-information), and an old list would hide a change.
- Parallel lists of the same scope wait for each other, so an item is read once.

The result of a command includes `upstreamCalls` (calls to `op` made for it) and `cache: {hits, misses, refreshThrottled}`, counted per item.

**Every project has a daily budget.** The plugin counts the `op` calls of service accounts per project over the last 24 hours, including failed and rate-limited ones. Only a number per minute is stored, and a restart does not reset it. At the soft limit the plugin logs one warning. At the hard limit it refuses new reads with `project-budget-exceeded` before starting `op`; keys in memory keep working, and other projects are not affected. A forced refresh needs budget too. Nothing starts if only a part of the requested items fits; a key list needs calls only for the items it must read. The count covers `op` launches, except that a configured operation counts each referenced item. Calls made outside this plugin are not visible here: `service-health --budget 2` shows the account counters.

**All projects share one hard limit with an emergency reserve.** Limits per project do not add up to a safe total, so `totalDailyUpstreamHardLimit` caps the calls of all projects together. The last `totalDailyUpstreamEmergencyReserve` calls below it are closed to ordinary work. With the defaults ordinary work stops at 800 calls and emergencies at 900.

- Calls are set aside before `op` starts, in the project limit and in the shared one. Work that still runs in any project counts, so parallel commands cannot pass a limit together. When the work ends, also by an error or a cancellation, the calls it made are counted and the rest is given back. If the answer of a machine is lost, everything set aside counts as made.
- `exec` sets aside one call per distinct item, not per field, `keys` up to 201 until the list is known, `service-health` its budget, `store` 4, `verify` 8, and `automate` checks 30 for each project before it asks for approval.
- The refusal names the limit that was in the way. `project-budget-exceeded`: this project has too few calls left. `account-reserve-protected`: the project has calls left, but only the reserve of all projects would cover them. `account-budget-exceeded`: the work does not fit even with the reserve. The project limit is named first when several apply.
- Keys in memory and `--fallback-desktop` need no calls and work with every limit used up.
- For one urgent command the owner can open the reserve: `bb oxi-op exec --use-emergency-reserve ...`, or `useEmergencyReserve: true` in `oxi_op_exec`. The option alone spends nothing, because an agent can write it too: when ordinary calls are used up, the owner approves a card in BB that shows the whole command, its machine, the requested entries, the calls it can need and the calls left. One approval is good for one start; 1Password on the owner Mac and Touch ID are not involved. No card opens while ordinary calls or keys in memory are enough, or when the reserve cannot help.
- The option lifts neither the shared hard limit nor the project limit, and no failure switches it on. A command that does not fit on the card is refused with `command-too-long`; a changed route stops it with `routes-changed`. History marks commands with the option with `useEmergencyReserve: true`.
- A session that BB records as started by the `automations` plugin is refused with `reserve-not-in-automation`, whatever its command says. As with `--fallback-desktop`, the check covers the session itself: BB has no such mark for an automation that writes into an existing session, or for a session opened by an automation's agent; there the card is the barrier. `--use-emergency-reserve` together with `--fallback-desktop` or a desktop profile is `invalid-input`.
- All other operations, `service-health` included, are ordinary work: `diagnose` and `status` show the state of the limits without any call. Two exceptions are never refused, so they can take calls from the reserve or pass the limit: the final cleanup of `selftest` (3 calls) and a prepared native task (1 call). They are set aside and counted in full.
- A reserve equal to or above the hard limit leaves nothing to ordinary work; emergencies still have the whole limit. A reserve of 0 opens the whole limit to everybody. A hard limit of 0 switches off both the limit and the reserve.

**One call can cost several requests.** The limits count `op` calls, while the 1Password quota counts requests. According to [1Password](https://www.1password.dev/service-accounts/use-with-1password-cli/#commands-that-make-multiple-requests), `op item get` makes 3 requests, or 1 when both the vault and the item are given by ID; `op item list` with a vault ID makes 2, and `op item delete` with one makes 5. This plugin always passes the vault ID, but `exec` looks an item up by the title the caller gave, so a read of a key can cost more than one request. On an account with 1,000 requests a day the default limit of 900 calls is therefore not a guarantee. Compare `budget24h` with the account counters of `service-health --budget 2` and lower the limit to match; with three requests per call that is about 330. Item IDs in place of titles make each read cheaper.

| Setting | Default | Range | Meaning |
| --- | --- | --- | --- |
| `cacheTtlSeconds` | 1800 | 0–7200 | How long a key is reused; 0 disables reuse |
| `cacheMaxEntries` | 256 | 1–2048 | Fields kept per machine; the least recently used one is dropped |
| `cacheRefreshCooldownSeconds` | 60 | 0–3600 | Shortest time between a read of an item and a forced refresh |
| `projectDailyUpstreamSoftLimit` | 200 | 0–100000 | Calls of one project that raise a warning; 0 disables it |
| `projectDailyUpstreamHardLimit` | 300 | 0–100000 | Calls of one project after which reads are refused; 0 disables it |
| `projectDailyUpstreamLimits` | `{}` | JSON | Own limits of single projects: `{"example-project": {"soft": 400, "hard": 600}}` |
| `totalDailyUpstreamWarningLimit` | 800 | 0–100000 | Calls of all projects together that raise a warning; 0 disables it. The default equals the point where ordinary work stops, so set it lower to be warned earlier |
| `totalDailyUpstreamHardLimit` | 900 | 0–100000 | Calls of all projects together after which every read is refused; 0 disables it |
| `totalDailyUpstreamEmergencyReserve` | 100 | 0–100000 | The last calls below that limit, open only to `--use-emergency-reserve`; 0 disables the reserve |

`bb oxi-op diagnose` and `bb oxi-op status` report both without contacting 1Password:

```json
{"cache":{"enabled":true,"ttlSeconds":1800,"maxEntries":256,"refreshCooldownSeconds":60,"hits":40,"misses":2,"evictions":0,"entriesCount":2,"unavailableMachines":0},
 "budget24h":{"projectUpstreamCalls24h":2,"totalUpstreamCalls24h":15,"softLimit":200,"hardLimit":300,"state":"ok","totalWarningLimit":800,"totalState":"ok",
             "totalHardLimit":900,"totalEmergencyReserve":100,"totalReservedInFlight":1,"totalAvailableForNormal":784,"totalAvailableForEmergency":884}}
```

`state` is `ok`, `warning` or `exceeded`. `totalState` can also be `reserve`: ordinary work has stopped and only the emergency reserve is left. `totalReservedInFlight` is set aside for running work and already taken off both `totalAvailable...` numbers, which are `null` when the shared limit is off; the limit of the project applies on top of them. The cache counters cover the current project since the plugin process on each machine started; `unavailableMachines` counts machines that did not answer. `oxi_op_keys` needs one call plus one per new or changed item, and sets aside up to 201 calls while it runs, so near a limit a parallel read, also of another project, can be refused for that moment.

For an owner-requested delivery diagnosis, `oxi_op_approval_test` (or `bb oxi-op approval-test`) opens two sequential native-style approval cards. It never calls 1Password or executes a command; a cancellation stops the sequence. Run once and inspect history before any retry. The first card can be submitted after the agent turn ends; the second follows in the same detached call. A client submit attempt (`submissionState=started` or `failed`) is separate from server acceptance (`approvedAt`). A recorded failed attempt is retained even when client telemetry arrives out of order or a later retry succeeds; approvedAt is the authoritative acceptance. Telemetry has no form values and never grants approval. Missing telemetry does not prove no click occurred.
