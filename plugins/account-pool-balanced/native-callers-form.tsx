import {useCallback, useEffect, useRef, useState} from 'react';
import {Button} from './ui/components/ui/button';
import {NATIVE_CALLER_ID_PATTERN, NATIVE_MAX_CALLERS, diffCallers, type NativeCallersRefusal, type NativeCallersUpdateInput,
  type NativeCallersUpdateResult, type NativeExecutorCallers} from './src/native-management-wire.js';
import type {Copy} from './copy';
import {useCopy} from './use-copy';

type Host = {hostId: string; hostName: string | null};
type ListName = 'callerIds' | 'catalogCallerIds';
export interface NativeCallersAccess {
  hosts: Host[];
  load: (accountId: string, executorId: string) => Promise<NativeExecutorCallers | null>;
  save: (input: NativeCallersUpdateInput) => Promise<NativeCallersUpdateResult>;
  /** Called after the server stored new lists. */
  saved: () => void | Promise<void>;
}

const LIST_NAMES: readonly ListName[] = ['callerIds', 'catalogCallerIds'];
type EntryError = 'empty' | 'pattern' | 'duplicate' | 'max';
type SavedDiff = {added: Record<ListName, string[]>; removed: Record<ListName, string[]>};
type CallersProblem = {code: NativeCallersRefusal; leases?: NativeExecutorCallers['leases']} | {code: 'saveFailed'};

const leaseText = (leases: NativeExecutorCallers['leases'], nc: Copy['nativeCallers']) =>
  nc.leaseSummary(leases.active, leases.queued, leases.uncertain);

/** Why a new entry cannot be added, or null when it can. */
function callerEntryError(value: string, list: readonly string[]): EntryError | null {
  if (!value) return 'empty';
  if (!NATIVE_CALLER_ID_PATTERN.test(value)) return 'pattern';
  if (list.includes(value)) return 'duplicate';
  if (list.length >= NATIVE_MAX_CALLERS) return 'max';
  return null;
}

