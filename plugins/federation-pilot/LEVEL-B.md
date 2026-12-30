# Native federation actions

The controller configures outbound grants for existing projects on leaf BB servers. Native tools resolve the owner from BB's authenticated tool context. The plugin exposes no action ingress for remote sessions and does not send local credentials to a recipient. Remote completion notices continue to use local attach bindings.

## Send

Grant `send` explicitly and set `relayThreadId` to an existing, dedicated sender thread on that leaf in the selected project. The tool accepts `serverId`, `projectId`, `threadId`, a UUIDv4 `idempotencyKey`, `text`, `mode` and `autoAttach` (default true). Every send freshly verifies that the target and relay are distinct, live and in the exact project. It checks for local and peer ownership collisions. Stock BB requires the sender ID to exist at the recipient, and a valid relay yields agent attribution. BB marks agent-origin requests with `permissionEscalation=deny`. The provider still applies its configured permission and approval behavior. The transport creates a plain text input with a fixed prefix, no command mentions, and no caller-selected execution options. [Sender resolution](https://github.com/get-bb/bb/blob/desktop-v0.50.1/apps/server/src/services/threads/thread-send.ts) · [Permission escalation](https://github.com/get-bb/bb/blob/desktop-v0.50.1/apps/server/src/services/threads/thread-runtime-config.ts)

Modes map to BB's `steer`, `queue-if-active` and `auto`. Stock BB steers an active turn for `steer` and can start an idle one. `queue-if-active` generally queues behind active work, and BB can convert it to a steer when the active main run is idle. BB can queue any mode behind admission or execution waits. A `sent` or `queued` result is a BB receipt. [Request schema](https://github.com/get-bb/bb/blob/desktop-v0.50.1/packages/server-contract/src/api/threads.ts) · [Dispatch rules](https://github.com/get-bb/bb/blob/desktop-v0.50.1/apps/server/src/services/threads/dispatch-attempt.ts)

The message goes through the stock agent send with the receiver-local sender ID. The native dispatch request also carries `originServerId`, `originThreadId` and `hop: 1` in `pluginSubmission.data`, constructed from local installation state and the native owner. The receiving BB may expose this data to dispatch hooks. It may discard it when the message queues. The metadata is not authenticated attribution on a vanilla receiving BB and is never accepted back as authority. Only the direct first hop is implemented. [Dispatch hook contract](https://github.com/get-bb/bb/blob/desktop-v0.50.1/packages/plugin-sdk/src/backend-contract.ts)

Automatic attach requires `read` and `allowAgentReads` on the same connection. It commits a watchable binding and baseline before the send transport and verifies the binding still exists at admission. Unsupported baselines refuse the send. Setting `autoAttach: false` opts out of attachment without granting read access. The watcher reports later root completions at thread scope, without claiming which queued command caused a completion.

### Completion notices and write admission

The controller checks bounded BB event evidence for a local root turn with user attribution, a matching input acceptance, and no newer request. BB 0.52 reports a request without a system label as `unlabeled`; the plugin treats that value like an absent field and refuses every other label.

Two kinds of turns never authorize an action: any turn of a thread that has a parent, and the first turn of a new thread. The owner starts a root thread and requests the action in a later message there. If BB does not return the thread record, or returns it without the parent field, the action is refused.

The origin check is a safeguard against actions the owner did not ask for. It is not a proof of who wrote a message and does not replace `requireApproval`. Enable `requireApproval` where every send and stop needs an explicit decision.

BB 0.50.1 omits the daemon turn ID from the plugin tool context. A single queued human input can also look like direct input in stored events, so the plugin cannot use a later root or a confirmation form to lift a notification barrier. [Native tool context](https://github.com/get-bb/bb/blob/desktop-v0.50.1/apps/server/src/internal/tool-calls.ts) · [Queue dispatch record](https://github.com/get-bb/bb/blob/desktop-v0.50.1/apps/server/src/services/threads/queued-messages.ts)

Before local notification, the watcher records a durable per-thread barrier in the same transaction as its one-attempt claim. It tags the notification with the native plugin ID. The barrier applies to both send and stop, including after a later owner message, detachment, restart or uncertain delivery. To use either action again, the owner can directly start a fresh local thread and request the action after its first turn. The final write transaction checks the barrier again. A notification claimed before that transaction prevents the write.

## Stop and approval

`federation_stop` accepts the same destination tuple and UUIDv4 key. It checks the current `stop` grant and owner, verifies the exact remote identity and active status, and calls only `POST /api/v1/threads/:id/stop` with no body. BB chooses the current turn at execution, so it may stop a replacement turn or release an idle provider process during a race. It preserves the saved thread. A response of `{ok:true}` acknowledges the request. The caller must separately check final status. [BB stop route](https://github.com/get-bb/bb/blob/desktop-v0.50.1/apps/server/src/routes/threads/actions.ts)

When either the installation or connection sets `requireApproval`, BB shows the exact action and tuple in the calling thread. The plugin captures the originating root and request before opening the form. After approval, normal completion of that same root is allowed. A new root, a later steer, a stop request still awaiting the local daemon, cancellation, a notification barrier, a changed grant or an unverified target prevents dispatch. The final origin snapshot includes BB’s thread-scoped interruption event. The final local thread and grant checks follow remote verification and precede the last native origin snapshot. The plugin checks cancellation and admits the action without another asynchronous read.

The tool accepts approval only from BB's native pending interaction result. Stock BB exposes form submission through its authenticated operator API, and the result does not distinguish an interactive click from an API submission. Deploy this feature only where agent runtimes lack operator API access, including access that would let them submit forms, change settings, or control threads directly. Keep operator credentials and routes outside the agent runtime; the plugin cannot enforce that separation. [BB interaction route](https://github.com/get-bb/bb/blob/desktop-v0.50.1/apps/server/src/routes/threads/interactions.ts) · [BB interaction result](https://github.com/get-bb/bb/blob/desktop-v0.50.1/apps/server/src/services/interactions/pending-interactions.ts)

## Audit and retry

The plugin database records attempts delivered to the native tool handler, validated destination selectors, a stable local installation identifier, the calling thread and project, timestamps, keys and outcomes. BB can reject malformed tool arguments before the plugin handler sees them. The plugin stores a keyed payload digest for idempotency and keeps message text and raw errors out of these tables.

Each admitted request atomically claims its key within the native owner thread before dispatch. A different payload or action with that key is a conflict. At most five fresh claims per minute may pass for the same native owner or destination thread. Duplicate and ambiguous requests are never replayed, including after reload. A crash can leave a `dispatching` audit row without a receipt. Treat it as uncertain and inspect the original thread. Claims are retained across restarts.

`spawn` and `archive` are reserved scopes. This change adds no dispatch route for either action.
