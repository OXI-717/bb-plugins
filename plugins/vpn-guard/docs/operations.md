# VPN Guard operations and limits

VPN Guard is a separate BB 0.46+ plugin. It starts in **Observe** mode with no machines selected. Installation and build do not enable enforcement. Select the enrolled machines that may run protected work, then explicitly switch to **Enforce**. An empty selection cannot be enforced. The panel and `bb vpn-guard status --json` show the selected machines, their VPN decisions, stopped turn IDs and native plugin changes.

```
bb vpn-guard status --json
bb vpn-guard hosts <host-id> [host-id...]
bb vpn-guard enforce
bb vpn-guard observe
```

`bb vpn-guard hosts none` clears the selection after returning to Observe. Status for unselected machines is shown as `outside scope`; their VPN state is not read and an offline unselected machine cannot block protected work elsewhere. An enrolled machine that disappears after selection stays in scope with `unknown` state. On each selected machine, install a trusted writer for `~/.local/state/vpnks/vpn-state.json` before enforcing. The server never substitutes its own VPN state for a remote machine's state.

A disappeared selected machine can be unchecked in the panel or removed with `bb vpn-guard hosts <remaining-id>...` (or `none` in Observe). Existing missing selections may remain while the selection is edited; a newly added ID must be enrolled.

The host entry reads only that machine's file. Schema is `oxi-vpnks/vpn-state/2`, `updated_unix` is seconds, and `state` is `connected` or `disconnected`. Only coherent `connected` evidence allows protected work: file age ≤90 seconds, successful IPv4 probe age ≤390 seconds, matching tunnel/probe epochs, and the expected interface/core. Future timestamps fail closed. Confirmation is mandatory; there is no verification opt-out. The opened inode must be a root-owned regular file, without group/world write permission, at most 4096 bytes; symlinks and future timestamps fail closed. Reads are bounded to 4097 bytes, overlapping stalled reads coalesce, and a one-second timeout returns `unknown`. The status check makes no external VPN request.

Enforcement checks the selected target host at each `message.dispatch` checkpoint. Protected sends wait in BB's queue while VPN state is disconnected or unknown. A five-second reconciliation loop stops already-running protected threads on selected bad hosts; a machine that merely cannot be read is subject to the [observation grace period](#observation-grace--выдержка-наблюдения). Rechecks release waiting sends when their selected host recovers or Observe is selected. Stopped turns are recorded but never replayed automatically. The guard stays loaded so its waiting messages are not orphan-swept. Every provider ID is protected, including generic ACP engines and future IDs, except the exact Kimi/Z.ai routes: `kimi`, `zai`, `z-ai`, `acp-opencode-kimi`, `acp-opencode-zai`. A model name containing Kimi or GLM does not exempt a generic engine. Linked Pooler checks all its providers except Kimi and Z.ai, including OpenCode Go. This is admission control; already-issued traffic and Send-now remain outside a strict network guarantee.

## Optional global native plugin suspension

Admission and thread stopping do **not** close the native providers' independent model, usage, OAuth, or background requests. If the owner accepts the effect across **all** BB machines, they may enable a separate option:

```
bb vpn-guard global-suspend on --ack-global
bb vpn-guard global-suspend off
```

While Enforce is active and any selected host is bad, this option disables only `provider-codex` and `provider-claude-code` plugins. It does not disable `provider-acp`, which also supplies providers outside this policy. A native plugin disabled this way is unavailable on healthy machines too. The option is off by default. Guard automatically restores confirmed `ownedDisabledPlugins` after the manual block is released and every selected machine has current connected VPN proof. Recovery retries on subsequent reconciliations, including after restart. Turning the option off stops new ownership but does not discard outstanding recovery: Guard continues to re-suspend still-owned plugins on unavailable VPN, even in Observe, until their recovery completes with verified VPN. Clearing machine scope also keeps them paused until a nonempty healthy scope is selected, or an operator explicitly uses `bb vpn-guard restore-owned`. Plugins already disabled before Guard remain disabled. BB does not distinguish a redundant manual disable of a plugin already paused by Guard; it may resume when VPN returns. Interrupted disables stay ambiguous and require acknowledgment; Guard never infers ownership from a disabled state alone.

The ownership journal records an enabled native plugin before Guard attempts to disable it, then records confirmed completion. A crash or error between those writes leaves `ambiguousPluginChanges`; Guard will not restore those entries. Manual repair is required after inspection. Plugins already disabled before Guard acts are never claimed. BB does not expose an actor/revision compare-and-swap for plugin toggles: if a user redundantly disables a plugin while Guard owns it, that intention is indistinguishable. **Explicit restore may re-enable such a user-disabled plugin.** The panel shows this warning next to the restore control. Review plugin settings and coordinate manual changes before restore. The journal is a recovery record, not a transactional ownership guarantee.

