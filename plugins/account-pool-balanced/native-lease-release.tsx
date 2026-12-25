import {useCallback, useEffect, useRef, useState} from 'react';
import {Button} from './ui/components/ui/button';
import {Dialog, DialogClose, DialogContent, DialogFooter, DialogHeader, DialogTitle} from './ui/components/ui/dialog';
import {Icon} from './ui/components/ui/icon';
import type {PoolStatus} from './src/contracts.js';
import type {NativeKeptReason} from './src/native-probe-wire.js';
import {NATIVE_RELEASE_ACKNOWLEDGEMENT, type NativeLeaseDetail, type NativeLiveSignal, type NativeReleaseRefusal,
  type NativeReleaseUncertainInput, type NativeReleaseUncertainResult} from './src/native-management-wire.js';

// Почему место остаётся занятым. Любая причина сохраняет слот до подтверждения.
export const NATIVE_KEPT_REASON: Record<NativeKeptReason, string> = {
  'lease-active': 'место занято работающим сеансом',
  'lease-not-expired': 'срок сеанса ещё не истёк',
  'no-binding': 'у сеанса нет проверяемой привязки к процессу',
  'unlock-unconfirmed': 'не подтверждено завершение разблокировки',
  'stop-unconfirmed': 'машина не подтвердила остановку',
  'host-unavailable': 'машина аккаунта не ответила',
  'lease-changed': 'сеанс изменился во время проверки',
  'unsupported-host': 'машина аккаунта не умеет проверять этот запуск',
  'receipt-missing': 'на машине нет квитанции запуска для этого сеанса',
  'receipt-unavailable': 'каталог квитанций запуска недоступен для чтения',
  'receipt-untrusted': 'у квитанции запуска неверный владелец, права или формат',
  'receipt-mismatch': 'квитанция запуска относится к другому сеансу или процессу',
  'namespace-mismatch': 'запуск был в другом пространстве процессов',
  'controller-alive': 'процесс запуска ещё работает',
  'unit-active': 'задача ещё работает',
  'unit-substituted': 'задача была запущена заново или перенесена',
  'cgroup-populated': 'у задачи остались процессы',
  'host-check-failed': 'проверку на машине не удалось завершить',
};

// Признаки работающего процесса. При любом из них освобождение без подтверждения закрыто.
const LIVE_SIGNAL: Record<NativeLiveSignal, string> = {
  'lease-active': 'сеанс работает',
  'lease-not-expired': 'срок сеанса ещё не истёк: он недавно выходил на связь',
  'stop-unconfirmed': 'машина не исключила, что локальный процесс ещё работает',
  'restart-grace': 'пул недавно перезапущен и ещё ждёт, не выйдет ли сеанс на связь',
  'owner-contact': 'сеанс только что обращался к пулу',
  'probe-running': 'ещё выполняется проверка аккаунта',
  'unlock-running': 'для этого сеанса ещё выполняется разблокировка',
  'controller-alive': 'машина сообщила, что процесс запуска ещё работает',
  'unit-active': 'машина сообщила, что задача ещё работает',
  'unit-substituted': 'машина сообщила, что задача запущена заново или перенесена',
  'cgroup-populated': 'машина сообщила, что у задачи остались процессы',
};

const REFUSAL: Record<NativeReleaseRefusal, string> = {
  'lease-gone': 'Это место уже свободно: его освободили раньше. Ничего не изменено.',
  'lease-mismatch': 'Запрос не совпал с данными сервера. Ничего не изменено. Закройте окно и откройте его заново.',
  'lease-changed': 'Сеанс изменился после открытия окна. Ничего не изменено. Проверьте обновлённые данные ниже.',
  'not-uncertain': 'Сеанс работает. Освободить его место без подтверждения нельзя.',
  'process-alive': 'Есть признак работающего процесса. Место остаётся занятым.',
  'check-running': 'Проверка процесса ещё не завершилась. Место остаётся занятым. Повторите через несколько секунд.',
};

