# Native federation actions

The controller configures one-way project grants. A connection points to one existing remote project. Native tools resolve the owner from BB's authenticated tool context. The plugin provides no action ingress for remote sessions and never passes controller credentials to a recipient. Existing attach completion notices continue to use local bindings.

## Stop

`federation_stop` accepts `serverId`, `projectId`, `threadId` and a UUIDv4 `idempotencyKey`. It checks the current `stop` grant, verifies the local calling thread and remote tuple, checks for primary and other-server collisions, and requires remote status `active`. It invokes the fixed `POST /api/v1/threads/:id/stop` with no body and a single transport attempt.

When `requireApproval` is set globally or on the connection, BB presents a confirmation in the calling thread. The form shows the exact stop target. Denial, cancellation, an unavailable or invalid response, a changed scope or a no-longer-active target prevent dispatch. The tool has no input field for approving a request.

BB selects the active turn when it handles the stop. If a replacement turn starts between the active check and the POST, BB can stop that replacement. The endpoint does not accept a turn comparison token. Its lifecycle can release an idle provider process during a race and preserves the saved thread. Acknowledgement means BB responded `{ok:true}`; the caller must check remote status separately for the final outcome. The action sends no prompt or transferable access to the receiving BB. [BB route and lifecycle](https://github.com/get-bb/bb/blob/desktop-v0.50.1/apps/server/src/routes/threads/actions.ts)

## Send and provenance limits

`federation_send` accepts the same destination and opaque key plus `text`, `mode` and `autoAttach` (default true). On BB 0.50.1 it preflights the request and refuses dispatch. `autoAttach: false` opts out of a binding only. A send grant carries no implicit agent read or attach scope. No binding changes when send is unavailable.

The native BB modes corresponding to `steer`, `queue` and `auto` are `steer`, `queue-if-active` and `auto`. The public send route classifies the request as an agent message only with a valid sender thread in the **receiver's** database. A missing or self sender under the stock route becomes user-origin. `originPluginId` is independent of that author decision. [Send schema](https://github.com/get-bb/bb/blob/desktop-v0.50.1/packages/server-contract/src/api/threads.ts) · [Sender resolution](https://github.com/get-bb/bb/blob/desktop-v0.50.1/apps/server/src/services/threads/thread-send.ts) · [Author selection](https://github.com/get-bb/bb/blob/desktop-v0.50.1/apps/server/src/services/threads/dispatch-author.ts)

Even if an operator pins an existing receiver-local relay thread, BB keeps only that relay's identity. For example, a remote steer can enter an already human-started root, and the next tool call still has the same local `threadId` and `projectId`. Inspecting the latest root alone would classify the mixed turn as human-origin. Event queries expose recorded send events, but the native tool entry drops the daemon's turn ID before invoking the plugin. The dispatch hook can classify a steer or queued group at admission, but its context is separate from the tool call. Neither SDK supplies an immutable association between that call and the author data for all delivered inputs. Passing origin and hop in text or caller JSON supplies no trusted provenance. Independently configured controllers could interpret the next tool invocation as a new hop. [Native tool context construction](https://github.com/get-bb/bb/blob/desktop-v0.50.1/apps/server/src/internal/tool-calls.ts) · [Stored turn attribution](https://github.com/get-bb/bb/blob/desktop-v0.50.1/apps/server/src/services/threads/thread-events.ts)

For an enabled send path, BB would need an authenticated inter-server agent dispatch contract with immutable origin and hop attribution and trustworthy provenance at the destination tool call. Before sending, the plugin would additionally need to persist a verified binding with a supported watcher baseline for the native caller when auto-attach is selected. The existing watcher captures later root completions of the thread; events do not prove which command caused the root turn.

## Audit and retry

The plugin database records attempts delivered to the native tool handler, validated destination selectors, a stable local installation identifier, the calling thread and project, timestamps, keys and outcomes. BB can reject malformed tool arguments before the plugin handler sees them. The plugin stores a keyed payload digest for idempotency and keeps message text and raw errors out of these tables.

Each admitted request atomically claims its key within the native owner thread before dispatch. A different payload or action with that key is a conflict. At most five fresh claims per minute may pass for the same native owner or destination thread. Duplicate and ambiguous requests are never replayed, including after reload. A crash can leave a `dispatching` audit row without a receipt. Treat it as uncertain and inspect the original thread. Claims are retained across restarts.

`spawn` and `archive` are reserved scopes. This change adds no dispatch route for either action.
