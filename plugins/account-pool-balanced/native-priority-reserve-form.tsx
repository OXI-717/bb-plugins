import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Button} from './ui/components/ui/button';
import {PriorityThreadPicker, priorityThreadRows} from './native-priority-threads';
import {NATIVE_MAX_PRIORITY_THREADS, diffCallers, type NativePriorityReserve, type NativePriorityReserveRefusal,
  type NativePriorityReserveUpdateInput, type NativePriorityReserveUpdateResult, type NativePriorityThreads} from './src/native-management-wire.js';
import type {Copy} from './copy';
import {useCopy} from './use-copy';

export interface NativePriorityReserveAccess {
  load: (accountId: string) => Promise<NativePriorityReserve | null>;
  /** The threads to choose from, with the saved ones that BB no longer lists. */
  threads: (accountId: string) => Promise<NativePriorityThreads | null>;
  save: (input: NativePriorityReserveUpdateInput) => Promise<NativePriorityReserveUpdateResult>;
  /** Called after the server stored a new reserve. */
  saved: () => void | Promise<void>;
}
type Draft = Pick<NativePriorityReserve, 'reservedSlots' | 'priorityThreadIds'>;

const cloneDraft = (value: Draft | null): Draft =>
  ({reservedSlots: value?.reservedSlots ?? 0, priorityThreadIds: [...(value?.priorityThreadIds ?? [])]});
const outcome = ({reservedSlots, priorityThreadIds, maxConcurrentSessions}: NativePriorityReserve, pr: Copy['nativePriorityReserve']) =>
  reservedSlots > 0 ? pr.outcomeReserved(reservedSlots, maxConcurrentSessions - reservedSlots, maxConcurrentSessions)
    : priorityThreadIds.length > 0 ? pr.outcomeQueueOnly : pr.outcomeNone;

/** Sessions of one account kept free for chosen threads. `capacity` and `reserved`
 * come from the account summary; the thread list is read only while the form is open. */
