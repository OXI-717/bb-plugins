---
name: session-tree
description: Inspect or adjust OXI Session Tree's optional machine groups inside projects, per-project overrides, saved collapse state, thread roles (orchestrator, conductor) and role addresses such as demo:memory.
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

## Role addresses

An address `<project>:<domain>` (`demo:memory`) names a role thread. Find the
thread with `bb oxi-thread-list role resolve <address> --json` each time; do not
save the id. Check the exit code before using the answer:

- `0`: `{"address", "threadId", "role", "revision", "status"}`. `status` may be
  `error`; decide whether to wait or to report it.
- `10` unknown address, `11` archived, `12` deleted, `13` the thread lost its
  role. Do not guess a replacement thread; report it.
- `14` BB did not confirm the state, `1` the command failed or could not reach
  BB. Nothing is known; try later.
- `15` and `16`: damaged storage. Report it.

`role address list [--project P] --json` shows the registry without checking the
threads. `role address set <address> <threadId>` needs a live thread with a role;
an address taken by another thread also needs `--expected-revision N` with the
revision you have just read. After `revision_conflict` read again and reconsider
instead of retrying. `role address unset <address>` frees it. Assign, replace or
free addresses only when the user asked for it.

`role rebind <address> <newThreadId> --dry-run --json` only prints a plan. Report
`copies` whose `stateCheck` is `stores-recipient-id`: these scripts keep the
recipient, and sometimes the provider, in their own state and can stop if only
the address changes. Report `notChecked` as unknown, never as clean. There is no
command that applies the plan, and a move is not atomic: BB, Account Pooler and
Auto Archive share no transaction. README.md has every exit code.