An ambiguous pending entry also holds normal dispatches for its native provider. After reviewing and, if needed, manually repairing the plugin state, use the panel's reviewed acknowledgment or `bb vpn-guard acknowledge-ambiguous <plugin-id> --reviewed`. This changes only the pending journal; it never enables a plugin. If global suspension remains on while a selected host is bad, the next reconciliation may try to suspend an enabled plugin again. Suspension and running-thread cleanup are attempted independently, with failures reported together; a failed operation does not silently skip the other.

## What the implementation establishes

In an isolated BB 0.46 instance with separate data directory and port, disabling `provider-codex` removed its provider registration from `bb provider list`; enabling it restored the registration and its usage maintenance capability. The same disable/enable cycle was observed for `provider-claude-code`. No enrolled host or active bridge was present in that instance, so this does **not** establish termination of an already-running bridge, active connections, or all in-flight maintenance requests. The fake SDK tests verify only policy decisions, storage and calls. Strict network denial of native maintenance remains unproven, even with global suspension.

The Account Pooler independently gates its own model, OAuth, usage, profile, reset and background requests. VPN Guard does not change pool settings, accounts or secrets. It does not intercept arbitrary cross-plugin fetches. Already-running script automations are not stopped; future agent automations use the ordinary admission path, while script-mode network activity is outside this guard. Explicit Send-now bypasses `message.dispatch`. Detection of running turns takes up to five seconds plus host RPC and stop latency. In-flight connections can continue. This is BB control, not a packet firewall or VPN kill switch.

The plugin's focused tests cover state file validation, admission, host scope, stop selection, queue recheck, ownership across restart, interrupted disable, concurrent mode writes and abort listener cleanup. Build and tests do not install or enable it on a working BB.

## Ручная блокировка / Manual block

В панели **«Заблокировать»** (EN: **Block**) блокирует защищённую работу на выбранных машинах даже при подключённом VPN и в режиме наблюдения. Настройка сохраняется после перезапуска. В статусе `manualBlock` показывается отдельно от фактического VPN; данные VPN не подменяются. Требуется хотя бы одна выбранная машина.

```
bb vpn-guard block
bb vpn-guard unblock
```

**«Снять блок»** (EN: **Unblock**) сохраняет текущий режим Observe/Enforce и перечитывает очередь. Новые остановленные Guard треды продолжаются после восстановления VPN и проверок активности; старые записи истории сами не запускаются. Наблюдение не снимает ручной блок: для этого нужна отдельная кнопка или команда `unblock`. При включённом ручном блоке нельзя очистить весь список машин или восстановить встроенные плагины. Если включена дополнительная глобальная блокировка, она действует и при ручном блоке. После снятия блока Guard автоматически восстанавливает свои подтверждённые отключения, когда VPN подключён на всех выбранных машинах.

The persistent `manualBlock` override blocks protected dispatches and stops protected running turns on selected machines even with connected VPN and in Observe. Real VPN status remains visible. At least one selected machine is required. Unblock retains Observe/Enforce and rechecks the queue; newly recorded Guard stops can continue after verified recovery and activity checks. Historical stops are not imported. Observe does not release a manual block. Global native suspension, when explicitly enabled, also applies during manual block; restore is forbidden until unblock; confirmed Guard-owned native plugins then resume automatically when all selected machines have current VPN proof. All existing Send-now, script, bridge and in-flight limitations still apply.

## Связь с Pooler / Pooler linkage

Guard защищает также `acp-oxi-cursor` и `acp-oxi-devin-pool`: обычные сообщения удерживаются и запущенные защищённые треды останавливаются на выбранных машинах.

В Account Pooler включите **«Подчиняться VPN Guard»** или выполните `bb pool config set vpnGuardEnabled true`. Требуются VPN Guard 0.1.2+ и Pooler 0.4.14+. Настройка сохраняется; старые конфигурации не включают её автоматически. Pooler запрашивает версионированное решение Guard для **машины сервера пула**, а не доверяет имени клиента. Поэтому при переносе пула выберите эту машину в Guard. Ручной блок действует даже при подключённом VPN; недоступный/отключённый/старый Guard, неизвестная машина сервера, неправильный ответ или таймаут дают временный локальный 503 до обращения к защищённому провайдеру. Китайские провайдеры не затрагиваются.

Все обращения, которые выполняет пул (модели, OAuth, обновление токенов, квоты, профиль и фоновые запросы), используют общий сетевой барьер. Уже открытые запросы и потоки пула отменяются при следующей проверке активных запросов (период 1 с плюс время решения Guard). Это отмена средствами fetch/AbortSignal, не гарантия нулевого трафика уже переданных пакетов. Состояние VPN в статусе остаётся настоящим; список заблокированных провайдеров отражает обе политики.

Enable **Follow VPN Guard** in Pooler (`bb pool config set vpnGuardEnabled true`). Requires Guard 0.1.2+ and Pooler 0.4.14+. This persisted opt-in checks a versioned Guard decision for the actual pool server host before provider-owned outbound calls, without caching allows. Missing/disabled/old/unresponsive Guard or invalid identity/response denies protected traffic locally. Select the pool server host in Guard; remote client identity does not choose this scope. Chinese providers remain independent. Open Pooler requests/streams are aborted at the next active-request check (1 s plus policy latency), using AbortSignal rather than packet-level isolation.

