import {useCallback, useEffect, useRef, useState} from 'react';
import {Button} from './ui/components/ui/button';
import {NATIVE_CALLER_ID_PATTERN, NATIVE_MAX_CALLERS, diffCallers, type NativeCallersRefusal, type NativeCallersUpdateInput,
  type NativeCallersUpdateResult, type NativeExecutorCallers} from './src/native-management-wire.js';

type Host = {hostId: string; hostName: string | null};
type ListName = 'callerIds' | 'catalogCallerIds';
export interface NativeCallersAccess {
  hosts: Host[];
  load: (accountId: string, executorId: string) => Promise<NativeExecutorCallers | null>;
  save: (input: NativeCallersUpdateInput) => Promise<NativeCallersUpdateResult>;
  /** Called after the server stored new lists. */
  saved: () => void | Promise<void>;
}

const LISTS: Array<{name: ListName; title: string; help: string}> = [
  {name: 'callerIds', title: 'Запуск задач', help: 'Кому пул разрешает запускать сеансы на этом исполнителе. Нужна хотя бы одна запись.'},
  {name: 'catalogCallerIds', title: 'Каталог моделей', help: 'Кому пул разрешает запрашивать каталог моделей через этот исполнитель. Список может быть пустым.'},
];
const REFUSAL: Record<NativeCallersRefusal, string> = {
  'executor-not-found': 'Исполнитель не найден в этом аккаунте. Ничего не изменено. Обновите страницу.',
  'executor-changed': 'Настройки исполнителя изменились в другой сессии. Ничего не сохранено. Загрузите актуальные списки и повторите правку.',
  'executor-busy': 'У исполнителя есть сеансы. Списки можно изменить, когда они завершатся. Ничего не сохранено.',
  'unchanged': 'Изменений нет: списки совпадают с сохранёнными.',
  'callers-ambiguous': 'Ничего не сохранено. С такими списками для части запусков подошли бы два исполнителя, и пул не смог бы выбрать между ними. Разведите их по проектам, роли или приоритету и повторите.',
};
const leaseText = (leases: NativeExecutorCallers['leases']) =>
  `активных ${leases.active}, в очереди ${leases.queued}, без подтверждения остановки ${leases.uncertain}`;

/** Why a new entry cannot be added, or null when it can. */
export function callerEntryError(value: string, list: readonly string[], limit = NATIVE_MAX_CALLERS): string | null {
  if (!value) return 'Введите идентификатор.';
  if (!NATIVE_CALLER_ID_PATTERN.test(value)) return 'Допустимы латинские буквы, цифры, дефис и подчёркивание, не больше 80 знаков.';
  if (list.includes(value)) return 'Такая запись уже есть в этом списке.';
  if (list.length >= limit) return `В списке не может быть больше ${limit} записей.`;
  return null;
}

