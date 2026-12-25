import {useEffect, useState, type ReactNode} from 'react';
import type {AccountSpecific} from './account-specifics';
import {Button} from './ui/components/ui/button';
import {NATIVE_MAX_CONCURRENT_SESSIONS} from './src/contracts.js';
import type {NativeProbeInput, NativeProbeResult} from './src/native-probe-wire.js';
import type {NativeAccount, NativePatch} from './native-account-view';
import {NativeCallersForm, type NativeCallersAccess} from './native-callers-form';
import {NativeLaunchAddress} from './native-launch-address';
import type {NativeEgressView} from './src/native-egress-wire.js';
import {NativePriorityReserveForm, type NativePriorityReserveAccess} from './native-priority-reserve-form';

type Projects = Array<{id: string; name: string}>;
const PROBE_TEXT: Record<NativeProbeResult['status'], string> = {
  'not-started': 'Проверка не запускалась. Проверьте доступность машины и настройки проекта.',
  'runtime-unavailable': 'Установленная на машине версия не поддерживает такую проверку.',
  'catalog-received': 'Каталог получен. Ответ модели ещё не проверен.',
  'model-responded': 'Модель ответила. Аккаунт и машина сверены, проверка остановлена.',
  'verification-required': 'Google требует подтверждения. Пройдите проверку в браузере вместе с владельцем. Повторного запроса не было.',
  'model-unavailable': 'Модель отсутствует в свежем каталоге этого аккаунта. Запрос модели не выполнялся.',
  'provider-error': 'Официальный клиент не подтвердил ответ модели. Причина не установлена.',
  'stop-unconfirmed': 'Остановка проверки не подтверждена. Повторный запуск заблокирован занятым местом.',
};
const utc = (at: number) => `${new Date(at).toISOString().replace('T', ' ').slice(0, 19)} UTC`;

/** What an account card gets besides the common data. */
export interface AccountCardParts {
  /** «Доступ и маршрут»: how much the account does at once, when it has a number of its own. */
  capacity?: ReactNode;
  /** The block of the provider: what no other provider has. */
  specifics?: AccountSpecific[];
  accountId?: string;
}

type Update = (patch: Omit<NativePatch, 'accountId'>) => void;
type Hosts = Array<{hostId: string; hostName: string | null}>;
const isBusy = (account: NativeAccount) => account.active + account.queued + account.uncertain > 0;
/** The machine of an account by name; its identifier only when BB knows no name. */
const machineName = (hostId: string | null | undefined, hosts: Hosts) =>
  hosts.find(host => host.hostId === hostId)?.hostName ?? hostId ?? 'машина не указана';
export const accountMachines = (account: NativeAccount, hosts: Hosts) =>
  [...new Set(account.executors.map(({hostId}) => machineName(hostId, hosts)))].join(', ');

export function nativeCardParts({account, pending, hosts, update, stuck, loadProjects, probe, callers, launchAddress, exitSaves, reserve}: {
  account: NativeAccount;
  pending: boolean;
  hosts: Hosts;
  update: Update;
  /** Places whose session has no confirmed stop, with the controls to free them. */
  stuck: ReactNode;
  loadProjects: () => Promise<Projects>;
  probe: (input: NativeProbeInput) => Promise<NativeProbeResult>;
  callers: NativeCallersAccess;
  launchAddress: (accountId: string) => Promise<NativeEgressView | null>;
  /** How many times an exit was saved while the page is open. */
  exitSaves: number;
  reserve: NativePriorityReserveAccess;
}): AccountCardParts {
  const several = account.executors.length > 1;
  return {
    accountId: account.accountId,
    capacity: <NativeCapacitySelect account={account} pending={pending} update={update} />,
    specifics: [
      ...(stuck ? [{title: 'Зависшие места', content: stuck}] : []),
      {title: 'Приоритетные треды', content: <NativePriorityReserveForm accountId={account.accountId} capacity={account.maxConcurrentSessions ?? 1} reserved={account.reservedSlots ?? 0} access={reserve} />},
      {title: 'Кто может запускать', content: account.executors.map(executor => <div key={executor.id} className="space-y-2">
        {several && <p className="text-sm [overflow-wrap:anywhere]">{machineName(executor.hostId, hosts)}</p>}
        <NativeCallersForm accountId={account.accountId} executorId={executor.id} access={callers} />
      </div>)},
      {title: several ? 'Машины входа' : 'Машина входа', content: <>
        <p className="pool-settings-help">Вход в Google хранится отдельно на каждой машине.{several ? ' Выключенная машина не получает новые сеансы.' : ''}</p>
        {account.mixedProjects && <p role="status" className="pool-settings-help">На машинах этого аккаунта разные проекты. Сохранение проектов применит одну настройку ко всем.</p>}
        {account.executors.map(executor => <div key={executor.id}>
          <p className="text-sm [overflow-wrap:anywhere]">{machineName(executor.hostId, hosts)} {several && <span className="text-muted-foreground">· {executor.id}</span>}</p>
          {several && <>
            <label className="pool-settings-toggle"><input type="checkbox" disabled={pending} aria-label={`Включить ${executor.id}`} checked={executor.enabled}
              onChange={event => update({executor: {id: executor.id, enabled: event.target.checked}})} />Включена</label>
            <label className="pool-settings-toggle"><input type="checkbox" disabled={pending} aria-label={`Разрешить автопилоту ${executor.id}`} checked={executor.autopilotAllowed}
              onChange={event => update({executor: {id: executor.id, autopilotAllowed: event.target.checked}})} />Разрешить автопилоту</label>
          </>}
        </div>)}
        <NativeLaunchAddress accountId={account.accountId} saves={exitSaves} load={launchAddress} />
      </>},
      {title: 'Проверка доступа', content: <NativeProbeForm account={account} loadProjects={loadProjects} probe={probe} />},
      {title: 'Имя аккаунта', content: <AccountNameForm name={account.label ?? ''} pending={pending} save={label => update({label})} />},
    ],
  };
}

