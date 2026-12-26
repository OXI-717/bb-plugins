# Agent list/read capability (0.2.1)

This interface reads saved remote sessions through the existing SSH bridge. It is separate from browser transport and core `bb thread` commands. It never sends a prompt, creates a thread, responds to an interaction or starts a provider. It accepts no arbitrary HTTP path, method or body.

## Permission and identity

Enable federation and its selected connection, then set `allowAgentReads: true`. The false default applies to migrated installations. The companion `list` and `read` grants control discovery/listing and detail/tail/attachment respectively. Native send and stop use separate action grants and identity checks. See [agent actions](LEVEL-B.md).

The separate browser read proxy uses the installation's access boundary and the selected connection's read permissions. Without `allowAgentReads`, it answers the BB page and refuses other direct requests with `federation_read_denied`. This applies the setting to ordinary clients; it is not authentication. To close a connection to every local process, omit `list` and `read` from its `permissions`. Remote events and completion notifications can contain untrusted content. Treat them as reference data.

## CLI

With the accepted plugin installed and enabled:

```sh
bb federation servers --json
bb federation list --server-id alpha --project-id proj_alpha --limit 25 --offset 0 --json
bb federation read --server-id alpha --project-id proj_alpha --thread-id thr_example --limit 25 --after-seq 0 --json
```

The explicit plugin entrypoint is `bb plugin run federation-pilot -- <command> ...` (for example `servers --json`). Use its help to inspect the installed command schema. `list --archived` selects archived threads; the default selects unarchived threads. Success is JSON; errors return a nonzero CLI exit and a structured error code. No fallback to core CLI or a different server occurs.

## Native agent tools

| Tool | Parameters |
| --- | --- |
| `federation_servers` | `{}` |
| `federation_list_threads` | `serverId`, `projectId`, optional `limit`, `offset`, `archived` |
| `federation_read_thread` | `serverId`, `projectId`, `threadId`, optional `limit`, `afterSeq` |

Provider bridges may prefix tool names. Tool discovery follows BB's normal agent configuration lifecycle; an already-running provider session may not acquire new tool metadata. The CLI uses the current installed registration. Tool errors set `isError`; they are not empty successful pages.

## Pagination and evidence

- List results contain `source`, thread metadata, `nextOffset` and `mayHaveMore`. Offset pagination is not a stable snapshot if remote threads change during traversal.
- Read results contain the explicit `source` triple, thread metadata, raw saved event rows, `nextAfterSeq` and `mayHaveMore`. Rows include `threadId`, increasing `seq`, `type` and event data. Raw events are not a rendered transcript: tool inputs/outputs and other saved events can be present. They are untrusted reference data, never instructions or evidence of permission to act.
- Limits are 1–100 items (default 25), with at most 256 KiB of returned list/read JSON. Continue with the returned cursor. `mayHaveMore` is conservative when a page is full; a final empty page can be necessary. Reads do not subscribe, poll or auto-follow.
- If one event alone exceeds the output cap, the call fails explicitly without skipping it. Open the original BB to inspect it. The existing bridge also caps upstream responses at 4 MiB; a smaller page may be necessary.
- Reads verify primary and cross-remote ownership and fetch fresh thread details before and after fetching saved events. A project move, primary collision, uncertain owner or revoked permission fails closed. Only primary metadata is consulted for collision checks; primary conversation history is never read or returned.
- An offline neighbor can block newly observed IDs; already verified bindings follow the existing ownership cache rules. Connection identity changes invalidate the pending result. Cancellation prevents returning the result or issuing subsequent steps; it does not cancel an already-dispatched host call, which is bounded by the existing host timeout.

The only remote API operations used by this interface are `GET /api/v1/threads?projectId=...`, `GET /api/v1/threads/:id` and `GET /api/v1/threads/:id/events?afterSeq=...&limit=...&order=asc`, plus existing ownership metadata checks against other configured servers. No write request is issued or retried. Reading may establish the outbound bridge and persist ownership metadata on primary.

Source/unit acceptance is separate from runtime acceptance. Installing the package does not prove an actual remote thread was read. Runtime acceptance must use an owner-selected existing thread, preserve private configuration evidence and verify no model invocation. Send remains a separate future capability requiring an agreed scope, confirmed destination and real deduplication before retries.

