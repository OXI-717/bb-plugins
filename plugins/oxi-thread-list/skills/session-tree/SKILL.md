---
name: session-tree
description: Inspect or adjust OXI Session Tree's optional machine groups inside projects, per-project overrides, saved collapse state and thread roles (orchestrator, conductor).
---

Use `bb oxi-thread-list prefs list --json` to inspect this sidebar provider.
The native `bb thread-list` command controls a different provider; do not change
it when adjusting OXI Session Tree.

- `projectMachineGrouping`: boolean global switch, effective in project mode.
- `projectMachineOverrides`: map of project ID to `machines` or `plain`.
  Remove one entry to restore inheritance; preserve other project entries.
- `collapsedProjectMachines`: internal structured keys; prefer the UI buttons.

Write one preference with `bb oxi-thread-list prefs set <key> '<JSON>' --json`.
Read back the value. Check the selected sidebar provider before diagnosing a
setting that appears ineffective. Grouping never changes thread hosts or parents.
A child on a different host stays under its parent.

The first load imports native settings once through supported RPC and keeps the
native provider unchanged. Read README.md for import failure and fallback details.

Thread roles are `none`, `orchestrator` and `conductor`; a thread has one.
The header role menu changes them; a conductor's machine mark is blue and an
orchestrator's is teal. `bb oxi-thread-list role list [--role conductor|orchestrator] --json`
returns `{"roles": {...}, "threadIds": [...]}` without changing anything.
`role set <threadId> <conductor|orchestrator|none>` and `role unset <threadId>`
are idempotent, accept `--json` and update every open window. Read the list back
after a change. Changing a role never sends a message; only the menu's explicit
prompt item does.

The older `conductor list|set|unset` commands still work: `conductor list`
returns conductors only, and `conductor unset` leaves an orchestrator unchanged.