## Automation recovery / Восстановление автоматизаций

With automation coordination enabled, controller-owned schedules resume automatically when the selected BB server has confirmed VPN evidence and no manual block, controller hold or legacy lock remains. This includes edited or previously ambiguous pauses; there is no review checkbox. Guard obtains a current controller revision before resuming, and changed revisions are retried rather than forced. Manual Raycast and emergency holds require explicit Resume. Native plugin recovery follows its own ownership journal and waits for every selected machine to have confirmed VPN.

При подключённом контроллере расписания возобновляются автоматически после восстановления подтверждённого VPN на выбранном сервере BB. Ручная пауза и аварийный стоп сохраняются до кнопки «Возобновить». Дополнительной галки подтверждения нет. Ранее отключённые расписания вне списка восстановления не включаются; расписание в списке может возобновиться, даже если его редактировали или повторно выключали вручную. Для сохранения паузы используйте общий ручной блок автоматизаций.

При включённой настройке «Приостанавливать встроенные Codex и Claude без VPN» Guard отключает их глобально, а после восстановления VPN на всех выбранных машинах возвращает только свои подтверждённые отключения. Ранее выключенные плагины не затрагиваются. Неоднозначные операции после сбоя остаются в журнале для проверки.

## Fast protection and event history / Быстрая защита и журнал

VPN/native/thread reconciliation and configuration writes use a separate serialized lane from controller operations. A slow controller call no longer holds that lane. Configuration RPCs report the saved policy while automation coordination may still be pending: inspect `automations.busy`, `needsReconcile`, `error`, `lastAttemptAt`, `lastSuccessAt` and `retryAt`. Controller actions remain serialized. Policy/scope/VPN changes invalidate old operation responses; an old successful response does not confirm the new intent or clear its binding. The latest policy is reconciled again. The `automation_failed` event is written only when controller calls keep failing for more than 30 seconds (`AUTOMATION_FAILURE_CONFIRM_MS`); a shorter outage stays in `automations.error` and the log but not in the event journal, and `automation_recovered` is written only after a journalled failure.

A controller command may run for 90 seconds (`status`), 75 seconds (`hold`, `pause`), 30 seconds (`release`) or 150 seconds (`resume`). After a failure the next attempt starts no earlier than `retryAt`: 5 seconds later for the first six failures in a row, then 10, 20, 40 and at most 60 seconds. A hold that protection needs is always retried after 5 seconds. A success, a saved setting, a VPN change on a selected machine, a hold that starts or stops being needed, or an operator action returns to the 5-second pace and does not wait for `retryAt`.

A routine `status` that takes longer than 2.5 seconds and finds no pending recovery is followed by a rest twice as long as the check took, at most 60 seconds. Quicker checks keep the usual 5-second cycle. During the rest `automations.busy` is `false`, so the controller host and executable can be changed. A hold, a release, an operator action, a saved setting or a VPN change on a selected machine does not wait for the rest. A pause or a pending recovery created outside Guard may be noticed up to a minute later than before.

`automations.error` keeps the last failure while the next attempt runs. When the controller itself refuses an action, the error and the log line `VPN Guard controller_refused action=<action> code=<code>` name one of these codes: `snapshot_changed`, `hold_active`, `recovery_incomplete`, `identity_unconfirmed`, `busy`, `preflight_blocked`, `journal_invalid` or `other`. A refusal is never treated as success. The controller's own wording may contain schedule names, so it stays on its machine: run its `protection status` there for details. Timeouts and unusable answers are written as `VPN Guard controller_unavailable stage=<stage> action=<action> category=<category>`.

The log names a failure once, not on every attempt. The next line about it appears only when something changes:

| Line | When |
| --- | --- |
| `controller_unavailable stage=<stage> action=<action> category=<category>` | a failure begins, or its machine, executable, stage, action or category changes |
| `controller_refused action=<action> code=<code>`, then `automation coordination failed; retry scheduled` | the controller begins to refuse an action, or its code changes |
| `automation coordination failed; retry scheduled` alone | an attempt failed for another reason, for example an incomplete pause |
| `controller_unavailable stage=confirmed action=<action> category=<category>` | the same failure has lasted for more than 30 seconds; written once. A refusal has the category `refused.<code>`, any other failed attempt `action=coordinate category=incomplete` |
| `controller_available again` | an attempt succeeded after a failure |
| `controller_disconnected` | automation coordination was switched off while a failure lasted |

The category `host_offline` means that the call did not reach the machine and that BB lists it as not connected. It has no `stage=confirmed` line: a machine may stay off for days. If only one of the two is known, for example because the list of machines could not be read, the category stays `host_unavailable`. A program that fails on a connected machine is never reported as `host_offline`. `automations.error` and the pace of the attempts do not depend on what was logged.

