import {useCallback, useEffect, useRef, useState} from 'react';
import {Button} from './ui/components/ui/button';
import {Dialog, DialogClose, DialogContent, DialogFooter, DialogHeader, DialogTitle} from './ui/components/ui/dialog';
import {Icon} from './ui/components/ui/icon';
import type {PoolStatus} from './src/contracts.js';
import {NATIVE_RELEASE_ACKNOWLEDGEMENT, type NativeLeaseDetail, type NativeLiveSignal, type NativeReleaseRefusal,
  type NativeReleaseUncertainInput, type NativeReleaseUncertainResult} from './src/native-management-wire.js';
import {copy, type Copy} from './copy';
import {readUiLanguage} from './ui-language';
import {useCopy} from './use-copy';

export function leaseAge(ageMs: number, t?: Copy) {
  const nl = (t ?? copy[readUiLanguage()]).nativeLease;
  // A machine can be off for days.
  if (ageMs >= 2 * 86_400_000) return nl.ageDays(Math.floor(ageMs / 86_400_000));
  if (ageMs >= 2 * 3_600_000) return nl.ageHours(Math.floor(ageMs / 3_600_000));
  return ageMs >= 60_000 ? nl.ageMinutes(Math.floor(ageMs / 60_000)) : nl.ageSeconds(Math.floor(ageMs / 1000));
}

type Host = {hostId: string; hostName: string | null};
type ReleaseMessage = {kind: 'refusal'; code: NativeReleaseRefusal; live?: NativeLiveSignal} | {kind: 'failed'};