const KIND = {task: 'задача', catalog: 'каталог', diagnostic: 'диагностика'} as const;
export function leaseAge(ageMs: number) {
  return ageMs >= 60_000 ? `${Math.floor(ageMs / 60_000)} мин` : `${Math.floor(ageMs / 1000)} с`;
}

type Host = {hostId: string; hostName: string | null};
export function NativeLeaseRelease({leaseId, hosts, load, release, released, close}: {
  leaseId: string;
  hosts: Host[];
  load: (leaseId: string) => Promise<NativeLeaseDetail | null>;
  release: (input: NativeReleaseUncertainInput) => Promise<NativeReleaseUncertainResult>;
  /** Called once, after the server reported the lease as released. */
  released: (notice: string) => void;
  close: () => void;
}) {
  const [detail, setDetail] = useState<NativeLeaseDetail | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  // The page re-renders on every status refresh; a new callback must not restart the dialog.
  const loader = useRef(load);
  loader.current = load;
  const refresh = useCallback(async () => {
    setFailed(false);
    try {
      const next = await loader.current(leaseId);
      if (live.current) setDetail(next);
    } catch {
      if (live.current) { setDetail(undefined); setFailed(true); }
    }
  }, [leaseId]);
  useEffect(() => { void refresh(); }, [refresh]);
  const hostName = (hostId: string) => {
    const name = hosts.find(host => host.hostId === hostId)?.hostName;
    return name ? `${name} (${hostId})` : hostId;
  };
  const blocked = detail ? detail.live ?? (detail.phase === 'uncertain' ? undefined : 'lease-active' as const) : undefined;
  const confirm = async () => {
    if (!detail || blocked || pending) return;
    setPending(true);
    setMessage(null);
    try {
      const result = await release({leaseId: detail.leaseId, accountId: detail.accountId, executorId: detail.executorId,
        expectedRevision: detail.revision, acknowledgement: NATIVE_RELEASE_ACKNOWLEDGEMENT});
      if (!live.current) return;
      if (result.state === 'released') {
        released(result.mode === 'verified'
          ? 'Машина подтвердила остановку. Место освобождено обычным порядком, без аварийного подтверждения.'
          : 'Место освобождено по вашему подтверждению, без доказательства остановки. Действие записано в журнал пула.');
        return;
      }
      setMessage(`${REFUSAL[result.code]}${result.live ? ` Признак: ${LIVE_SIGNAL[result.live]}.` : ''}`);
      await refresh();
    } catch {
      if (!live.current) return;
      setMessage('Сервер не выполнил действие или его результат неизвестен. Закройте окно, обновите статус и проверьте место.');
      await refresh();
    } finally {
      if (live.current) setPending(false);
    }
  };
  return (
    <Dialog open onOpenChange={open => { if (!open && !pending) close(); }}>
      <DialogContent hideCloseButton className="max-h-[85vh] grid-rows-[auto_minmax(0,1fr)_auto]">
        <DialogHeader className="flex-row items-start justify-between gap-4 space-y-0">
          <DialogTitle>Освободить место без подтверждения остановки</DialogTitle>
          <DialogClose aria-label="Закрыть" className="-mr-1 shrink-0 cursor-pointer rounded-sm opacity-70 transition-opacity hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2">
            <Icon name="X" className="size-4" />
            <span className="sr-only">Закрыть</span>
          </DialogClose>
        </DialogHeader>
        <div className="min-h-0 space-y-4 overflow-y-auto text-sm">
          {message && <p role="alert" className="text-destructive-text">{message}</p>}
          {failed ? <p role="alert" className="text-destructive-text">Не удалось получить данные сеанса. Ничего не изменено. Закройте окно и повторите позже.</p>
            : detail === undefined ? <p role="status" className="text-muted-foreground">Загружаю данные сеанса…</p>
            : detail === null ? <p role="status">Это место уже свободно: его освободили. Действие не требуется.</p>
            : <>
              {blocked ? (
                <p role="alert" className="rounded-md border border-border px-3 py-2">
                  Освободить это место сейчас нельзя: {LIVE_SIGNAL[blocked]}. Остановите сеанс на его машине или дождитесь, пока он завершится сам.
                </p>
              ) : (
                <div className="space-y-2 rounded-md border border-destructive/40 bg-surface-destructive px-3 py-2 text-destructive-text">
                  <p className="font-medium">У пула нет доказательства, что процесс остановлен.</p>
                  <p>Если процесс ещё работает, второй сеанс на этом аккаунте может превысить лимит подписки. Google может ограничить доступ.</p>
                  <p>Пул перепроверит остановку и освободит только это место. Сам процесс продолжит работу, если он ещё запущен.</p>
                </div>
              )}
              <dl className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-[minmax(0,auto)_minmax(0,1fr)]">
                <dt className="text-muted-foreground">Аккаунт</dt>
                <dd className="[overflow-wrap:anywhere]">{detail.accountLabel ? `${detail.accountLabel} (${detail.accountId})` : detail.accountId}</dd>
                <dt className="text-muted-foreground">Сеанс</dt>
                <dd><code className="[overflow-wrap:anywhere]">{detail.leaseId}</code> · {KIND[detail.kind]}</dd>
                <dt className="text-muted-foreground">Запись машины</dt>
                <dd className="[overflow-wrap:anywhere]">{detail.executorId}</dd>
                <dt className="text-muted-foreground">Машина</dt>
                <dd className="[overflow-wrap:anywhere]">{hostName(detail.executorHostId)}</dd>
                <dt className="text-muted-foreground">Кто запросил</dt>
                <dd className="[overflow-wrap:anywhere]">
                  {hostName(detail.caller.hostId)}
                  {detail.caller.projectId ? ` · проект ${detail.caller.projectId}` : ''}
                  {detail.caller.threadId ? ` · тред ${detail.caller.threadId}` : ''}
                  {detail.caller.purpose ? ' · автопилот' : ''}
                </dd>
                <dt className="text-muted-foreground">Возраст</dt>
                <dd>{leaseAge(detail.ageMs)}</dd>
                <dt className="text-muted-foreground">Почему удерживается</dt>
                <dd>{NATIVE_KEPT_REASON[detail.reason]}</dd>
              </dl>
            </>}
        </div>
        <DialogFooter className="pool-settings-footer flex-wrap items-center gap-2 sm:space-x-0">
          <span className="hidden flex-1 sm:block" />
          <Button variant="outline" autoFocus disabled={pending} onClick={close}>{detail && !blocked ? 'Отмена' : 'Закрыть'}</Button>
          {detail && !blocked ? (
            <Button variant="destructive" disabled={pending} onClick={() => void confirm()}>
              {pending ? 'Проверяю и освобождаю…' : 'Освободить это место'}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function NativeStuckPlaces({leases, checking, check, release}: {
  leases: NonNullable<PoolStatus['uncertainNativeLeases']>;
  checking: string | null;
  check: (leaseId: string) => void;
  release: (leaseId: string) => void;
}) {
  if (leases.length === 0) return null;
  return (
    <section aria-label="Зависшие места" className="rounded-md border border-border px-3 py-2 text-sm">
      <p className="font-medium">Остановка сеанса не подтверждена, место занято</p>
      <ul className="mt-2 space-y-2">
        {leases.map(lease => (
          <li key={lease.leaseId} className="[overflow-wrap:anywhere]">
            <span>{lease.executorId} · {KIND[lease.kind]} · {leaseAge(lease.ageMs)}</span>
            {lease.reason && <p className="text-muted-foreground">Причина: {NATIVE_KEPT_REASON[lease.reason]}</p>}
            <div className="mt-1 flex flex-wrap gap-2">
              <Button size="sm" variant="outline" disabled={checking !== null} onClick={() => check(lease.leaseId)}>
                {checking === lease.leaseId ? 'Проверяю…' : 'Проверить процесс и освободить'}
              </Button>
              <Button size="sm" variant="ghost" disabled={checking !== null} aria-haspopup="dialog"
                aria-label={`Освободить без подтверждения остановки: ${lease.executorId}`} onClick={() => release(lease.leaseId)}>
                Освободить без подтверждения…
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