A hold and an explicit pause do not wait for other controller work. When protection needs a hold or the operator asks for a pause, Guard cancels a running `status`, `release` or `resume` and starts no new one before it. A `hold` or `pause` that has started always runs to its end. The panel keeps Pause available meanwhile; Resume is unavailable only while a change is being applied, not during a routine check. Cancelling stops the controller process, but a request it has already sent to BB can still take effect; the hold or pause that follows pauses that schedule again. Running scripts and scheduler transitions still have the documented in-flight limits. Protection admission and thread/native reconciliation continue separately. Slow native plugin lifecycle operations and host checks still contribute latency; this is not a hard real-time or packet-level guarantee.

The collapsible RU/EN event history retains at most 100 records in plugin KV: observed VPN state and fixed reason, manual block, stop requests, confirmed native suspension/recovery and automation hold/release/recovery/failure. Only bounded IDs, timestamps, allowlisted event/reason codes and native plugin IDs are stored. No raw exception text or provider payload is recorded. Journal write failures do not stop protection. New history is not inferred from historical stopped IDs.

Сбой контроллера записывается в лог один раз, когда начинается, и ещё раз, когда меняется или заканчивается. Выключенная машина контроллера имеет отдельную категорию `host_offline`. Частота попыток и ошибка на панели от этого не зависят.

Проверка VPN и остановка тредов больше не ждут медленного контроллера автоматизаций. Панель показывает «Применяется», пока он работает. После сбоя она называет причину и не прячет её во время следующей попытки, а между попытками показывает время следующей. Первые шесть сбоев подряд повторяются через 5 секунд, дальше пауза растёт до минуты; блок, нужный для защиты, всегда повторяется через 5 секунд. Кнопки ручного блока и «Приостановить» остаются доступны, пока контроллер работает: блок и явная пауза прерывают чтение состояния, снятие паузы и возобновление и ставятся сразу. «Возобновить» недоступна только во время уже идущего изменения, а не при обычной проверке. Запоздалый ответ старой операции не подтверждает новое состояние защиты. Запрос, который контроллер уже успел отправить в BB, может выполниться; следующий за ним блок или пауза снова приостановит это расписание.

«Журнал событий» хранит последние 100 наблюдений и действий с временем и причиной. История доступна после перезапуска; старые события задним числом не создаются. Ошибка записи журнала не отключает защиту. История не является доказательством полного прекращения сетевого трафика или уже выполняющихся скриптов.

### Released or weakened protection / Снятие и ослабление защиты

A separate log keeps up to 100 changes that release or weaken protection, so frequent VPN events do not push them out. While Guard's own entries take more than half of the log, the oldest of them go first. `status.changes` returns `at`, `kind`, `by` and, where it applies, `hostId` or `pluginId`:

| `kind` | What changed |
|---|---|
| `manual_block_released` | the block of one machine (`hostId`) or of all selected machines was released |
| `mode_observe` | Enforce was switched to Observe |
| `host_unprotected`, `host_direct` | a machine left the protected scope or no longer needs a VPN |
| `native_suspension_off`, `native_restored` | suspension of native plugins was turned off, or a plugin paused by Guard was enabled |
| `ambiguous_acknowledged` | an entry that waited for review was cleared |
| `automation_disconnected`, `automation_controller` | the schedule controller was disconnected or replaced |
| `automation_released`, `automation_resumed` | Guard released its own hold, or schedules were resumed |
| `state_reset` | saved protection state could not be read at start, and the initial one is used |

`by.kind` is `plugin` (named by BB), `thread` or `cli` (as the client reports itself), `client` (the page or another BB client) or `guard`. Only Guard's automatic recovery and start are written as `guard`. A call by another plugin that would release or weaken protection is refused, changes nothing and leaves a warning in the plugin log; reading and strengthening stay open. The log does not stop anyone who acts on behalf of the BB owner. A failed write leaves a warning and never undoes the change or interrupts protection.

Отдельный журнал хранит до 100 записей о снятии и ослаблении защиты: когда, что было и что стало, кто попросил. Плагин называет сам BB. Тред и команда записываются со слов клиента, а страницу нельзя отличить от другого клиента BB. Автоматический возврат после восстановления VPN записан как действие самого Guard. Другим плагинам Guard отказывает в снятии и ослаблении, читать и усиливать защиту они могут. Журнал показывает снятие, но не останавливает того, кто действует от имени владельца BB.

### Thread stop history

“Previously stopped by Guard” is a bounded history of up to 100 distinct thread IDs, not a count of threads currently blocked or awaiting continuation. Recorded threads may already be active, finished, archived or deleted. Expand the section to open a recorded thread using BB navigation; opening it does not send a message. Guard does not automatically continue stopped agent threads. Automation schedule recovery and native plugin recovery are separate.

Thread titles are read from BB only while the history is expanded, with at most four concurrent lookups and up to 100 recorded IDs. Ordinary status/protection checks do not resolve titles. Blank titles and unavailable threads have explicit localized labels; IDs are kept in technical details. Closing the list stops queued lookups and ignores late results.

### Recovering interrupted threads

The history shows titles without technical identifiers. Continue is available for an idle thread with an owned stop observation and no later thread update or queued messages. The server rechecks the stop, current VPN proof and native ownership before sending a normal start message through BB admission. It persists a claim before sending: an uncertain send is never retried automatically. Open the thread to resolve an uncertain request or to continue a changed thread. Old history without an owned observation remains navigation-only. Stopped threads are never replayed in bulk.