export function NativeCallersForm({accountId, executorId, access}: {accountId: string; executorId: string; access: NativeCallersAccess}) {
  const t = useCopy();
  const nc = t.nativeCallers;
  const [open, setOpen] = useState(false);
  const [stored, setStored] = useState<NativeExecutorCallers | null | undefined>(undefined);
  const [draft, setDraft] = useState<Record<ListName, string[]>>({callerIds: [], catalogCallerIds: []});
  const [entry, setEntry] = useState<Record<ListName, string>>({callerIds: '', catalogCallerIds: ''});
  const [entryError, setEntryError] = useState<Record<ListName, EntryError | null>>({callerIds: null, catalogCallerIds: null});
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<SavedDiff | null>(null);
  const [problem, setProblem] = useState<CallersProblem | null>(null);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  // The page re-renders on every status refresh; a new callback must not reload and drop the draft.
  const current = useRef(access);
  current.current = access;
  const adopt = (next: NativeExecutorCallers | null) => {
    setStored(next);
    setDraft({callerIds: [...(next?.callerIds ?? [])], catalogCallerIds: [...(next?.catalogCallerIds ?? [])]});
    setEntry({callerIds: '', catalogCallerIds: ''});
    setEntryError({callerIds: null, catalogCallerIds: null});
  };
  const loadId = useRef(0);
  const reload = useCallback(async () => {
    const id = ++loadId.current;
    setStored(undefined);
    setProblem(null);
    setNotice(null);
    setFailed(false);
    try {
      const next = await current.current.load(accountId, executorId);
      if (live.current && loadId.current === id) adopt(next);
    } catch {
      if (live.current && loadId.current === id) setFailed(true);
    }
  }, [accountId, executorId]);
  useEffect(() => {
    if (open) void reload();
    return () => { loadId.current++; };
  }, [open, reload]);
  const hostName = (id: string) => access.hosts.find(host => host.hostId === id)?.hostName ?? null;
  const diff = {
    callerIds: stored ? diffCallers(stored.callerIds, draft.callerIds) : {added: [], removed: []},
    catalogCallerIds: stored ? diffCallers(stored.catalogCallerIds, draft.catalogCallerIds) : {added: [], removed: []},
  };
  const changed = LIST_NAMES.some(name => diff[name].added.length + diff[name].removed.length > 0);
  const busy = stored ? stored.leases.active + stored.leases.queued + stored.leases.uncertain > 0 : false;
  const empty = draft.callerIds.length === 0;
  const add = (name: ListName) => {
    const value = entry[name].trim();
    const error = callerEntryError(value, draft[name]);
    setEntryError(current => ({...current, [name]: error}));
    if (error) return;
    setDraft(current => ({...current, [name]: [...current[name], value]}));
    setEntry(current => ({...current, [name]: ''}));
    setNotice(null);
  };
  const save = async () => {
    if (!stored || !changed || empty || busy || pending) return;
    setPending(true); setNotice(null); setProblem(null);
    try {
      const result = await current.current.save({accountId, executorId, expectedRevision: stored.revision,
        callerIds: draft.callerIds, catalogCallerIds: draft.catalogCallerIds});
      if (!live.current) return;
      if (result.state === 'saved') {
        adopt(result.callers);
        setNotice({added: result.added, removed: result.removed});
        await current.current.saved();
        return;
      }
      setProblem({code: result.code, leases: result.leases});
      if (result.leases) setStored(current => current ? {...current, leases: result.leases!} : current);
    } catch {
      if (live.current) setProblem({code: 'saveFailed'});
    } finally {
      if (live.current) setPending(false);
    }
  };
  const noticeText = notice === null ? null : nc.savedNotice(LIST_NAMES.flatMap(name => {
    const title = nc.lists[name].title;
    return [
      ...(notice.added[name].length ? [nc.savedAdded(title, notice.added[name].join(', '))] : []),
      ...(notice.removed[name].length ? [nc.savedRemoved(title, notice.removed[name].join(', '))] : []),
    ];
  }).join('; '));
  const problemText = problem === null ? null
    : problem.code === 'saveFailed' ? nc.saveFailed
      : `${nc.refusal[problem.code]}${problem.leases ? nc.nowLeases(leaseText(problem.leases, nc)) : ''}`;
  const entryErrorText = (code: EntryError | null) =>
    code === null ? null : code === 'max' ? nc.entryErrors.max(NATIVE_MAX_CALLERS) : nc.entryErrors[code];
  return (
    <div className="space-y-2">
      <Button size="sm" variant="outline" disabled={pending} aria-expanded={open} aria-controls={`pool-native-callers-${executorId}`}
        onClick={() => setOpen(value => !value)}>
        {open ? nc.hideList : nc.showList}
      </Button>
      {open ? (
        <section id={`pool-native-callers-${executorId}`} aria-label={nc.sectionAria(executorId)} className="min-w-0 space-y-3 [overflow-wrap:anywhere] rounded-md border border-border px-3 py-2">
          {failed ? <p role="alert" className="pool-settings-error">{nc.loadFailed}</p>
            : stored === undefined ? <p role="status" className="pool-settings-help">{nc.loadingLists}</p>
            : stored === null ? <p role="alert" className="pool-settings-error">{nc.executorNotFound}</p>
            : <>
              <p className="pool-settings-help">{nc.help}</p>
              {busy ? <p role="status" className="pool-settings-help">{nc.busyNotice(leaseText(stored.leases, nc))}</p> : null}
              {LIST_NAMES.map(name => {
                const {title, help} = nc.lists[name];
                const errText = entryErrorText(entryError[name]);
                return (
                  <fieldset key={name} disabled={pending || busy} className="min-w-0 space-y-1.5">
                    <legend className="text-sm font-medium">{title}</legend>
                    <p className="pool-settings-help">{help}</p>
                    {draft[name].length === 0 ? <p className="pool-settings-help">{nc.emptyList}</p> : (
                      <ul className="space-y-1" aria-label={title}>
                        {draft[name].map(id => (
                          <li key={id} className="flex items-center gap-2">
                            <span className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">
                              <code>{id}</code>{hostName(id) ? ` · ${hostName(id)}` : ''}
                              {diff[name].added.includes(id) ? <span className="text-muted-foreground">{nc.willBeAdded}</span> : null}
                            </span>
                            <Button size="sm" variant="ghost" aria-label={nc.removeAria(id, title)}
                              onClick={() => { setDraft(current => ({...current, [name]: current[name].filter(item => item !== id)})); setNotice(null); }}>
                              {t.common.remove}
                            </Button>
                          </li>
                        ))}
                      </ul>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <input className="pool-settings-control" aria-label={nc.newEntryAria(title)} maxLength={80} placeholder={nc.identifierPlaceholder}
                        value={entry[name]} onChange={event => { setEntry(current => ({...current, [name]: event.target.value})); setEntryError(current => ({...current, [name]: null})); }}
                        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); add(name); } }} />
                      <Button size="sm" variant="outline" onClick={() => add(name)}>{t.common.add}</Button>
                    </div>
                    {errText ? <p role="alert" className="pool-settings-error">{errText}</p> : null}
                  </fieldset>
                );
              })}
              {changed ? (
                <div role="status" aria-label={t.common.unsavedChanges} className="space-y-0.5 text-sm">
                  <p className="font-medium">{t.common.unsavedChanges}</p>
                  {LIST_NAMES.map(name => (
                    <div key={name}>
                      {diff[name].added.length ? <p>{nc.diffAdded(nc.lists[name].title, diff[name].added.join(', '))}</p> : null}
                      {diff[name].removed.length ? <p>{nc.diffRemoved(nc.lists[name].title, diff[name].removed.join(', '))}</p> : null}
                    </div>
                  ))}
                </div>
              ) : null}
              {empty ? <p role="alert" className="pool-settings-error">{nc.emptyRequired}</p> : null}
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" disabled={!changed || empty || busy || pending} onClick={() => void save()}>{pending ? t.common.savingFirst : nc.saveLists}</Button>
                <Button size="sm" variant="outline" disabled={!changed || pending} onClick={() => { adopt(stored); setProblem(null); }}>{t.common.discardEdits}</Button>
                <Button size="sm" variant="ghost" disabled={pending} onClick={() => void reload()}>{nc.loadCurrentLists}</Button>
              </div>
            </>}
          {noticeText ? <p role="status" className="pool-settings-help">{noticeText}</p> : null}
          {problemText ? <p role="alert" className="pool-settings-error">{problemText}</p> : null}
        </section>
      ) : null}
    </div>
  );
}