/** Sessions of the official client: every account has its own number. */
function NativeCapacitySelect({account, pending, update}: {account: NativeAccount; pending: boolean; update: Update}) {
  const capacity = account.maxConcurrentSessions ?? 1, busy = isBusy(account);
  return <><select className="pool-settings-control" aria-label="Одновременная работа" value={capacity}
    disabled={pending || (busy && capacity === NATIVE_MAX_CONCURRENT_SESSIONS)}
    onChange={event => update({maxConcurrentSessions: Number(event.target.value)})}>
    {Array.from({length: NATIVE_MAX_CONCURRENT_SESSIONS}, (_, index) => index + 1).map(value =>
      <option key={value} value={value} disabled={busy && value < capacity}>{value}</option>)}
  </select><span className="pool-settings-help">Сеансов на всех машинах, включая автопилот. Повышение действует сразу, и для очереди тоже. Снизить предел можно, когда аккаунт освободится.</span></>;
}

function NativeProbeForm({account, loadProjects, probe}: {
  account: NativeAccount; loadProjects: () => Promise<Projects>; probe: (input: NativeProbeInput) => Promise<NativeProbeResult>;
}) {
  const [projects, setProjects] = useState<Projects>([]);
  const [projectId, setProjectId] = useState('');
  const [model, setModel] = useState('');
  const [running, setRunning] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    let live = true;
    void loadProjects().then(value => { if (live) setProjects(value); }).catch(() => {});
    return () => { live = false; };
  }, []);
  const run = async (executorId: string, hostId: string) => {
    setRunning(true); setMessage('');
    try {
      const result = await probe({accountId: account.accountId, executorId, hostId, projectId, ...(model.trim() ? {model: model.trim()} : {})});
      setMessage(`${utc(result.observedAt)} · ${result.model ?? 'Каталог'} · ${PROBE_TEXT[result.status]}${result.catalog.length ? ` Моделей в каталоге: ${result.catalog.length}.` : ''}`);
    } catch {
      setMessage('Проверка не запускалась или результат не подтверждён. Проверьте разрешения проекта и занятость аккаунта.');
    } finally { setRunning(false); }
  };
  return <>
    <p className="pool-settings-help">Один запрос выбранной модели без инструментов. Без модели проверяется только каталог. Включать аккаунт для этого не нужно. Если Google просит Verification Required, пройдите проверку в браузере.</p>
    <div className="pool-settings-fields">
      <label className="pool-settings-field">Проект для проверки
        <select className="pool-settings-control" value={projectId} onChange={event => setProjectId(event.target.value)}>
          <option value="">Выберите проект</option>
          {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
      </label>
      <label className="pool-settings-field">Модель для проверки
        <input className="pool-settings-control" maxLength={160} placeholder="Только каталог" value={model} onChange={event => setModel(event.target.value)} />
      </label>
    </div>
    <div className="flex flex-wrap gap-2">{account.executors.map(executor => <Button key={executor.id} size="sm" variant="outline"
      disabled={running || !projectId || !executor.hostId} onClick={() => void run(executor.id, executor.hostId!)}>
      {account.executors.length > 1 ? `Проверить ${executor.id}` : 'Проверить аккаунт'}
    </Button>)}</div>
    {message && <p role="status" className="pool-settings-help">{message}</p>}
  </>;
}

/** The name in the list and in the chat header while the account has no email. */
function AccountNameForm({ name, pending, save }: { name: string; pending: boolean; save: (name: string) => void }) {
  const [draft, setDraft] = useState(name);
  useEffect(() => setDraft(name), [name]);
  const next = draft.trim();
  return <>
    <input className="pool-settings-control" aria-label="Имя аккаунта" maxLength={120} value={draft} disabled={pending} onChange={event => setDraft(event.target.value)} />
    <div><Button size="sm" variant="outline" disabled={pending || !next || next === name} onClick={() => save(next)}>Сохранить имя</Button></div>
  </>;
}