Timed-out file reads fail closed but their timeout result is discarded so the next check can read fresh proof. Outstanding underlying file operations remain bounded at 16. Panel status polls coalesce; a slow response is not invalidated by a newer routine tick. A read-only status deadline does not cancel or repeat control mutations.

Continue uses a separate per-thread in-flight fence and a separate durable-claim write queue, so stalled reads or sends cannot hold the protection/configuration lane. It revalidates stop ownership, policy generation, disposal and thread state after asynchronous VPN/claim work, immediately before normal submission. BB exposes no atomic compare-and-send API: a thread update in the final gap cannot be ruled out. Normal start/admission still handles busy threads and current protection.

Automatic recovery uses ordinary BB admission and preserves manual blocks and newer user activity. See [recovery policy / правила продолжения](../../../docs/pool-errors.md).

## Remote host status

The server reads VPN evidence from the selected machine through the host RPC. Each read allows a 10-second host worker deadline; BB adds its own transport allowance. RPC failure produces an unknown state and denies new protected work at once: admission (`message.dispatch`) and Pooler network decisions have no last-known-connected cache or consecutive-failure exemption. Only actions on already-running work use the observation grace period below.

The response is checked again on arrival: the status file must remain at most 90 seconds old and its verified probe at most 390 seconds old, with no future timestamps. These limits also apply when the server and protected machine are different hosts.

`bb vpn-guard status --json` includes `hosts[].rpc` for selected VPN hosts: a safe category (`ok`, `timeout`, `host_unavailable`, `cancelled`, `rpc_error`) and elapsed milliseconds. The category describes the RPC, not VPN health. Failure logs contain the host ID, category and elapsed time, never the exception payload, and are written only when a host's category changes (one line on failure, one on recovery), not on every check. Direct hosts do not need VPN evidence.

### Shared in-flight reads and admission timings

Concurrent `readState` checks for the same machine and Guard policy generation share a single pending RPC, even when they arrive more than 250 ms apart. Every caller still checks evidence freshness at arrival and has its own budget and cancellation. The last departing caller or plugin disposal cancels the shared read; the host RPC also has its own 10-second limit. Guard never caches completed reads or admission decisions. List reads and native point lookups retain their 1-second and 250 ms join windows respectively. Standard V4 can wait up to 4 seconds for policy, host and VPN evidence, within Pooler's 4.5-second budget. Dispatch and V3 retain the 2.5-second deadline.

A shared read can hang although the machine would answer the next one. A read that stays silent for 3 seconds therefore gets one fresh read next to it:

- The first permission wins. It counts from the start of the read that brought it.
- A refusal from either read ends both and wins over a permission that arrives at the same moment. Refusals are: VPN off, an unknown or stale state, a machine that is not connected, an answer nobody can read.
- A manual block or any other change of the policy ends both reads. Checks then ask again under the new policy.
- A second read that fails without an answer changes nothing. When the first one fails, both end, so no check waits longer than with a single read.
- A machine never has more than two reads, however many checks wait and however often the policy changes. A machine that answers in time has one.

This holds for every check that needs VPN evidence: ordinary requests of all providers, new messages, native sessions and the status panel. No admission deadline and no term of a session changes.

A check that runs out of time writes the warning `VPN Guard late check`, once per series and step. Any answer about the machine ends the series. A check of a direct machine whose caller left before the 3.5 seconds were over is not late: it writes no warning and leaves the series as it was. The line names no machine:

| Field | Meaning |
| --- | --- |
| `handler`, `checkId` | which check it was; ordinary checks appear as `networkDecision` without an ID |
| `step` | where it waited: `entry` (no time left when Guard got it), `pool_policy`, `hosts_list`, `read_state` |
| `beforeEntryMs` | for a poll of a running session, the part of its 7.5 seconds that had passed before Guard got it; `null` elsewhere |
| `elapsedMs` | time spent in Guard |
| `readMs`, `reads` | age of the machine read and the number of reads, when the step is `read_state` |

Если чтение состояния машины молчит 3 секунды, Guard начинает рядом второе, свежее. Засчитывается первое подтверждение, отказ любого из двух отменяет оба. Больше двух чтений на машину не бывает. Сроки проверок и сеансов не меняются. Об опоздании Guard пишет одну строку `VPN Guard late check` на серию и шаг, без адреса и имени машины. Если вызывающий сам отменил проверку прямой машины раньше 3,5 секунды, это не опоздание, и предупреждения нет.

`networkDecisionV4` returns the V3 decision plus two optional fields. `hostConfirmed: true` appears only when a fresh catalog read in that check found the machine connected, so Pooler can skip its duplicate enrollment lookup. `timings` holds monotonic durations in milliseconds: `poolPolicyMs`, `hostsListMs`, `readStateRpcMs` (server round trip), `readStateHostMs` (handler execution on the target machine; `null` for older host workers) and `totalMs`. When the budget or the caller ends the check, measured stages are kept and `stageAtTimeout` and `stageElapsedMs` name the stage still waiting. Such a check never reports `hostConfirmed`. `networkDecisionV3` keeps its exact older shape.