export function NativePriorityReserveForm({accountId, capacity, reserved, access}: {
  accountId: string; capacity: number; reserved: number; access: NativePriorityReserveAccess;
}) {
  const t = useCopy();
  const pr = t.nativePriorityReserve;
  const [open, setOpen] = useState(false);
  const [stored, setStored] = useState<NativePriorityReserve | null | undefined>(undefined);
  const [draft, setDraft] = useState<Draft>(() => cloneDraft(null));
  const [threads, setThreads] = useState<NativePriorityThreads | 'failed' | null>(null);
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<NativePriorityReserve | null>(null);
  const [problem, setProblem] = useState<NativePriorityReserveRefusal | 'saveFailed' | null>(null);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  // The page re-renders on every status refresh; a new callback must not reload and drop the draft.
  const current = useRef(access);
  current.current = access;
  const adopt = (next: NativePriorityReserve | null) => {
    setStored(next);
    setDraft(cloneDraft(next));
  };
  const threadsId = useRef(0);
  /** A failure here costs only the names: the numbers and the saved choice stay as they are. */
  const loadThreads = useCallback(async () => {
    const id = ++threadsId.current;
    setThreads(previous => previous === 'failed' ? null : previous);
    const next = await current.current.threads(accountId).catch(() => null);
    if (live.current && threadsId.current === id) setThreads(next ?? 'failed');
  }, [accountId]);
  const loadId = useRef(0);
  const load = useCallback(async (keepEdit: boolean) => {
    const id = ++loadId.current;
    if (!keepEdit) {
      setStored(undefined);
      setProblem(null);
      setNotice(null);
    }
    setFailed(false);
    void loadThreads();
    try {
      const next = await current.current.load(accountId);
      if (!live.current || loadId.current !== id) return;
      if (!keepEdit || !next) return adopt(next);
      setStored(next);
      setDraft(edit => ({...edit, reservedSlots: Math.min(edit.reservedSlots, next.maxConcurrentSessions - 1)}));
    } catch {
      if (live.current && loadId.current === id) setFailed(true);
    }
  }, [accountId, loadThreads]);
  useEffect(() => {
    if (open) void load(false);
    return () => { loadId.current++; threadsId.current++; };
  }, [open, load]);
  // The version also covers the capacity. When it changes on this page, read the
  // new version and keep what the owner has typed but not saved. Before the first
  // answer there is nothing to keep, and an empty draft must not look like an edit.
  const known = useRef(capacity);
  useEffect(() => {
    if (known.current === capacity) return;
    known.current = capacity;
    if (open) void load(Boolean(stored));
  }, [capacity, open, load, stored]);
  const {added, removed} = diffCallers(stored?.priorityThreadIds ?? [], draft.priorityThreadIds);
  const moved = stored ? stored.reservedSlots !== draft.reservedSlots : false;
  const changed = moved || added.length + removed.length > 0;
  const needsThread = draft.reservedSlots > 0 && draft.priorityThreadIds.length === 0;
  const saved = stored?.priorityThreadIds;
  const rows = useMemo(() => threads === null || threads === 'failed' ? []
    : priorityThreadRows(threads, saved ?? [], draft.priorityThreadIds, t), [threads, saved, draft.priorityThreadIds, t]);
  const names = (ids: string[]) => ids.map(id => rows.find(row => row.id === id)?.name ?? pr.untitledLower).join('; ');
  // The pool admits one session of a thread per account, and some threads never take one here.
  const takers = draft.priorityThreadIds.filter(id => !rows.some(row => row.id === id && row.idle)).length;
  const idle = !needsThread && draft.reservedSlots > takers;
  const save = async () => {
    if (!stored || !changed || needsThread || pending) return;
    setPending(true); setNotice(null); setProblem(null);
    try {
      const result = await current.current.save({accountId, expectedRevision: stored.revision, ...draft});
      if (!live.current) return;
      if (result.state === 'refused') return setProblem(result.code);
      adopt(result.reserve);
      setNotice(result.reserve);
      await current.current.saved();
    } catch {
      if (live.current) setProblem('saveFailed');
    } finally {
      if (live.current) setPending(false);
    }
  };
  const panel = `pool-native-reserve-${accountId}`;
  const problemText = problem === null ? null : problem === 'saveFailed' ? pr.saveFailed : pr.refusal[problem];
  return (
    <div className="min-w-0 space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button size="sm" variant="outline" disabled={pending} aria-expanded={open} aria-controls={panel} onClick={() => setOpen(value => !value)}>
          {open ? pr.hideSettings : pr.configure}
        </Button>
        {reserved > 0 ? <p className="pool-settings-help">{pr.reservedOfCapacity(reserved, capacity)}</p> : null}
      </div>
      {open ? (
        <section id={panel} aria-label={pr.sectionAria} className="grid min-w-0 gap-3 [overflow-wrap:anywhere] rounded-md border border-border px-3 py-2">
          {failed ? <p role="alert" className="pool-settings-error">{pr.loadFailed}</p>
            : stored === undefined ? <p role="status" className="pool-settings-help">{pr.loadingSettings}</p>
            : stored === null ? <p role="alert" className="pool-settings-error">{t.common.accountNotFoundRefresh}</p>
            : <>
              <p className="pool-settings-help">{pr.help}</p>
              <fieldset disabled={pending} className="grid min-w-0 gap-3">
                <div className="grid min-w-0 gap-1.5">
                  <label className="pool-settings-field pool-settings-inline pool-settings-number">{pr.slotsLabel}
                    <select className="pool-settings-control" value={draft.reservedSlots}
                      onChange={event => { const reservedSlots = Number(event.target.value); setDraft(edit => ({...edit, reservedSlots})); setNotice(null); }}>
                      {Array.from({length: stored.maxConcurrentSessions}, (_, value) => <option key={value} value={value}>{value}</option>)}
                    </select>
                  </label>
                  <p className="pool-settings-help">{
                    stored.maxConcurrentSessions === 1 ? pr.singleSessionHelp
                      : draft.reservedSlots === 0 ? pr.zeroReservedHelp
                        : pr.restAvailable(stored.maxConcurrentSessions - draft.reservedSlots, stored.maxConcurrentSessions)
                  }</p>
                  {idle ? <p className="pool-settings-help">{pr.idleSlotsHelp(takers)}</p> : null}
                </div>
                <div role="group" aria-label={pr.threadsGroupAria} className="grid min-w-0 gap-1.5">
                  <p className="text-sm font-medium">{pr.selectedThreads(draft.priorityThreadIds.length, NATIVE_MAX_PRIORITY_THREADS)}</p>
                  {threads === null ? <p role="status" className="pool-settings-help">{pr.loadingThreads}</p>
                    : threads === 'failed' ? <div className="flex flex-wrap items-center gap-2">
                      <p role="alert" className="pool-settings-error">{pr.threadsLoadFailed}</p>
                      <Button size="sm" variant="outline" onClick={() => void loadThreads()}>{pr.reloadThreads}</Button>
                    </div>
                    : <PriorityThreadPicker rows={rows} conductors={threads.conductors} saved={stored.priorityThreadIds} chosen={draft.priorityThreadIds}
                      change={priorityThreadIds => { setDraft(edit => ({...edit, priorityThreadIds})); setNotice(null); }} />}
                </div>
              </fieldset>
              {changed ? (
                <div role="status" aria-label={t.common.unsavedChanges} className="space-y-0.5 text-sm">
                  <p className="font-medium">{t.common.unsavedChanges}</p>
                  {moved ? <p>{pr.reservedDiff(stored.reservedSlots, draft.reservedSlots)}</p> : null}
                  {added.length ? <p>{pr.addedLine(names(added))}</p> : null}
                  {removed.length ? <p>{pr.removedLine(names(removed))}</p> : null}
                </div>
              ) : null}
              {needsThread ? <p role="alert" className="pool-settings-error">{pr.needsThread}</p> : null}
            </>}
          {stored === undefined && !failed ? null : (
            <div className="flex flex-wrap items-center gap-2">
              {stored && !failed ? <>
                <Button size="sm" disabled={!changed || needsThread || pending} onClick={() => void save()}>{pending ? t.common.savingFirst : t.common.save}</Button>
                <Button size="sm" variant="outline" disabled={!changed || pending} onClick={() => { adopt(stored); setProblem(null); }}>{t.common.discardEdits}</Button>
              </> : null}
              <Button size="sm" variant="ghost" disabled={pending} onClick={() => void load(false)}>{t.common.loadCurrentSettings}</Button>
            </div>
          )}
          {notice ? <p role="status" className="pool-settings-help">{pr.savedNotice(outcome(notice, pr))}</p> : null}
          {problemText ? <p role="alert" className="pool-settings-error">{problemText}</p> : null}
        </section>
      ) : null}
    </div>
  );
}
