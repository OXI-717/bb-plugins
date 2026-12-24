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

For a native Antigravity (`acp-agy`) thread, open its actions menu and choose
**Check executor admission**. Session Tree checks the selected thread,
project and environment host with Account Pooler. For an uncertain admission,
Pooler checks the specific lease and can release it after verifying the stop.
An absent admission leaves process status unknown. The action reports the
result even when the sidebar is closed.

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

### Checking the admission dialog themes

After building the plugin, run `npm run preview:build` in the plugin directory.
The preview selects its light or dark palette from `?theme=light` or
`?theme=dark`. To test with the installed BB stylesheet, pass
`-- --theme <bb-stylesheet.css>` to the preview build.
`uv run --with playwright python preview/check-admission.py <output-directory>`
checks the dialog in Chromium, saves both screenshots, and tests for pixels
showing through the panel. Use `--chromium <executable>` for an existing browser.
`preview/check-restart.py <output-directory>` does the same for the restart
confirmation in light, dark and phone widths, and checks that recovery starts
unchecked.

### Failure isolation

BB owns recovery for the thread-list slot. If the root renderer or a host hook
throws, BB can switch to its built-in list and offer Reload. Sections have
their own React error boundary so a single broken project or group can be
retried while the other sections remain usable. The diagnostic records the
surface and error category without including row contents. Use this same
boundary placement around independent panels and cards. Async actions still
need their own failure handling.