`networkDecisionV5` is the V2 decision for ordinary Pooler requests with one addition: `temporary: true` for a direct machine whose check gave no confirmation. The reason is `timeout` (the 3.5-second budget ended, also when a stalled event loop delivered the answer too late), `check_failed` (the catalog read failed before that) or `host_unavailable` (the catalog reports the machine as not connected). A manual block, a pending native plugin restore, a machine missing from the catalog and every refusal for a machine that requires VPN have `temporary: false`. `networkDecision` and `networkDecisionV2` keep their answers. Each unconfirmed direct check writes one debug line, `VPN Guard direct check`, with the provider, the reason (`canceled` when the caller left before the time was over; the answer stays `timeout`), elapsed time, deadline overrun and, if there is one, the transport code such as `ECONNRESET`.

`networkDecisionV5` отделяет от запрета случай, когда проверка прямой машины не дала подтверждения: `timeout` — не успели, `check_failed` — чтение каталога упало, `host_unavailable` — машина не на связи. Ручной блок, ожидание восстановления плагина, машина вне каталога и все отказы для машин с обязательным VPN остаются твёрдыми. Ответы V1 и V2 не изменились.

`networkDecisionV6` is the V5 decision for Account Pooler, with `elapsedMs`, the time spent in Guard. For a direct machine it is Guard's policy alone. Pooler then reads the machine itself, always after the answer, and sends nothing unless BB lists that machine as connected and active. Only the plugin `account-pool-balanced` gets this shorter answer; for any other caller Guard reads the machine as in V5. Machines that require VPN are checked in full.

`networkDecisionV6` для прямой машины отвечает только по политике Guard, без чтения каталога. Машину сразу после ответа читает сам Pooler и без подтверждения ничего не отправляет. Любому другому вызывающему Guard отвечает с чтением, как в V5. Для машин с обязательным VPN ничего не изменилось.

Параллельные проверки одного хоста при той же версии политики делят незавершённый `readState`, даже если между ними больше 250 мс. Лимит времени и отмена независимы, свежесть свидетельства каждая проверка оценивает сама. Завершённые чтения и решения не кэшируются. `networkDecisionV4` дополнительно сообщает `hostConfirmed` только при свежем подтверждении подключения и возвращает тайминги, включая время выполнения `readState` на самой машине.

For enforced direct dispatch, BB Plugin SDK 0.6.37 (also verified in 0.6.255) supplies a `context.host` for target identity, but exposes no connection generation on that context or its `Host`. Neither a timestamp nor Guard's policy generation proves that two snapshots refer to the same BB connection. Guard therefore never grants direct dispatch from the context alone: it uses a fresh `hosts.get` and checks the exact target ID, `status: connected`, and `lifecycle.phase: active`. Pending lookups share by target and Guard policy generation; any error or missing or mismatched evidence means `wait`, with no list fallback. Observe, manual blocks and restore requirements keep their existing priority.

A transient direct dispatch wait schedules one asynchronous BB queue recheck, jittered by 250–500 ms, after the hook returns. It does not poll and will not arm another fast recheck on a repeated wait. A successful direct decision or policy change resets the allowance; disposal clears pending timers. VPN evidence and manual or restore waits do not trigger this path. The SDK offers only a global `message.dispatch` recheck, so a walk may revisit other queued work without changing its admission rules. Pending work still uses the normal five-second reconciliation cadence after the fast retry.

Status polling skips evidence RPCs for disconnected machines. They appear as unavailable with unknown VPN state. A disconnected machine cannot satisfy its own admission. Other machines keep their own verdicts. Explicit global suspension and manual blocks still apply.

Native AGY admission uses `hosts.get` for the executor. Only concurrent requests for that machine under the same policy generation share a lookup. The result must match the requested ID, have status `connected` and lifecycle phase `active`. Refusals, invalid replies, cancellation and transport errors fail closed without falling back to `hosts.list`. VPN-required machines still need fresh VPN evidence.

Pooler can opt in to `networkDecisionV4Poll` only for a current, active task lease. Guard subtracts delivery time from the supplied absolute deadline and caps its own monotonic budget at 7.5 seconds for both direct and VPN-required checks. The poll RPC logs the check ID, remaining budget at entry and bounded outcome. Denials are logged at `warn` and slow successes (at least one second spent before entry or in the handler) at `info`, at most once per severity every five seconds. Caller cancellations and additional outcomes stay at `debug`. The log does not include host IDs or VPN evidence.

Every denial, every poll that spent at least 250 ms before entry or in the handler, and every change of a machine's decision gets its own line immediately; a change adds `previousReason`. The first poll of a machine after a start also counts as a change. Other polls are only counted and appear in one `VPN Guard poll summary` line per minute of activity, with the window length, number of polls, p95 and maximum handler time, the latest reason and the count per reason. Quiet periods write nothing. Shutdown drops the unfinished summary.