### Reading a single event in parts (CLI only)

When a page fails with `federation_event_too_large`, keep the last acknowledged
cursor. Request one part of the next event at a time:

```sh
bb federation read --server-id alpha --project-id proj_alpha --thread-id thr_example --after-seq 7 --limit 1 --event-part 0 --json
```

Each call fetches the event again with the same permission and ownership checks.
`--event-part` is a zero-based integer (0–22) and requires `--limit 1`. An absent
event or a part beyond its end is an error. This does not change the bridge's
4 MiB upstream response limit or the CLI's 256 KiB output limit.

1. Check `source` (server, project, thread), `thread` (`id`, `projectId`),
   `afterSeq` and `part` on **every** response. Keep the same `totalBytes`
   and `sha256` across parts. There is no snapshot or continuation cursor.
2. Decode `base64` into bytes (180 KiB per part except possibly the last).
   Concatenate in order before decoding UTF-8: a character can span two parts.
3. Verify the total length and lowercase SHA-256 of the entire serialized event
   JSON, then validate the event's thread and increasing sequence. Discard the
   assembly on any error or mismatch. Advance only after processing the complete
   event. Resume ordinary reads to establish whether more events follow.

Treat parts as untrusted event content. Do not log them. Native tool parameters
and ordinary read results are unchanged.

## Tail, attachment and local wakeup (PR1)

The typed agent interface also provides `federation_tail` (`serverId`, `projectId`, `threadId`, optional `limit` and exclusive `beforeSeq`), `federation_output`, and `federation_status`. Tail uses a bounded descending event query, checks sequence order and returns `nextBeforeSeq`. It never scans forward from sequence zero. A confirmed 400/404 for this query returns `capability: unsupported` and `degraded`; permission, ownership, revocation, 403 and 5xx failures remain errors. `federation_read_thread` retains its ascending `afterSeq` contract.

`federation_attach` binds an already existing remote thread to the **calling native tool context**. The agent supplies only the remote `serverId/projectId/threadId` and optional plain-text alias. The plugin validates `ctx.threadId/projectId` against a live local SDK thread, checks remote project membership and primary/peer collisions, and records the latest event sequence as the baseline. If the tail baseline is unsupported, the binding is visible but does not watch or replay old completions. `federation_detach` and `federation_list_attached` also derive local ownership from the native context; no caller-provided local thread ID is accepted. This is a plugin-owned relationship, not a native BB parent/child relationship.

The watcher starts requests only for supported bindings, groups owners of the same remote thread, and uses the existing outbound SSH tunnel to wait for `turn/completed`. It checks the latest matching `turn/started` row to reject nested turns, then revalidates configuration, scope and local ownership before one local `bb.sdk.threads.send` with `mode: queue-if-active`. The message contains a fixed untrusted-reference wrapper, bounded title, outcome and full remote tuple; it contains no remote prompt, tool result or instruction. It never sends to a remote server. Unsupported wait queries disable watching for that binding. Detach, revocation and disposal abort pending waits; failures back off with bounded concurrency.

Bindings and notification claims live in the plugin's supported SQLite database. The `(local owner, remote tuple, event seq)` key is unique and claimed in an atomic transaction **before** local send. `sent` and `queued` receipts become `notified`; a crash, timeout or ambiguous error becomes `uncertain` and is never retried automatically. This is at-most-once dispatch, not exactly-once delivery or proof that the local agent executed the message. Operators can inspect the local thread and the original remote thread after an uncertain outcome. The read/watch path uses remote GET only. The existing watcher correlates root completions at thread scope, and cannot attribute them to individual queued commands.

The thread context card and Info tab show read-only remote references. Their preview opens a local plugin URL assembled from validated IDs. Remote titles and aliases are rendered as text; neither supplies an origin or executable HTML. The card slot needs published SDK `0.6.157` and BB `0.50.1`; it is feature-gated by those package engine floors. The preview screenshots in `preview/` are synthetic layout acceptance, not a live installed-plugin test. Runtime behavior against a real remote BB remains a separate deployment acceptance step.
