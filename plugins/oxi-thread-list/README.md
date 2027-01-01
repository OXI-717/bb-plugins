# OXI Session Tree

A standalone BB sidebar provider: projects first, optional machine groups inside
each project. Requires BB 0.49+. It uses the public plugin SDK and does not patch BB.

## Startup

Once BB supplies the open thread, its row can render while sidebar settings
are loading. The rest of the tree waits for the saved layout so hidden groups
are not briefly exposed and automatic expansion cannot persist defaults.
If loading settings fails, use **Retry sidebar settings** to restore the
layout in place. If BB has not supplied thread data yet, there is no row to
show.

## Controls

Choose **OXI Session Tree** under BB Settings → Sidebar → Thread list, or use
Automatic when this is the only third-party list provider. The bundled **Thread
list** provider stays installed and can be selected again at any time.

In a sidebar header menu, choose **Organize → By project**, then toggle
**Machines inside projects**. In a project's menu, **Machines in this project** offers
three choices: inherit the global setting, group by machine, or show no machine
groups. Other projects keep their own choices. These settings are shared between
clients of the same BB server, like the original list preferences.

The texts this plugin adds, such as thread roles, machine groups and **Restart
session**, are available in Russian and English. They follow the browser language:
Russian for a Russian browser, English for any other. **Language** in a sidebar header
menu changes it. The choice is kept in this browser, applies at once and is shared with
the other OXI plugins that have both languages. The names that come with BB's own list
stay English, and messages sent to an agent do not depend on the language.

Only root branches are assigned to a machine group. A child on another host stays
under its parent, with its own existing machine icon. Roots with no host appear
under **No machine**. Host identity comes from the sidebar feed, never a folder
name. Group headings can collapse independently per project. Opening a thread
through navigation reveals its machine group and ancestors. Pinned branches keep
their separate pinned section. Chronological and top-level machine modes retain
their original behavior.

The first load copies validated preferences from the bundled `thread-list`
provider through its public RPC, without writing to it. Sort order, row actions,
hidden groups and collapse preferences are preserved. The import runs once and
never overwrites this provider's existing settings. If the source cannot be read
or validated, registration fails; keep using the bundled provider and retry the
plugin after resolving that error. Later changes to either provider are separate.

Machine grouping adds no polling, history reads, model calls or remote mutations.
It reorganizes the already loaded sidebar model. Original sidebar subscriptions,
row metadata and configured row actions keep their existing behavior. Federation
uses its existing transport and permission checks; this plugin grants no new
remote permissions. A remote machine unavailable to that transport stays unavailable.

## Session status and resume

The sidebar uses the host's destructive color for a failed or manually stopped
session. A parent can inherit the warning from a descendant. Resume acts only
on the selected session: it retries a failed turn or sends a continuation after
a manual stop. The same action appears in the thread header. BB can fold header
actions into its menu on narrow screens.

When a session hangs in Thinking or Working, choose **Restart session** in
its actions menu: the sidebar row menu, its right-click menu, the compact
long-press drawer, or the open thread's header menu at any width. After a short
confirmation, Session Tree stops the thread and releases its runtime. It waits
up to 12 seconds for the thread to become idle or failed, then clears the model
context of the same thread. It never clears context on a thread that did not
settle. Child threads, history and bindings are kept. The optional
**Immediately ask to restore context** checkbox is off by default; when
checked, Session Tree sends one short recovery prompt after the context is
cleared, which starts a new model turn. A second restart of the same thread is
ignored while one runs.

Machine assignments are read from OXI Projects with its `machineMarksConfig`
method, which does not depend on the machine roster. If that method is confirmed
missing (HTTP 404 with code `unknown_method`), the tree uses the older
`machineMarksRead`. Any other failure keeps the last known marks until the next
refresh. The tree does not rewrite `threadMachineMarks`. When upgrading both
plugins, keep the settings service and editor available. Disable the previous
sidebar content script and its overlay controller when switching to native
rows. Restore the previous renderer together with the old tree on rollback.

## Thread roles

A thread has one of three roles: **Standard** (none, the default),
**Orchestrator** or **Conductor**. The open thread's
header has a compact role menu that shows the current role and changes it;
choosing a role only saves the mark and never sends anything into the thread.
The title is never changed.