Remaining admission paths start with the list. If the list is still pending after 1,800 ms, admission can make one concurrent lookup for the exact target. The point lookup never extends the original admission deadline. Guard skips that lookup when less than 450 ms remain, the timer is over 250 ms late, the policy changed, or the caller cancelled. The first conclusive result wins. A point response must identify the active, connected target. A missing or denied machine stops admission. A transport error leaves the list pending. Neither lookup replaces the required VPN evidence.

Slow admissions (at least one second) log the handler name, budget, deadline overrun, target role, catalog source and timings without identifiers or evidence. The V4 timing field `hostsListMs` covers the catalog stage, including any point lookup. Native admissions also report the observed delay of a 250 ms timer; it cannot isolate a particular SDK or database operation. Dispatch metrics log at most once per minute of activity, with the elapsed window, total and protected hook counts, and the number of callers that timed out waiting for a shared `hosts.list` read. Point lookup timeouts are not counted as list timeouts. The counters use no sampling timer or per-host labels.

При фоновом опросе отключённой машины Guard показывает недоступность и пропускает запрос к её службе. Для проверок, начинающихся со списка машин, Guard после 1,8 секунды может параллельно запросить только выбранную машину. Точечный запрос не продлевает срок допуска. Обычный V4 в явном режиме direct ждёт до 4 секунд; отдельный RPC для активной аренды задачи может ждать до 7,5 секунды с учётом времени доставки. Для защищённой машины по-прежнему требуется подтверждение VPN с лимитом 2,5 секунды. По задержке таймера в журнале нельзя установить причину задержки.

### Observation grace / Выдержка наблюдения

Guard distinguishes two outcomes for a selected machine:

- **Evidence received:** the machine answered. Connected allows work; any other answer (`disconnected`, `probe_failed`, `probe_stale`, `no_route`, `no_core`, `healing`, `file_stale_or_schema`, `probe_unverified`, `invalid_evidence`, …) is explicit not-connected evidence.
- **Unobservable:** the host RPC failed (`timeout`, `host_unavailable`, `cancelled`, `rpc_error`), the BB machine list is unavailable, the machine is missing from it, or its service is disconnected.

Not-connected evidence and manual blocks stop running protected threads immediately, with one exception: a `probe_failed` answer that directly follows connected evidence is confirmed for 20 seconds (`PROBE_FAILURE_CONFIRM_MS`). A single failed traffic probe on an intact tunnel recovers within 10–16 seconds in practice; during confirmation running work continues and no `vpn_blocked` event is written. If the failure persists past the window, Guard acts with reason `probe_failed`. Any other not-connected answer (`no_route`, `no_core`, …) ends confirmation and acts at once; new turns and Pooler decisions still deny on the first failed probe. Unobservability stops them only after the machine has been continuously unobservable for longer than 90 seconds (`OBSERVATION_GRACE_MS`). Until then the last received evidence applies: if it was connected, running threads continue; if it was not connected, Guard keeps acting on it. After a plugin start without any evidence, the period counts from the first failed read. One successful read resets it. When it expires, the stop reason stays `host_rpc_failed` or `host_catalog_unavailable`, and the `vpn_blocked` event is written at that moment rather than at the first failure. The same grace applies to global native plugin suspension and to placing a Guard automation hold. Restoring native plugins, resuming automations and automatic thread continuation still require a current connected read.

A direct machine never has its running threads stopped because the machine list or its service status is unavailable; its manual block applies as before. Status adds optional `hosts[].lastEvidenceAt` (when the last evidence was received) and `hosts[].unobservedSince` (start of the current unobservable period) for selected machines; both are `null` when not applicable and absent in older Guard versions.

What the grace narrows: for up to 90 seconds of unobservability, already-running protected threads keep running and may keep using the network if the VPN was in fact lost during that time. What it does not change: new turns and Pooler decisions still wait on the first failed read, and explicit not-connected evidence and manual blocks act immediately. Evidence is kept in memory only, so a restart starts a new period from the first failed read.

Guard различает «свидетельство получено» (машина ответила: connected или явное «не connected») и «ненаблюдаемо» (RPC не удался, список машин BB недоступен, машины в нём нет или служба прямой машины не подключена). Явное «не connected» и ручная блокировка останавливают работающие треды сразу; исключение — `probe_failed` сразу после подтверждённого подключения: он подтверждается 20 секунд, и короткий сбой проверки трафика не останавливает работу и не пишет `vpn_blocked`. Новые ходы при этом ждут сразу. Ненаблюдаемость останавливает их только после 90 секунд непрерывной ненаблюдаемости; до этого действует последнее полученное свидетельство, одно успешное чтение сбрасывает отсчёт, а после запуска плагина без свидетельства отсчёт идёт от первого неудачного чтения. Та же выдержка действует для глобальной приостановки родных плагинов и постановки удержания автоматизаций. Треды прямой машины из-за сбоя списка или статуса службы не останавливаются; ручная блокировка для неё действует как раньше. Новые ходы и ответ пулу по-прежнему ждут при первом же неудачном чтении. Цена выдержки: до 90 секунд ненаблюдаемости уже работающие треды продолжают работу, даже если VPN в это время действительно пропал.