export function NativeCallersForm({accountId, executorId, access}: {accountId: string; executorId: string; access: NativeCallersAccess}) {
  const [open, setOpen] = useState(false);
  const [stored, setStored] = useState<NativeExecutorCallers | null | undefined>(undefined);
  const [draft, setDraft] = useState<Record<ListName, string[]>>({callerIds: [], catalogCallerIds: []});
  const [entry, setEntry] = useState<Record<ListName, string>>({callerIds: '', catalogCallerIds: ''});
  const [entryError, setEntryError] = useState<Record<ListName, string | null>>({callerIds: null, catalogCallerIds: null});
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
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
  const changed = LISTS.some(({name}) => diff[name].added.length + diff[name].removed.length > 0);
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
        const parts = LISTS.flatMap(({name, title}) => [
          ...(result.added[name].length ? [`${title}: добавлено ${result.added[name].join(', ')}`] : []),
          ...(result.removed[name].length ? [`${title}: удалено ${result.removed[name].join(', ')}`] : []),
        ]);
        setNotice(`Сохранено. ${parts.join('; ')}. Действует для новых сеансов.`);
        await current.current.saved();
        return;
      }
      setProblem(`${REFUSAL[result.code]}${result.leases ? ` Сейчас: ${leaseText(result.leases)}.` : ''}`);
      if (result.leases) setStored(current => current ? {...current, leases: result.leases!} : current);
    } catch {
      if (live.current) setProblem('Сервер не выполнил сохранение или его результат неизвестен. Загрузите актуальные списки и проверьте их.');
    } finally {
      if (live.current) setPending(false);
    }
  };
  return (
    <div className="space-y-2">
      <Button size="sm" variant="outline" disabled={pending} aria-expanded={open} aria-controls={`pool-native-callers-${executorId}`}
        onClick={() => setOpen(value => !value)}>
        {open ? 'Скрыть список вызывающих' : 'Кто может запускать'}
      </Button>
      {open ? (
        <section id={`pool-native-callers-${executorId}`} aria-label={`Кто может запускать: ${executorId}`} className="min-w-0 space-y-3 [overflow-wrap:anywhere] rounded-md border border-border px-3 py-2">
          {failed ? <p role="alert" className="pool-settings-error">Не удалось загрузить списки. Ничего не изменено.</p>
            : stored === undefined ? <p role="status" className="pool-settings-help">Загружаю списки…</p>
            : stored === null ? <p role="alert" className="pool-settings-error">Исполнитель не найден в этом аккаунте. Обновите страницу.</p>
            : <>
              <p className="pool-settings-help">Запись — идентификатор машины BB или внешнего клиента (начинается с external_), которому сервер пула выдал допуск. Сам идентификатор прав не даёт: вызывающего подтверждает токен пула.</p>
              {busy ? <p role="status" className="pool-settings-help">У исполнителя есть сеансы: {leaseText(stored.leases)}. Списки можно изменить, когда они завершатся.</p> : null}
              {LISTS.map(({name, title, help}) => (
                <fieldset key={name} disabled={pending || busy} className="min-w-0 space-y-1.5">
                  <legend className="text-sm font-medium">{title}</legend>
                  <p className="pool-settings-help">{help}</p>
                  {draft[name].length === 0 ? <p className="pool-settings-help">Записей нет.</p> : (
                    <ul className="space-y-1" aria-label={title}>
                      {draft[name].map(id => (
                        <li key={id} className="flex items-center gap-2">
                          <span className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">
                            <code>{id}</code>{hostName(id) ? ` · ${hostName(id)}` : ''}
                            {diff[name].added.includes(id) ? <span className="text-muted-foreground"> · будет добавлено</span> : null}
                          </span>
                          <Button size="sm" variant="ghost" aria-label={`Убрать ${id}: ${title}`}
                            onClick={() => { setDraft(current => ({...current, [name]: current[name].filter(item => item !== id)})); setNotice(null); }}>
                            Убрать
                          </Button>
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    <input className="pool-settings-control" aria-label={`Новая запись: ${title}`} maxLength={80} placeholder="Идентификатор"
                      value={entry[name]} onChange={event => { setEntry(current => ({...current, [name]: event.target.value})); setEntryError(current => ({...current, [name]: null})); }}
                      onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); add(name); } }} />
                    <Button size="sm" variant="outline" onClick={() => add(name)}>Добавить</Button>
                  </div>
                  {entryError[name] ? <p role="alert" className="pool-settings-error">{entryError[name]}</p> : null}
                </fieldset>
              ))}
              {changed ? (
                <div role="status" aria-label="Несохранённые изменения" className="space-y-0.5 text-sm">
                  <p className="font-medium">Несохранённые изменения</p>
                  {LISTS.map(({name, title}) => (
                    <div key={name}>
                      {diff[name].added.length ? <p>{title} · добавлено: {diff[name].added.join(', ')}</p> : null}
                      {diff[name].removed.length ? <p>{title} · удалено: {diff[name].removed.join(', ')}</p> : null}
                    </div>
                  ))}
                </div>
              ) : null}
              {empty ? <p role="alert" className="pool-settings-error">В списке запуска задач должна остаться хотя бы одна запись.</p> : null}
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" disabled={!changed || empty || busy || pending} onClick={() => void save()}>{pending ? 'Сохраняю…' : 'Сохранить списки'}</Button>
                <Button size="sm" variant="outline" disabled={!changed || pending} onClick={() => { adopt(stored); setProblem(null); }}>Отменить правки</Button>
                <Button size="sm" variant="ghost" disabled={pending} onClick={() => void reload()}>Загрузить актуальные списки</Button>
              </div>
            </>}
          {notice ? <p role="status" className="pool-settings-help">{notice}</p> : null}
          {problem ? <p role="alert" className="pool-settings-error">{problem}</p> : null}
        </section>
      ) : null}
    </div>
  );
}