export function NativeLeaseRelease({leaseId, hosts, load, release, released, close}: {
  leaseId: string;
  hosts: Host[];
  load: (leaseId: string) => Promise<NativeLeaseDetail | null>;
  release: (input: NativeReleaseUncertainInput) => Promise<NativeReleaseUncertainResult>;
  /** Called once, after the server reported the lease as released. */
  released: (notice: string) => void;
  close: () => void;
}) {
  const t = useCopy();
  const nl = t.nativeLease;
  const [detail, setDetail] = useState<NativeLeaseDetail | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<ReleaseMessage | null>(null);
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
        const latest = copy[readUiLanguage()].nativeLease;
        released(result.mode === 'verified' ? latest.releasedVerified : latest.releasedForced);
        return;
      }
      setMessage({kind: 'refusal', code: result.code, live: result.live});
      await refresh();
    } catch {
      if (!live.current) return;
      setMessage({kind: 'failed'});
      await refresh();
    } finally {
      if (live.current) setPending(false);
    }
  };
  const messageText = message === null ? null
    : message.kind === 'failed' ? nl.releaseFailed
      : `${nl.refusal[message.code]}${message.live ? nl.signalSuffix(nl.liveSignal[message.live]) : ''}`;
  return (
    <Dialog open onOpenChange={open => { if (!open && !pending) close(); }}>
      <DialogContent hideCloseButton className="max-h-[85vh] grid-rows-[auto_minmax(0,1fr)_auto]">
        <DialogHeader className="flex-row items-start justify-between gap-4 space-y-0">
          <DialogTitle>{nl.dialogTitle}</DialogTitle>
          <DialogClose aria-label={t.common.close} className="-mr-1 shrink-0 cursor-pointer rounded-sm opacity-70 transition-opacity hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2">
            <Icon name="X" className="size-4" />
            <span className="sr-only">{t.common.close}</span>
          </DialogClose>
        </DialogHeader>
        <div className="min-h-0 space-y-4 overflow-y-auto text-sm">
          {messageText && <p role="alert" className="text-destructive-text">{messageText}</p>}
          {failed ? <p role="alert" className="text-destructive-text">{nl.loadFailed}</p>
            : detail === undefined ? <p role="status" className="text-muted-foreground">{nl.loadingDetail}</p>
            : detail === null ? <p role="status">{nl.alreadyFree}</p>
            : <>
              {blocked ? (
                <p role="alert" className="rounded-md border border-border px-3 py-2">
                  {nl.blockedNotice(nl.liveSignal[blocked])}
                </p>
              ) : (
                <div className="space-y-2 rounded-md border border-destructive/40 bg-surface-destructive px-3 py-2 text-destructive-text">
                  <p className="font-medium">{nl.warningHeading}</p>
                  <p>{nl.warningBody1}</p>
                  <p>{nl.warningBody2}</p>
                </div>
              )}
              <dl className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-[minmax(0,auto)_minmax(0,1fr)]">
                <dt className="text-muted-foreground">{nl.account}</dt>
                <dd className="[overflow-wrap:anywhere]">{detail.accountLabel ? `${detail.accountLabel} (${detail.accountId})` : detail.accountId}</dd>
                <dt className="text-muted-foreground">{nl.session}</dt>
                <dd><code className="[overflow-wrap:anywhere]">{detail.leaseId}</code> · {nl.kind[detail.kind]}</dd>
                <dt className="text-muted-foreground">{nl.executorEntry}</dt>
                <dd className="[overflow-wrap:anywhere]">{detail.executorId}</dd>
                <dt className="text-muted-foreground">{nl.machine}</dt>
                <dd className="[overflow-wrap:anywhere]">{hostName(detail.executorHostId)}</dd>
                <dt className="text-muted-foreground">{nl.requestedBy}</dt>
                <dd className="[overflow-wrap:anywhere]">
                  {hostName(detail.caller.hostId)}
                  {detail.caller.projectId ? nl.callerProject(detail.caller.projectId) : ''}
                  {detail.caller.threadId ? nl.callerThread(detail.caller.threadId) : ''}
                  {detail.caller.purpose ? nl.callerAutopilot : ''}
                </dd>
                <dt className="text-muted-foreground">{nl.age}</dt>
                <dd>{leaseAge(detail.ageMs, t)}</dd>
                <dt className="text-muted-foreground">{nl.whyHeld}</dt>
                <dd>{nl.keptReason[detail.reason]}</dd>
              </dl>
            </>}
        </div>
        <DialogFooter className="pool-settings-footer flex-wrap items-center gap-2 sm:space-x-0">
          <span className="hidden flex-1 sm:block" />
          <Button variant="outline" autoFocus disabled={pending} onClick={close}>{detail && !blocked ? t.common.cancel : t.common.close}</Button>
          {detail && !blocked ? (
            <Button variant="destructive" disabled={pending} onClick={() => void confirm()}>
              {pending ? nl.checkingAndReleasing : nl.releaseThisSlot}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type StuckLease = NonNullable<PoolStatus['uncertainNativeLeases']>[number];
export function NativeStuckPlaces({leases, machine, checking, check, release}: {
  leases: StuckLease[];
  /** The machine of an executor, as the owner knows it. */
  machine?: (executorId: string) => string | undefined;
  checking: string | null;
  check: (leaseId: string) => void;
  release: (leaseId: string) => void;
}) {
  const t = useCopy();
  const nl = t.nativeLease;
  if (leases.length === 0) return null;
  const machines = new Map<string | undefined, StuckLease[]>();
  for (const lease of leases) {
    const name = machine?.(lease.executorId);
    machines.set(name, [...machines.get(name) ?? [], lease]);
  }
  return (
    <section aria-label={t.nativeSettings.stuckPlaces} className="rounded-md border border-border px-3 py-2 text-sm">
      <p className="font-medium">{nl.stuckHeading}</p>
      {[...machines].map(([name, held]) => <div key={name ?? ''} className="mt-2">
      {name !== undefined && <p className="[overflow-wrap:anywhere]">{nl.heldBy(name, held.length)}</p>}
      <ul className="mt-1 space-y-2">
        {held.map(lease => (
          <li key={lease.leaseId} className="[overflow-wrap:anywhere]">
            <span>{lease.executorId} · {nl.kind[lease.kind]} · {leaseAge(lease.ageMs, t)}</span>
            {lease.reason && <p className="text-muted-foreground">{nl.reasonPrefix(nl.keptReason[lease.reason])}</p>}
            <div className="mt-1 flex flex-wrap gap-2">
              <Button size="sm" variant="outline" disabled={checking !== null} onClick={() => check(lease.leaseId)}>
                {checking === lease.leaseId ? t.common.checking : nl.checkAndRelease}
              </Button>
              <Button size="sm" variant="ghost" disabled={checking !== null} aria-haspopup="dialog"
                aria-label={nl.releaseWithoutConfirmAria(lease.executorId)} onClick={() => release(lease.leaseId)}>
                {nl.releaseWithoutConfirm}
              </Button>
            </div>
          </li>
        ))}
      </ul>
      </div>)}
    </section>
  );
}