## Independent machine blocks

Each selected machine has its own Block / Unblock control. A machine block holds protected dispatch on that execution host and stops its protected running turns; other selected hosts continue according to their existing VPN policies. No machine name is hardcoded. Existing exact Kimi and Z.ai exemptions remain. VPN reconnect and Observe mode do not release manual machine blocks. State survives reload; all-selected and per-machine blocks compose with OR.

The separate global block button is labelled explicitly. Machine blocks never request global native plugin suspension. Automation holds follow only the configured controller host. Pooler checks its own egress host, so a laptop block does not disable server-side work. This does not provide a packet firewall, stop standalone model clients, or close the documented Send-now bypass. Unblock a machine before deselecting it.
## Passive macOS state

The host reader can observe INCY, Happ and the macOS Tailscale app without installing a service. It only executes route, ps, ifconfig, Tailscale status --json and, while the tunnel of Happ runs, scutil --nc list, scutil --nc status, lsof for the tunnel process of Happ and netstat -rn. It never changes VPN, routes, firewall, files or Guard settings, and makes no network probes.

Tailscale requires a running backend, a selected online exit node, an IPv4 default and external route on the same utun, and a Tailscale self address on that interface. A mesh connection alone is insufficient. INCY requires utun244 and a running INCY process or application xray core. Two matching observations are required. Command failures, ambiguous routes and changes during observation fail closed.

Happ requires all of the following. Exactly one connected VPN service has the bundle `su.ffg.happ.plus`; its name does not matter. That service is primary, and its tunnel carries both the IPv4 default route and the external route. Exactly one `Tunnel` process runs from `/Applications/Happ.app`. And no known network of a model provider bypasses the tunnel.

macOS lists the VPN services of a user only inside the graphical session of that user. A BB host daemon that runs as a system service gets an empty list. Only then does Guard ask the kernel instead of the service: the `Tunnel` process of Happ must hold the control socket of exactly one tunnel, that tunnel must be the one with the default route, and macOS must mark it as an active VPN of NetworkExtension. All other requirements stay the same. A list that names any service is always judged by the service, so a disconnected Happ is refused there.

The last check exists because Happ can send chosen networks past its tunnel. Guard reads the complete route table and refuses when a route outside the tunnel overlaps a network of Anthropic, Cloudflare (in front of OpenAI, ChatGPT, xAI and OpenCode) or Google APIs, in IPv4 or IPv6. An IPv6 default route outside the tunnel overlaps all of them, so an IPv6 leak is refused too. Routes that macOS binds to one interface (flag `I`) do not count, because they carry only traffic that chose that interface itself. The networks are listed in [provider-networks.ts](../provider-networks.ts) and change only with a Guard release.

Limits of this check:

- Happ, like INCY, can also route by domain or address inside its own process. Traffic that has entered the tunnel can then still leave directly, and nothing outside Happ shows it. Check the rules in Happ yourself.
- Providers hosted on a general cloud, such as Cursor and Devin, have no fixed networks. Guard cannot tell whether an excluded cloud network is theirs.
- Excluded public DNS resolvers such as 8.8.8.8 are allowed. Name lookups can then go past the tunnel.

Happ counts only on a machine without an INCY proof file, like passive INCY.

This evidence has assurance system_ipv4 and expires after 10 seconds on receipt. It confirms local OS state, not upstream traffic or IPv6. The panel therefore retains Traffic unverified for this evidence. Existing root-owned INCY proof, including stale or failed proof, remains authoritative for INCY. Only a missing proof file permits passive INCY fallback; an active Tailscale exit route is evaluated independently. Protection scope and mode never change during reading.

Background macOS reads force `TAILSCALE_BE_CLI=1` for the Tailscale app binary, as [documented by Tailscale](https://tailscale.com/docs/reference/tailscale-cli?tab=macos). This avoids GUI startup detection when terminal environment variables are absent; only `status --json` is requested.

По-русски: Guard распознаёт Happ на macOS, если подключена его служба VPN, через её туннель идут основной и внешний маршруты, а процесс туннеля запущен именно из Happ. Если BB на этой машине работает системной службой, macOS не показывает ей службы VPN. Тогда Guard проверяет по данным ядра, что туннель с основным маршрутом держит сам процесс Happ и что macOS считает этот туннель действующим VPN. Остальные условия те же. Happ умеет пускать выбранные сети мимо туннеля, поэтому Guard читает всю таблицу маршрутов и отказывает, если в обход попала известная сеть Anthropic, Cloudflare (через неё отвечают OpenAI, ChatGPT, xAI и OpenCode) или Google, а также если мимо туннеля идёт общий выход по IPv6. Правила по доменам внутри Happ снаружи не видны, как и у INCY: проверяйте их в самом Happ. У Cursor и Devin нет постоянных сетей, их исключение Guard не заметит. Исключённые DNS-серверы вроде 8.8.8.8 разрешены: запросы имён могут идти мимо туннеля.
