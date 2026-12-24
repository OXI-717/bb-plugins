# Unified protection / Единая защита

VPN Guard coordinates protection on explicitly selected hosts. Account Pooler independently enforces its own provider traffic. An optional host-side automation controller owns scheduler holds and recovery; the default plugin install does not enable it.

## Public setup / Публичная установка

VPN Guard and Account Pooler can be installed and used together without an automation controller. Configure the local VPN state source and selected hosts, then enable Pooler's Guard linkage as described in [plugin-only protection](vpn-plugin-protection-limits.md). This provides the documented protected-thread admission and Pooler request policy. The optional automation controller is not bundled with these public plugins and is not an installation dependency.

VPN Guard и Account Pooler можно установить и использовать вместе без контроллера автоматизаций. Настройте источник VPN-статуса, выберите машины и включите связь Pooler с Guard. Контроллер не входит в комплект публичных плагинов и не является обязательной зависимостью. Без него доступны описанные управление защищёнными тредами и политика запросов пула; общее приостановление и восстановление расписаний не подключено.

The panel's automation status **Not linked** is normal when no controller is configured; it does not indicate a failure of Guard or Pooler protection. **Не подключено** в строке автоматизаций — нормальное состояние без дополнительного контроллера, а не ошибка VPN-защиты.

## VPN evidence / Подтверждение VPN

Both plugins consume `oxi-vpnks/vpn-state/2`: trusted root-owned non-writable regular file, no symlink, bounded read, file freshness 90 seconds, probe freshness 390 seconds, no future timestamps. Connected requires known `ok` reason, IPv4 coverage, utun244, a positive core PID, successful probe and matching epochs. A malformed or inconsistent sample is unknown and denied. Fixed limits are not replaced by values supplied in JSON.

Only `oxi-vpnks/vpn-state/2` is accepted. Verified fresh IPv4 evidence is mandatory, with no switch to weaken it. Older evidence is denied. Guard requires the linked Pooler to advertise immutable `vpnPolicyVersion: 2` and protect the requested provider; older Poolers are denied until upgraded. Protected Pooler traffic always uses IPv4; IPv6 target literals and IPv6 proxy endpoints are refused. Kimi and Z.ai retain their independent transport.

Подтверждение текущего формата обязательно и относится только к IPv4. Устаревшие данные отклоняются; переключателя ослабления проверки нет. Native/ACP-трафик IPv6 не становится защищённым от проверки IPv4.

The canonical TypeScript predicate is `shared/vpn-evidence.ts`. Identical generated copies are shipped inside both self-contained plugin packages; `scripts/check-vpn-contract.mjs` checks equality in CI. Changes must update the canonical source and both shipped copies.

## Automation controller / Контроллер автоматизаций

This is an advanced opt-in integration for an operator's own automation setup, not a required public component. Leave `coordinateAutomations` off unless you already have a compatible controller. Это дополнительная интеграция с собственными автоматизациями: оставьте её выключенной, если совместимого контроллера у вас нет.

To opt in, configure an absolute path to an independently installed `oxi-auto` executable on the selected BB server host. The executable must implement protocol `oxi-auto/protection-status/1` and the bounded commands `protection status|hold|release|pause|resume --server <instance-id> --json`. Guard holds use `--owner vpn-guard:<instance-id>`; the controller must verify it is connected to that BB instance before scheduler changes. For recovery, Guard obtains a fresh `restoreRevision` using `status`, then passes `--reviewed --expected-revision <revision>` to `resume`. Automatic resume also passes `--schedules-only`: compatible controllers must refuse this mode while any hold or legacy lock is active and must not unlock or restart services. Older controllers reject the unknown flag before scheduler changes; update the controller before Guard. No operator review checkbox is required; the controller still rejects a changed snapshot or a newly acquired hold. A current non-null revision is required even for an empty schedule inventory when explicitly clearing a manual/emergency hold. An unavailable revision means the controller is incomplete or incompatible; update or repair it rather than bypassing this check.

When the primary BB server is explicitly marked direct and selected, a server-wide scheduler hold follows that host’s policy. A separately pinned controller still runs the commands, while its VPN state continues to govern work on that machine through the per-host checks. Explicit manual blocks on the direct server or controller host, and global manual blocks, still pause the scheduler. In other deployments, the hold follows the controller host’s policy.

