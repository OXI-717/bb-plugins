import {useCallback, useEffect, useRef, useState} from 'react';
import {Button} from './ui/components/ui/button';
import {callerEntryError} from './native-callers-form';
import {NATIVE_MAX_PRIORITY_THREADS, diffCallers, type NativePriorityReserve, type NativePriorityReserveRefusal,
  type NativePriorityReserveUpdateInput, type NativePriorityReserveUpdateResult} from './src/native-management-wire.js';

export interface NativePriorityReserveAccess {
  load: (accountId: string) => Promise<NativePriorityReserve | null>;
  save: (input: NativePriorityReserveUpdateInput) => Promise<NativePriorityReserveUpdateResult>;
  /** Called after the server stored a new reserve. */
  saved: () => void | Promise<void>;
}
type Draft = Pick<NativePriorityReserve, 'reservedSlots' | 'priorityThreadIds'>;

const REFUSAL: Record<NativePriorityReserveRefusal, string> = {
  'account-not-found': 'Аккаунт не найден. Ничего не изменено. Обновите страницу.',
  'reserve-changed': 'Предел сеансов или список тредов изменились в другой сессии. Ничего не сохранено. Загрузите актуальные настройки и повторите правку.',
  'reserve-exceeds-capacity': 'Ничего не сохранено. Хотя бы один сеанс должен остаться остальным тредам: уменьшите число или повысьте предел аккаунта.',
  'unchanged': 'Изменений нет: настройки совпадают с сохранёнными.',
};
const copy = (value: Draft | null): Draft =>
  ({reservedSlots: value?.reservedSlots ?? 0, priorityThreadIds: [...(value?.priorityThreadIds ?? [])]});
const outcome = ({reservedSlots, priorityThreadIds, maxConcurrentSessions}: NativePriorityReserve) =>
  reservedSlots > 0 ? `Держим свободными: ${reservedSlots}, остальным доступно ${maxConcurrentSessions - reservedSlots} из ${maxConcurrentSessions}.`
    : priorityThreadIds.length > 0 ? 'Сеансы не держим, треды из списка идут первыми в очереди.'
      : 'Приоритетных тредов нет, все сеансы общие.';

/** Sessions of one account kept free for chosen threads. `capacity` and `reserved`
 * come from the account summary; the thread list is read only while the form is open. */