In the list a conductor's machine mark turns calm blue,
`light-dark(#2563eb, #60a5fa)`, and an orchestrator's turns calm teal,
`light-dark(#0d9488, #2dd4bf)`; the header label uses a darker teal in light
mode so its text keeps a 4.5:1 contrast. Without a machine mark a conductor
shows a blue crown and an orchestrator a teal hub-and-nodes glyph in the same
place. A failed or stopped thread keeps the destructive red, with a small dot
in its role colour, so a failure is never masked. Provider icons stay as they
are.

Below the roles, the same menu sends the role's short starting prompt into the
thread as a new turn: **Send role prompt** for a thread that has a role, or
**Assign ... and send prompt** to assign a role and send its prompt in one
click. The prompt is never sent to an archived, deleted or running thread or
while its machine is offline; each call is bounded to 15 seconds, a second click
is ignored while one is in flight, and a toast reports the result. While a
prompt is being sent the roles in the menu are locked, so reopening the menu
cannot change the role in parallel. Both prompts are generic and contain no
project, repository or personal names. The orchestrator prompt covers both ways
of working: under a parent conductor, reporting back to it, or on its own,
working directly with the owner.

Conductors stay in the `conductors:v1` key exactly as 0.1.4 and 0.1.5 wrote it,
so existing marks need no migration and a rollback still sees every conductor.
Orchestrators are stored in `orchestrators:v1` in the same shape. A move between
roles writes the new list first, so an interrupted write can only leave a
thread in both lists, which reads as a conductor and is cleaned up by the next
write for that thread. Invalid stored values are ignored without failing.

Each window loads every role with one `listRoles` call. Every write, including
an idempotent one, publishes the whole role map and its request origin on the
`thread-roles` realtime channel (and the conductor list on the older
`conductors` channel), so the sidebar, headers and other windows update without
reloading or per-row requests. Writes are serialized on the server, and a
window never lets its own slower response override a newer change from
elsewhere.

### Role reminder on bb-harness

`bb-harness` summarizes a long chat by itself, at rest and in the middle of work.
The summary keeps the task but drops the text of a role skill that was read
earlier. BB sends plugin instructions again with every message, so for a thread
that has a role and runs on `bb-harness` this plugin adds a reminder: the role,
its address if it has one, and a request to reread the rules and the track after
a summary.

Set `roleRecoveryNote` (**Where a role thread finds its rules and track**) to say
where they are: the commands or files to reread and the machine to use, in up to
320 characters.

```sh
bb plugin config oxi-thread-list set roleRecoveryNote 'On the BB server: rules `my-role card`, track `my-track show`.'
```

The setting is one text for all role threads. Do not put track content in it: a
changed instruction is sent to the model again. The whole reminder is at most 600
characters. Threads without a role and other providers get nothing new.

## Role addresses

A role address names a role thread, so scripts and people do not need its id:
`<project>:<domain>`, for example `demo:memory` or `demo:conductor`. Each part
is up to 64 lowercase letters, digits, dots, dashes and underscores. The
project part is only a name you choose; it is not checked against BB projects.

- `bb oxi-thread-list role address set <address> <threadId> [--expected-revision N] --json`
  assigns the address. The thread must be live and have a role, and a thread has
  at most one address. Repeating the same assignment succeeds with
  `"changed": false`, whatever revision is passed, so a retry after a lost answer
  is safe. Replacing another thread needs the current revision.
- `bb oxi-thread-list role address unset <address> --json` frees it. Repeating is safe.
- `bb oxi-thread-list role address list [--project P] --json` prints
  `{"addresses": [{"address", "threadId", "role", "revision", "updatedAt", "history"}], "invalid": [...]}`.
  It reads the registry only and does not check the threads. `role` is the
  thread's role now, or `null` when it has lost it.
- `bb oxi-thread-list role resolve <address> --json` prints
  `{"address", "threadId", "role", "revision", "status"}` for a live thread.
  `status` is BB's own: `idle`, `active`, `error` and so on. A thread in
  `error` is an answer, not a refusal: the caller decides whether to wait.

`resolve` asks BB every time and never repeats an earlier answer. With `--json`
a refusal prints `{"ok": false, "error": {"code", "message", ...}}` and no
thread id of the address.

