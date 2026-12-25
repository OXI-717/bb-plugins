import {useEffect, useState, type ReactNode} from 'react';
import {Button} from './ui/components/ui/button';
import {NATIVE_MAX_CONCURRENT_SESSIONS} from './src/contracts.js';
import type {NativeProbeInput, NativeProbeResult} from './src/native-probe-wire.js';
import type {NativeAccount, NativePatch} from './native-account-view';
import {NativeCallersForm, type NativeCallersAccess} from './native-callers-form';
import {NativeExitForm, type NativeExitAccess} from './native-exit-form';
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

/** Controls that stand in the common blocks of an account card. Only the exit is needed for every account. */
export interface AccountCardParts {
  /** «Доступ и маршрут»: the way to the provider. */
  exit: ReactNode;
  /** «Доступ и маршрут»: the machines with the sign-in and who may start sessions on them. */
  machines?: ReactNode;
  /** «Доступ и маршрут», after the projects: threads that go first. */
  priorityThreads?: ReactNode;
  /** «Аккаунт и действия»: the current name, when it can be changed. */
  rename?: string;
  /** «Диагностика»: checks and places without a confirmed stop. */
  diagnostics?: ReactNode;
  accountId?: string;
}

type Update = (patch: Omit<NativePatch, 'accountId'>) => void;
type Hosts = Array<{hostId: string; hostName: string | null}>;
const isBusy = (account: NativeAccount) => account.active + account.queued + account.uncertain > 0;
/** The machine of an account by name; its identifier only when BB knows no name. */
export const accountMachines = (account: NativeAccount, hosts: Hosts) => [...new Set(account.executors.map(({hostId}) =>
  hosts.find(host => host.hostId === hostId)?.hostName ?? hostId ?? 'машина не указана'))].join(', ');

export function nativeCardParts({account, pending, hosts, update, stuck, loadProjects, probe, callers, exit, reserve}: {
  account: NativeAccount;
  pending: boolean;
  hosts: Hosts;
  update: Update;
  /** Places whose session has no confirmed stop, with the controls to free them. */
  stuck: ReactNode;
  loadProjects: () => Promise<Projects>;
  probe: (input: NativeProbeInput) => Promise<NativeProbeResult>;
  callers: NativeCallersAccess;
  exit: NativeExitAccess;
  reserve: NativePriorityReserveAccess;
}): AccountCardParts {
  const several = account.executors.length > 1;
  return {
    accountId: account.accountId,
    rename: account.label ?? '',
    exit: <NativeExitForm key={account.accountId} accountId={account.accountId} busy={isBusy(account)} access={exit} />,
    machines: <section className="pool-settings-section" aria-label="Машины аккаунта">
      <h3 className="pool-settings-heading">{several ? 'Машины' : 'Машина'}</h3>
      <p className="pool-settings-help">Вход в Google хранится отдельно на каждой машине.{several ? ' Выключенная машина не получает новые сеансы.' : ''}</p>
      {account.mixedProjects && <p role="status" className="pool-settings-help">На машинах этого аккаунта разные проекты. Сохранение проектов применит одну настройку ко всем.</p>}
      {account.executors.map(executor => {
        const host = hosts.find(({hostId}) => hostId === executor.hostId)?.hostName ?? executor.hostId ?? 'машина не указана';
        return <div key={executor.id} className="space-y-2">
          <p className="text-sm [overflow-wrap:anywhere]">{host} <span className="text-muted-foreground">· {executor.id}</span></p>
          {several && <>
            <label className="pool-settings-toggle"><input type="checkbox" disabled={pending} aria-label={`Включить ${executor.id}`} checked={executor.enabled}
              onChange={event => update({executor: {id: executor.id, enabled: event.target.checked}})} />Включена</label>
            <label className="pool-settings-toggle"><input type="checkbox" disabled={pending} aria-label={`Разрешить автопилоту ${executor.id}`} checked={executor.autopilotAllowed}
              onChange={event => update({executor: {id: executor.id, autopilotAllowed: event.target.checked}})} />Разрешить автопилоту</label>
          </>}
          <NativeCallersForm accountId={account.accountId} executorId={executor.id} access={callers} />
        </div>;
      })}
    </section>,
    priorityThreads: <NativePriorityReserveForm accountId={account.accountId} capacity={account.maxConcurrentSessions ?? 1} reserved={account.reservedSlots ?? 0} access={reserve} />,
    diagnostics: <>{stuck}<NativeProbeForm account={account} loadProjects={loadProjects} probe={probe} /></>,
  };
}

/** The common limit of requests is one number for the pool; a Google account has its own number of sessions. */
export function NativeCapacitySelect({account, name, pending, update}: {account: NativeAccount; name: string; pending: boolean; update: Update}) {
  const capacity = account.maxConcurrentSessions ?? 1, busy = isBusy(account);
  return <select className="pool-settings-control w-full" aria-label={`Одновременных сеансов ${name}`} value={capacity}
    disabled={pending || (busy && capacity === NATIVE_MAX_CONCURRENT_SESSIONS)}
    onChange={event => update({maxConcurrentSessions: Number(event.target.value)})}>
    {Array.from({length: NATIVE_MAX_CONCURRENT_SESSIONS}, (_, index) => index + 1).map(value =>
      <option key={value} value={value} disabled={busy && value < capacity}>{value}</option>)}
  </select>;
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
  return <section className="pool-settings-section" aria-label="Проверка доступа">
    <h3 className="pool-settings-heading">Проверка доступа</h3>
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
  </section>;
}