export function NativePriorityReserveForm({accountId, capacity, reserved, access}: {
  accountId: string; capacity: number; reserved: number; access: NativePriorityReserveAccess;
}) {
  const [open, setOpen] = useState(false);
  const [stored, setStored] = useState<NativePriorityReserve | null | undefined>(undefined);
  const [draft, setDraft] = useState<Draft>(() => copy(null));
  const [entry, setEntry] = useState('');
  const [entryError, setEntryError] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  // The page re-renders on every status refresh; a new callback must not reload and drop the draft.
  const current = useRef(access);
  current.current = access;
  const adopt = (next: NativePriorityReserve | null) => {
    setStored(next);
    setDraft(copy(next));
    setEntry('');
    setEntryError(null);
  };
  const loadId = useRef(0);
  const load = useCallback(async (keepEdit: boolean) => {
    const id = ++loadId.current;
    if (!keepEdit) {
      setStored(undefined);
      setProblem(null);
      setNotice(null);
    }
    setFailed(false);
    try {
      const next = await current.current.load(accountId);
      if (!live.current || loadId.current !== id) return;
      if (!keepEdit || !next) return adopt(next);
      setStored(next);
      setDraft(edit => ({...edit, reservedSlots: Math.min(edit.reservedSlots, next.maxConcurrentSessions - 1)}));
    } catch {
      if (live.current && loadId.current === id) setFailed(true);
    }
  }, [accountId]);
  useEffect(() => {
    if (open) void load(false);
    return () => { loadId.current++; };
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
  // The pool admits one session of a thread per account, so nobody could use the rest.
  const idle = !needsThread && draft.reservedSlots > draft.priorityThreadIds.length;
  const add = () => {
    const value = entry.trim();
    const error = callerEntryError(value, draft.priorityThreadIds, NATIVE_MAX_PRIORITY_THREADS);
    setEntryError(error);
    if (error) return;
    setDraft(edit => ({...edit, priorityThreadIds: [...edit.priorityThreadIds, value]}));
    setEntry('');
    setNotice(null);
  };
  const save = async () => {
    if (!stored || !changed || needsThread || pending) return;
    setPending(true); setNotice(null); setProblem(null);
    try {
      const result = await current.current.save({accountId, expectedRevision: stored.revision, ...draft});
      if (!live.current) return;
      if (result.state === 'refused') return setProblem(REFUSAL[result.code]);
      adopt(result.reserve);
      setNotice(`Сохранено. ${outcome(result.reserve)} Действует сразу, и для очереди тоже. Работающие сеансы продолжаются.`);
      await current.current.saved();
    } catch {
      if (live.current) setProblem('Сервер не выполнил сохранение или его результат неизвестен. Загрузите актуальные настройки и проверьте их.');
    } finally {
      if (live.current) setPending(false);
    }
  };
  const panel = `pool-native-reserve-${accountId}`;
  return (
    <div className="min-w-0 space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button size="sm" variant="outline" disabled={pending} aria-expanded={open} aria-controls={panel} onClick={() => setOpen(value => !value)}>
          {open ? 'Скрыть приоритетные треды' : 'Приоритетные треды'}
        </Button>
        {reserved > 0 ? <p className="pool-settings-help">Держим свободными: {reserved} из {capacity}</p> : null}
      </div>
      {open ? (
        <section id={panel} aria-label="Приоритетные треды" className="grid min-w-0 gap-3 [overflow-wrap:anywhere] rounded-md border border-border px-3 py-2">
          {failed ? <p role="alert" className="pool-settings-error">Не удалось загрузить настройки. Ничего не изменено.</p>
            : stored === undefined ? <p role="status" className="pool-settings-help">Загружаю настройки…</p>
            : stored === null ? <p role="alert" className="pool-settings-error">Аккаунт не найден. Обновите страницу.</p>
            : <>
              <p className="pool-settings-help">Часть сеансов остаётся свободной для выбранных тредов BB: в общей очереди они не ждут. Обычные треды, автопилот и внешние клиенты эти сеансы не занимают.</p>
              <fieldset disabled={pending} className="grid min-w-0 gap-3">
                <div className="grid min-w-0 gap-1.5">
                  <label className="pool-settings-field pool-settings-inline pool-settings-number">Сколько сеансов держать свободными
                    <select className="pool-settings-control" value={draft.reservedSlots}
                      onChange={event => { const reservedSlots = Number(event.target.value); setDraft(edit => ({...edit, reservedSlots})); setNotice(null); }}>
                      {Array.from({length: stored.maxConcurrentSessions}, (_, value) => <option key={value} value={value}>{value}</option>)}
                    </select>
                  </label>
                  <p className="pool-settings-help">{
                    stored.maxConcurrentSessions === 1 ? 'У аккаунта один сеанс, держать нечего. Треды из списка только идут первыми в очереди.'
                      : draft.reservedSlots === 0 ? 'Ничего не держим. Треды из списка только идут первыми в очереди.'
                        : `Остальным доступно не больше ${stored.maxConcurrentSessions - draft.reservedSlots} из ${stored.maxConcurrentSessions}.`
                  }</p>
                  {idle ? <p className="pool-settings-help">Сеансов больше, чем тредов в списке. У треда один сеанс на аккаунт, поэтому лишние будут простаивать.</p> : null}
                </div>
                <div role="group" aria-label="Треды" className="grid min-w-0 gap-1.5">
                  <p className="text-sm font-medium">Треды</p>
                  <p className="pool-settings-help">Идентификатор показывает команда bb status в самом треде.</p>
                  {draft.priorityThreadIds.length === 0 ? <p className="pool-settings-help">Тредов пока нет.</p> : (
                    <ul className="space-y-1" aria-label="Приоритетные треды">
                      {draft.priorityThreadIds.map(id => (
                        <li key={id} className="flex items-center gap-2">
                          <span className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">
                            <code>{id}</code>{added.includes(id) ? <span className="text-muted-foreground"> · будет добавлен</span> : null}
                          </span>
                          <Button size="sm" variant="ghost" aria-label={`Убрать ${id}`}
                            onClick={() => { setDraft(edit => ({...edit, priorityThreadIds: edit.priorityThreadIds.filter(item => item !== id)})); setNotice(null); }}>
                            Убрать
                          </Button>
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    <input className="pool-settings-control" aria-label="Новый приоритетный тред" maxLength={80} placeholder="Идентификатор треда"
                      value={entry} onChange={event => { setEntry(event.target.value); setEntryError(null); }}
                      onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); add(); } }} />
                    <Button size="sm" variant="outline" onClick={add}>Добавить</Button>
                  </div>
                  {entryError ? <p role="alert" className="pool-settings-error">{entryError}</p> : null}
                </div>
              </fieldset>
              {changed ? (
                <div role="status" aria-label="Несохранённые изменения" className="space-y-0.5 text-sm">
                  <p className="font-medium">Несохранённые изменения</p>
                  {moved ? <p>Держать свободными: было {stored.reservedSlots}, станет {draft.reservedSlots}</p> : null}
                  {added.length ? <p>Добавлено: {added.join(', ')}</p> : null}
                  {removed.length ? <p>Удалено: {removed.join(', ')}</p> : null}
                </div>
              ) : null}
              {needsThread ? <p role="alert" className="pool-settings-error">Чтобы держать сеансы свободными, добавьте хотя бы один тред.</p> : null}
            </>}
          {stored === undefined && !failed ? null : (
            <div className="flex flex-wrap items-center gap-2">
              {stored && !failed ? <>
                <Button size="sm" disabled={!changed || needsThread || pending} onClick={() => void save()}>{pending ? 'Сохраняю…' : 'Сохранить'}</Button>
                <Button size="sm" variant="outline" disabled={!changed || pending} onClick={() => { adopt(stored); setProblem(null); }}>Отменить правки</Button>
              </> : null}
              <Button size="sm" variant="ghost" disabled={pending} onClick={() => void load(false)}>Загрузить актуальные настройки</Button>
            </div>
          )}
          {notice ? <p role="status" className="pool-settings-help">{notice}</p> : null}
          {problem ? <p role="alert" className="pool-settings-error">{problem}</p> : null}
        </section>
      ) : null}
    </div>
  );
}
