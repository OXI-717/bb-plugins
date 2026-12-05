# Restart one ACP executor and retain its session

A restart should replace one hung executor, retain the BB thread and resume
the same ACP session. The operator needs two independent confirmations before
a replacement can start: the host observed the original process exit, and any
matching Pooler task lease has been released.

## Available in plugins

In Session Tree the **Проверить допуск исполнителя** action applies to
Antigravity ACP threads, the provider for which Pooler issues native task
leases. The UI reads the thread's current project and environment host,
calls `native.threadRecovery`, and calls `native.checkThreadStopped` only
for an uncertain lease. Pooler scopes the lookup to the host,
project and thread. A successful process check can release that lease. A
missing lease establishes only that Pooler found no matching admission.
An active or ambiguous admission, missing process evidence or an unreachable
host cannot authorize a replacement. No catalog lease belongs to this flow.

## Missing BB contract

The BB 0.51.0 SDK exposes `threads.stop({threadId})`. Its response contains
the operation state and thread status. Internally the host daemon selects a
runtime and the ACP bridge can cancel and kill the session connection. The
plugin cannot select a specific process generation or retrieve an exit
receipt for it. ACP startup can fall back to `session/new` after a failed
restore. Retaining the local transcript alone cannot guarantee continuity of
the provider session. The existing GUI release-runtime proposal covers a
different, less restrictive operation.

Sources for BB 0.51.0:
[SDK result](https://github.com/get-bb/bb/blob/2f766f523f448b2e2167a5cf8370448e1ab93406/packages/sdk/src/areas/threads.ts#L220),
[HTTP stop](https://github.com/get-bb/bb/blob/2f766f523f448b2e2167a5cf8370448e1ab93406/apps/server/src/routes/threads/actions.ts#L447),
[host dispatch](https://github.com/get-bb/bb/blob/2f766f523f448b2e2167a5cf8370448e1ab93406/apps/host-daemon/src/command-dispatch.ts#L120),
[ACP restore](https://github.com/get-bb/bb/blob/2f766f523f448b2e2167a5cf8370448e1ab93406/packages/provider-bridge-acp/src/bridge/bridge.ts#L2783),
[related GUI request](https://github.com/get-bb/bb/issues/5483).

### Proposed upstream operation

1. **Prepare.** For an operator-authorized thread, return a short-lived opaque
   operation ID bound to its host, environment, provider, current executor
   generation and persisted ACP session ID. Check strict resume support
   before stopping. Reject unknown process identity or a shared process that
   cannot be stopped independently. Keep raw process identifiers host-local.
2. **Stop and prove.** Compare the captured generation under the dispatch lock,
   fence new turns, and stop only the captured process via its owning runtime.
   Wait for host-confirmed exit using a stable process handle or equivalent
   identity that survives PID reuse. Return a generation-bound stop receipt.
   A timeout or disconnect yields a pending operation with a status query.
3. **Reconcile admission.** Bind the original admission to this operation
   before stopping. Require the admission provider's acknowledged release for
   that lease, or an authoritative record that the executor was unmanaged.
   For an uncertain native lease, use the same verifier as
   `bb pool native check-stopped <lease-id>`. Keep dispatch fenced while
   either proof is missing. Do not substitute operator attestation.
4. **Resume.** Under the same operation fence, acquire admission and load
   exactly the saved ACP session on the new executor. Return success only
   after the provider confirms that session ID. On failure, return a
   recoverable stopped state. Never create a fresh session or replay a prompt
   as a fallback. Preserve the thread history, queued input and parent links.
5. **Observe and retry.** Reuse the operation ID across double clicks,
   reconnects and daemon recovery. Only one replacement may be live. Report
   the stage and a bounded reason to the UI, including unsupported restore,
   changed generation, unconfirmed exit and retained admission.

Acceptance must cover two sessions on one host, PID reuse, a stale click
after another restart, unavailable host, a replaced or uncertain lease,
daemon loss between stop and resume, and rejected ACP restore. Verify the
neighbor process, transcript, session ID and prompt count independently.