| Exit | `error.code` | Meaning |
|---:|---|---|
| 0 | | done |
| 1 | various | usage or other failure; `server_unreachable` when the `bb` command could not reach BB at all |
| 2 | `invalid_address` | the address has the wrong format |
| 10 | `address_not_found` | nobody has this address |
| 11 | `thread_archived` | the thread is archived |
| 12 | `thread_deleted` | the thread is deleted or never existed |
| 13 | `role_missing` | the thread has no role; the address itself is kept |
| 14 | `bb_unavailable` | BB did not confirm the thread's state; try again later |
| 15 | `address_corrupt` | this address's stored record is damaged |
| 16 | `registry_corrupt` | the whole stored registry cannot be read |
| 20 | `address_taken` | another thread has it; pass its revision to replace it |
| 21 | `revision_conflict` | the address changed since that revision |
| 22 | `thread_has_address` | the thread already has another address |
| 23 | `registry_full` | the registry reached its storage limit |
| 24 | `dry_run_required` | `role rebind` was called without `--dry-run` |

In a shell script, resolve the address on every run instead of saving the id:

```sh
if answer=$(bb oxi-thread-list role resolve demo:memory --json); then
  thread_id=$(printf '%s' "$answer" | jq -r .threadId)
  bb thread tell "$thread_id" 'The nightly check has finished.'
else
  code=$?
  case $code in
    1|14) echo 'BB is unavailable, keep the message for the next run' >&2 ;;
    10|11|12|13) echo 'demo:memory has no working thread, tell the owner' >&2 ;;
    *) echo "role resolve failed with $code" >&2 ;;
  esac
  exit "$code"
fi
```

The registry is one value under `role-addresses:v1`, written through the same
queue as roles. Every change raises the address's revision, also `unset`, and
the last 20 earlier states stay in `history`. Removing a role keeps the address,
and `resolve` then refuses with `role_missing`. Damaged records are reported in
`invalid` and written back untouched; the others keep working. `unset` frees a
damaged address and keeps the damaged record in its history. If the whole value
is unreadable, every address command refuses and leaves it alone. Role commands
do not depend on it.

The `listRoleAddresses` (input `null` or `{"project": ...}`) and
`resolveRoleAddress` (input `{"address": ...}`) RPC methods are read-only.
`resolveRoleAddress` returns `{"ok": true, ...}` or
`{"ok": false, "code", "message"}` with the same codes.

### Planning a move to another thread

`bb oxi-thread-list role rebind <address> <newThreadId> --dry-run --json`
prints what a move would involve and changes nothing. Without `--dry-run` it
refuses: applying a move is not implemented.

The plan has both threads, the revisions and `copies`, the places that hold the
old thread id: target threads, variables, state folders, working directories,
prompts and scripts of BB automations, and Auto Archive's permanent mark and
`keepThreadIds`. Each copy says where it is, what is there now and what it
would become. Text around the id is shown as `…`; prompts, scripts and whole
variable values are never printed.

`stateCheck` tells whether a script also keeps the recipient in its own state:

- `stores-recipient-id`: the old id is in a state file. Such a script compares
  the saved id with the configured one, or still has a delivery for the old
  thread, so changing only the address can stop it. `warnings` repeats this and
  also says when the same file names the provider. If the old thread is deleted,
  its provider is unknown and `notChecked` says so.
- `no-recipient-id-found`: all declared state was read and has no such id. A
  hashed id cannot be recognised.
- `not-checked`: the state is unknown, incomplete or belongs to an agent.

The state of every script automation is searched, also when nothing else in it
names the old thread. It is looked for only in absolute paths from variables
whose names contain `STATE`, `STORAGE` or `JOURNAL`. Names that suggest secrets are skipped, links
are not followed, and file size and count are limited. `notChecked` names
everything the plugin could not read, including scripts whose state was read
only in part or has no declared path. The Account Pooler reserve
(`priorityThreadIds`) is always there, because Pooler does not show it to other
plugins, and so are repositories, system timers and other machines.

A move cannot be atomic. BB automations, Account Pooler and Auto Archive each
have their own storage and share no transaction; only the registry record
changes in one step. A script that resolves the address on every run leaves one
copy less to update.

## CLI

`bb oxi-thread-list prefs list --json` lists the current preferences.

- `projectMachineGrouping`: global boolean, defaults to `true`.
- `projectMachineOverrides`: object mapping project IDs to `machines` or `plain`;
  absence means inherit. Example: `{"proj_demo":"plain"}`.
- `collapsedProjectMachines`: internal list of structured project/host keys.

Thread roles:

