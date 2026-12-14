# OXI Session Tree

A standalone BB sidebar provider: projects first, optional machine groups inside
each project. Requires BB 0.49+. It uses the public plugin SDK and does not patch BB.

## Controls

Choose **OXI Session Tree** under BB Settings → Sidebar → Thread list, or use
Automatic when this is the only third-party list provider. The bundled **Thread
list** provider stays installed and can be selected again at any time.

In a sidebar header menu, choose **Organize → By project**, then toggle
**Машины внутри проектов**. In a project's menu, **Машины в этом проекте** offers
three choices: inherit the global setting, group by machine, or show no machine
groups. Other projects keep their own choices. These settings are shared between
clients of the same BB server, like the original list preferences.

Only root branches are assigned to a machine group. A child on another host stays
under its parent, with its own existing machine icon. Roots with no host appear
under **Без машины**. Host identity comes from the sidebar feed, never a folder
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
**Проверить допуск исполнителя**. Session Tree checks the selected thread,
project and environment host with Account Pooler. For an uncertain admission,
Pooler checks the specific lease and can release it after verifying the stop.
An absent admission leaves process status unknown. The action reports the
result even when the sidebar is closed.

When a session hangs in Thinking or Working, choose **Перезапустить сессию** in
its actions menu: the sidebar row menu, its right-click menu, the compact
long-press drawer, or the open thread's header menu at any width. After a short
confirmation, Session Tree stops the thread and releases its runtime. It waits
up to 12 seconds for the thread to become idle or failed, then clears the model
context of the same thread. It never clears context on a thread that did not
settle. Child threads, history and bindings are kept. The optional
**Сразу попросить восстановить контекст** checkbox is off by default; when
checked, Session Tree sends one short recovery prompt after the context is
cleared, which starts a new model turn. A second restart of the same thread is
ignored while one runs.

Machine assignments are read from the existing `machineMarksRead` settings
provider. The tree does not rewrite `threadMachineMarks`. When upgrading both
plugins, keep the settings service and editor available. Disable the previous
sidebar content script and its overlay controller when switching to native
rows. Restore the previous renderer together with the old tree on rollback.

## Conductor threads

The open thread's header has a **Дирижёр** toggle. One click marks the thread as
a conductor, another removes the mark; the title is never changed. In the list a
conductor's machine mark turns amber, and a conductor without a machine mark
shows an amber crown in the same place. A failed or stopped conductor keeps the
destructive red, with a small amber dot, so a failure is never masked. Provider
icons stay as they are.

All conductor thread ids are stored in one plugin key and loaded with one
`listConductors` call per window. Every write, including an idempotent one,
publishes the whole list and its request origin on the `conductors` realtime
channel, so the sidebar, headers and other windows update without reloading or
per-row requests. Writes are serialized on the server, and a window never lets
its own slower response override a newer change from elsewhere.

## CLI

`bb oxi-thread-list prefs list --json` lists the current preferences.

- `projectMachineGrouping`: global boolean, defaults to `true`.
- `projectMachineOverrides`: object mapping project IDs to `machines` or `plain`;
  absence means inherit. Example: `{"proj_demo":"plain"}`.
- `collapsedProjectMachines`: internal list of structured project/host keys.

Conductor marks:

- `bb oxi-thread-list conductor list --json` prints `{"threadIds": [...]}`.
  It is read-only; without `--json` it prints one id per line.
- `bb oxi-thread-list conductor set <threadId> --json` and
  `... conductor unset <threadId> --json` are idempotent and print
  `{"threadId": "...", "conductor": true|false, "threadIds": [...]}`.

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
