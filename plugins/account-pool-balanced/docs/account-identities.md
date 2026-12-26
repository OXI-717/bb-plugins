# Account email in a thread

The header supports every pooled provider: Claude, Codex, Cursor, Devin, Kimi, Z.ai, OpenDesign, OpenCode Go and NeuralDeep. It shows the email, or the saved label when no email is available, for the account last observed on a successful request from that thread. It does not predict the next selection or borrow another thread's last-used account.

OAuth email comes from the provider and cannot be changed with the metadata editor. An opaque API key does not establish its registration email. For these accounts, open the card and set **Email аккаунта**. The supplied address is local metadata, not verified identity or an authorization change. Empty input clears it. Conflicting edits are rejected; unsaved input remains available until an explicit reset.

New provider launches receive an opaque thread-scoped hub token bound to the BB host, project and thread. The server records observations from that authenticated context. Caller-supplied thread headers cannot change the binding. Existing native Claude/Codex processes retain their session-based fallback; older ACP processes need a fresh provider launch before thread-specific observations are available. Until then the header reports no data. No running thread is stopped just to populate a label.

Thread token files use a separate prefix so the old strict token loader ignores their metadata during rollback. Existing host/project tokens and external clients keep their format and behavior. Rolling back can require a new provider launch to obtain a token understood by the old version. Rotation and host removal cover thread tokens too. Tokens and request contents are never shown in the header.

Managed Antigravity threads are different: Google's official client sends the requests, so the account comes from the session lease of exactly this thread, project and machine. The header shows the account name from the settings card and the state: active, waiting for a slot or for VPN Guard, stop not confirmed, or ended. The dialog adds the role in this project, the used and available slots and the stored quotas. After the session ends the last account stays visible; Pooler keeps it for the 512 most recent threads. The reply contains no lease, account or executor identifiers, and there is no manual account choice for Antigravity.

Bypassed or disabled pool routes do not claim a pooled account. A missing observation stays unknown. A changed account is recorded at once; the time of the last use of an unchanged one can be up to a minute old. Removing an observed account shows it as removed rather than substituting a different account.


### Ручной выбор аккаунта треда

Откройте «Подписка треда» кнопкой «Пул» в заголовке. В этом же окне есть
«Автоматически (по умолчанию)» и разрешённые аккаунты со статусами.
Выбор применяется к следующему запросу; последний подтверждённый запрос
остаётся наблюдением до успешной отправки новым аккаунтом.
Ошибка переключения показывается в окне и не меняет выбор.
Ручной выбор переживает перезапуск. Снятие выбора возвращает домашний аккаунт.
При исчерпании квоты ручной выбор остаётся строгим. В автоматическом режиме
Claude и Codex по умолчанию могут перейти на другой допущенный аккаунт
с тем же выходом и версией профиля либо между двумя обычными маршрутами.
Явная настройка `pinnedFailover=true` разрешает более широкий автоматический
выбор с собственным маршрутом нового аккаунта. Подробнее см. [правила
маршрутизации](account-egress.md).