- `bb oxi-thread-list role list [--role conductor|orchestrator] --json` prints
  `{"roles": {"<threadId>": "conductor"|"orchestrator"}, "threadIds": [...]}`,
  sorted by thread id and filtered by `--role` when given. It is read-only;
  without `--json` it prints one `threadId<TAB>role` line per thread.
- `bb oxi-thread-list role set <threadId> <conductor|orchestrator|none> --json`
  and `... role unset <threadId> --json` (the same as `set … none`) are
  idempotent and print `{"threadId": "...", "role": "...", "roles": {...}}`.

The `listRoles` (input `null` or `{"role": ...}`) and `setRole` RPC methods
return the same shapes.

The conductor commands from 0.1.4 keep working unchanged:

- `bb oxi-thread-list conductor list --json` prints `{"threadIds": [...]}` with
  the conductors only. It is read-only; without `--json` it prints one id per
  line.
- `bb oxi-thread-list conductor set <threadId> --json` and
  `... conductor unset <threadId> --json` are idempotent and print
  `{"threadId": "...", "conductor": true|false, "threadIds": [...]}`. `set`
  makes the thread a conductor, replacing an orchestrator role; `unset` clears
  only a conductor role and leaves an orchestrator as it is.

The `listConductors` and `setConductor` RPC methods return the same shapes.

Other preference keys follow the bundled list contract. Resetting the new keys
does not change native settings or thread data. The plugin does not create,
start, stop, archive or relocate threads to apply a grouping preference.

## Recommended Stack

Part of **Stack C · Multi-Host Federation & Automation Control** (project -> thread tree -> federation & automations):

- **[OXI Projects](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-projects)** — share custom machine marks and open project task drawers next to organized trees.
- **[OXI Federation](https://github.com/OXI-717/bb-plugins/tree/main/plugins/federation-pilot)** — keep threads from independent BB servers neatly grouped alongside local hosts.
- **[OXI Automation Catalog](https://github.com/OXI-717/bb-plugins/tree/main/plugins/automation-catalog)** — monitor recurring schedules and audit history across hosts.
- **[OXI Auto Archive](https://github.com/OXI-717/bb-plugins/tree/main/plugins/auto-archive)** *(optional, `oxi-public` only)* — prune stale branches while protecting permanent role threads.

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install oxi-projects@oxi-public
bb plugin install oxi-thread-list@oxi-public
bb plugin install federation-pilot@oxi-public
bb plugin install automation-catalog@oxi-public
# Optional (oxi-public only): bb plugin install auto-archive@oxi-public
```

## Development and provenance

Run `npm ci`, `npm run typecheck`, `npm test`, and `bb plugin build .`.
The suite retains upstream behavior checks and adds hierarchy, override,
preference-import, mixed-host, missing-host and cyclic-graph regressions.

The list renderer and the dependency closure of its UI primitives are derived
from BB's MIT-licensed bundled plugin. See [UPSTREAM](./UPSTREAM.md) and
[LICENSE](./LICENSE). These vendored files are plugin source, not modifications
to the installed BB application. Shared UI stays local to this package; SDK,
React and host UI behavior use their published runtime contracts.

For an upstream refresh, review the list renderer and shared UI dependency closure
together, preserve the license, rerun all tests against the pinned published SDK,
and inspect desktop and phone screenshots. Do not replace files from an installed
BB bundle or copy workspace dependencies into the published manifest.

### Checking the restart dialog themes

After building the plugin, run `npm run preview:build` in the plugin directory.
The preview selects its light or dark palette from `?theme=light` or
`?theme=dark`. To test with the installed BB stylesheet, pass
`-- --theme <bb-stylesheet.css>` to the preview build.
`uv run --with playwright python preview/check-restart.py <output-directory>`
checks the restart confirmation in Chromium in light, dark and phone widths,
saves screenshots, and checks that recovery starts unchecked. Use
`--chromium <executable>` for an existing browser.
`preview/check-language.py <output-directory>` opens the list, the role
menu and the restart confirmation in Russian and English, and checks that a change of
the language reaches another open tab.

### Failure isolation

BB owns recovery for the thread-list slot. If the root renderer or a host hook
throws, BB can switch to its built-in list and offer Reload. Sections have
their own React error boundary so a single broken project or group can be
retried while the other sections remain usable. The diagnostic records the
surface and error category without including row contents. Use this same
boundary placement around independent panels and cards. Async actions still
need their own failure handling.