Guard manual block, or VPN denial in Enforce, acquires its durable hold. Unblock releases only that owner. Manual Raycast and emergency holds remain. With a selected server host and fresh connected VPN proof, Guard automatically resumes pending controller-owned schedules once all holds and the legacy lock are clear. Removal never automatically resumes schedules. Guard journals its controller binding before requesting a hold and retries interrupted operations. Changing a binding while a hold exists is refused. Controller errors remain visible and must not be interpreted as complete protection.

Exit 1 with a valid status and explicit `errors` is a partial-action report. Exit 1 with exactly `{"schema":"oxi-auto/protection-error/1","error":"<reason>"}` is a refusal: Guard keeps the action failed and passes on only a fixed reason code. Signals, timeouts and other exit codes are failures even after valid output.

Guard stops `status`, `release` and `resume` with `SIGTERM` when protection needs a hold or the operator asks for a pause, and any command that exceeds its limit: 90 seconds for `status`, 75 for `hold` and `pause`, 30 for `release`, 150 for `resume`. A compatible controller must therefore record a hold before it touches schedules and keep its recovery inventory valid at every moment, so that the next command can continue. Guard confirms its owner is present after hold and absent after release. An unsuccessful release retains the durable binding for retry. Unrelated recovery errors remain visible after confirmed release and do not prevent explicit recovery.

Ручная пауза, аварийная остановка и причина VPN Guard независимы. После возвращения подтверждённого VPN и снятия всех блоков расписания контроллера возобновляются автоматически, включая изменённые и неоднозначные паузы. Отдельные ручные и аварийные блоки сохраняются до явного «Возобновить». Расписания, отключённые до остановки контроллером, не включаются. Список сохранённых расписаний доступен в панели. Raycast и панель используют один контроллер.

The adapter manages the controller on the BB server and its BB schedules. Standalone schedulers on other machines are not automatically covered. Their own controller deployment and policy are separate; do not infer fleet-wide blocking from a local status.

## Bounds / Ограничения

Pause disables future scheduled ticks and cooperatively holds controller-aware background loops. Spawned agent automation threads can be stopped; shared target threads require ownership review. Already-running scripts have no supported cancellation API and may continue. New schedules, manual Run, Send-now, arbitrary processes and native maintenance are not a mandatory network barrier. Enumeration and cancellation are periodic, with bounded partial reports. No system firewall/hosts rules or BB rebuild are added.

Controller status and restoration operate on at most the documented bounded inventory; incomplete inspection is reported. Snapshot intent survives process failure. Restoration never replays expired one-shots. Changed or ambiguous controller-owned pauses use a fresh recovery snapshot automatically; concurrently changed snapshots are rejected and retried on the next reconciliation. A manually disabled schedule already present in the recovery inventory may therefore resume; use the separate manual hold to keep automation paused.

See [existing plugin-only limits](vpn-plugin-protection-limits.md). Test the actual writer-to-consumer chain in an isolated instance before deployment; include the controller only if you opt into automation coordination. Do not deploy these versions without a verified current writer, or automation coordination against an unavailable controller.

## Deployment / Развёртывание

1. Prepare the accepted current VPN writer on each protected host and the Pooler server. Confirm a fresh `/2` sample with coherent IPv4 proof before upgrading consumers.
2. Back up settings and coordinate an idle maintenance window. Use Pooler 0.4.21 and Guard 0.1.9 with the mandatory `/2` policy; incompatible policy versions refuse protected traffic. The combined updater requires Observe before reload; return to the desired Guard mode afterward. Pooler VPN verification itself is always required.
3. Confirm immutable Pooler `vpnPolicyVersion: 2`, selected host scope and Guard linkage. There is no separate verification setter.
4. Enable the desired Guard Enforce policy and check explicit denials and recovery without bypassing unknown evidence.
5. Optional: update the controller to support `--schedules-only` before upgrading Guard, then opt in to coordination. Verify writer readiness on the actual controller host. Test automatic recovery after VPN returns, changed or ambiguous pauses, and preservation of independent manual/emergency holds. Explicit Resume clears those independent holds without an extra review checkbox. Skip this step when no controller is installed.

Building and verifying packages does not install them or change production VPN, Pooler or automation state. Installation of Guard 0.1.9 with coordination already enabled activates automatic recovery of existing pending schedules as soon as VPN evidence and the remaining locks permit it.

Guard 0.1.9 separates serialized controller work from VPN/native/thread reconciliation. Configuration responses can precede automation completion; check the panel progress and error state. Its bounded RU/EN event history records observed transitions and confirmed actions, not a network-isolation guarantee. Cancelling a controller command cannot revoke a request it has already sent to BB; the next reconciliation corrects its effect.
