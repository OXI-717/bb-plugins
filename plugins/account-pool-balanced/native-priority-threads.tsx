import {useState} from 'react';
import {Button} from './ui/components/ui/button';
import {NATIVE_MAX_PRIORITY_THREADS, type NativePriorityThread, type NativePriorityThreads} from './src/native-management-wire.js';

export interface PriorityThreadRow {
  id: string;
  title: string;
  /** The title, with the details when another row has the same one. */
  name: string;
  details: string;
  createdAt: number;
  conductor: boolean;
  /** Why this thread takes no session of the account now. */
  warning: string | null;
  /** BB no longer offers this thread; it is here because the reserve names it. */
  unavailable: boolean;
  /** It certainly takes no session of the account now. */
  idle: boolean;
}
const STATE: Record<Exclude<NativePriorityThread['state'], 'listed'>, string> = {
  archived: 'в архиве BB', hidden: 'скрыт в BB', 'not-found': 'не найден в BB', unknown: 'не удалось проверить',
};
const BLOCKED: Record<NonNullable<NativePriorityThread['blocked']>, string> = {
  provider: 'Работает не на Antigravity, сеанс этого аккаунта не займёт.',
  project: 'Проект не подключён к аккаунту, сеанс не займёт.',
  machine: 'С этой машины запуск на аккаунте не разрешён, сеанс не займёт.',
};
const created = new Intl.DateTimeFormat('ru-RU', {timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'short'});
/** More rows than this are found by the search. */
const SHOWN = 50;

/** Saved threads first, then conductors, then the latest ones. The order changes only with the saved list. */
export function priorityThreadRows(threads: NativePriorityThreads, saved: readonly string[], chosen: readonly string[]): PriorityThreadRow[] {
  const known = new Map(threads.threads.map(thread => [thread.id, thread]));
  const conductors = new Set(threads.conductors);
  const titles = new Map<string, PriorityThreadRow[]>();
  const rows = [...new Set([...saved, ...chosen.filter(id => !known.has(id)), ...conductors, ...known.keys()])].map(id => {
    const thread: NativePriorityThread = known.get(id) ??
      {id, title: null, project: null, machine: null, createdAt: null, state: 'unknown', blocked: null};
    const title = thread.title ?? 'Тред без названия';
    const row: PriorityThreadRow = {id, title, name: title, details: [thread.project, thread.machine,
      thread.createdAt === null ? null : `создан ${created.format(thread.createdAt)} МСК`,
      thread.state === 'listed' ? null : STATE[thread.state]].filter(part => part !== null).join(' · '),
    createdAt: thread.createdAt ?? 0, conductor: conductors.has(id),
    warning: thread.blocked === null ? null : BLOCKED[thread.blocked], unavailable: thread.state !== 'listed',
    idle: thread.blocked !== null || thread.state === 'archived' || thread.state === 'not-found'};
    titles.set(title, [...titles.get(title) ?? [], row]);
    return row;
  });
  for (const same of titles.values()) if (same.length > 1) {
    // Rows that look alike are numbered by creation, so a thread keeps its number whatever is chosen.
    const looks = same.map(row => row.details);
    same.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
    const seen = new Map<string, number>();
    for (const row of same) {
      const look = row.details, count = (seen.get(look) ?? 0) + 1;
      seen.set(look, count);
      if (looks.indexOf(look) !== looks.lastIndexOf(look)) row.details = `${look} · ${count}`;
      row.name = `${row.title} (${row.details})`;
    }
  }
  return rows;
}

/** The threads of the reserve, picked by name. Ticks change the draft only. */
export function PriorityThreadPicker({rows, conductors, saved, chosen, change}: {
  rows: readonly PriorityThreadRow[];
  /** Null when the roles cannot be read. */
  conductors: readonly string[] | null;
  saved: readonly string[];
  chosen: readonly string[];
  change: (next: string[]) => void;
}) {
  const [query, setQuery] = useState('');
  const [refusal, setRefusal] = useState<string | null>(null);
  const missing = conductors?.filter(id => !chosen.includes(id)) ?? [];
  const full = chosen.length >= NATIVE_MAX_PRIORITY_THREADS;
  const apply = (next: string[]) => { setRefusal(null); change(next); };
  const chooseConductors = () => {
    const next = [...chosen, ...missing];
    if (next.length <= NATIVE_MAX_PRIORITY_THREADS) return apply(next);
    setRefusal(`Дирижёров ${conductors!.length}, вместе с выбранными получится ${next.length}. Больше ${NATIVE_MAX_PRIORITY_THREADS} тредов нельзя, поэтому ничего не добавлено.`);
  };
  const text = query.trim().toLocaleLowerCase('ru');
  const found = rows.filter(row => `${row.title} ${row.details}`.toLocaleLowerCase('ru').includes(text));
  let others = 0;
  // Saved and chosen threads are always on the page: nothing leaves the reserve unseen.
  const visible = found.filter(row => chosen.includes(row.id) || saved.includes(row.id) || ++others <= SHOWN);
  return <>
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <Button size="sm" variant="outline" disabled={missing.length === 0} onClick={chooseConductors}>Выбрать всех дирижёров</Button>
      <p className="pool-settings-help">{
        conductors === null ? 'Роли тредов сейчас недоступны. Отметьте нужные треды в списке.'
          : conductors.length === 0 ? 'Среди доступных тредов дирижёров нет.'
            : missing.length === 0 ? 'Все дирижёры уже выбраны.' : `Дирижёров среди доступных тредов: ${conductors.length}.`
      }</p>
    </div>
    {refusal ? <p role="alert" className="pool-settings-error">{refusal}</p> : null}
    <input type="search" className="pool-settings-control pool-settings-wide" aria-label="Найти тред" placeholder="Найти тред"
      value={query} onChange={event => setQuery(event.target.value)} />
    {visible.length === 0 ? <p className="pool-settings-help">{rows.length === 0 ? 'В BB нет доступных тредов.' : 'По этому запросу тредов нет.'}</p> : (
      <ul className="pool-settings-picks" aria-label="Треды BB">
        {visible.map(row => (
          <li key={row.id}>
            <label className="pool-settings-toggle">
              <input type="checkbox" checked={chosen.includes(row.id)} disabled={full && !chosen.includes(row.id)}
                onChange={event => apply(event.target.checked ? [...chosen, row.id] : chosen.filter(id => id !== row.id))} />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {row.title}{row.conductor ? <span className="text-muted-foreground"> · дирижёр</span> : null}
                {row.details ? <span className="pool-settings-help block">{row.details}</span> : null}
                {row.warning ? <span className="pool-settings-help block">{row.warning}</span> : null}
              </span>
            </label>
          </li>
        ))}
      </ul>
    )}
    {others > SHOWN ? <p className="pool-settings-help">Показано {SHOWN} из {others} невыбранных тредов. Остальные найдёт поиск по названию, проекту или машине.</p> : null}
    {full ? <p className="pool-settings-help">Это предел. Чтобы выбрать другой тред, снимите одну из отметок.</p> : null}
    {rows.some(row => row.unavailable && chosen.includes(row.id))
      ? <p className="pool-settings-help">Недоступные треды остаются выбранными, пока вы не снимете отметку.</p> : null}
  </>;
}
