import {useState} from 'react';
import {Button} from './ui/components/ui/button';
import {NATIVE_MAX_PRIORITY_THREADS, type NativePriorityThread, type NativePriorityThreads} from './src/native-management-wire.js';
import {copy, type Copy} from './copy';
import {readUiLanguage} from './ui-language';
import {useCopy} from './use-copy';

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
/** More rows than this are found by the search. */
const SHOWN = 50;

/** Saved threads first, then conductors, then the latest ones. The order changes only with the saved list. */
export function priorityThreadRows(threads: NativePriorityThreads, saved: readonly string[], chosen: readonly string[], t?: Copy): PriorityThreadRow[] {
  const resolved = t ?? copy[readUiLanguage()];
  const pt = resolved.nativePriorityThreads;
  const created = new Intl.DateTimeFormat(resolved.locale, {timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'short'});
  const known = new Map(threads.threads.map(thread => [thread.id, thread]));
  const conductors = new Set(threads.conductors);
  const titles = new Map<string, PriorityThreadRow[]>();
  const rows = [...new Set([...saved, ...chosen.filter(id => !known.has(id)), ...conductors, ...known.keys()])].map(id => {
    const thread: NativePriorityThread = known.get(id) ??
      {id, title: null, project: null, machine: null, createdAt: null, state: 'unknown', blocked: null};
    const title = thread.title ?? pt.untitled;
    const row: PriorityThreadRow = {id, title, name: title, details: [thread.project, thread.machine,
      thread.createdAt === null ? null : pt.created(created.format(thread.createdAt)),
      thread.state === 'listed' ? null : pt.state[thread.state]].filter(part => part !== null).join(' · '),
    createdAt: thread.createdAt ?? 0, conductor: conductors.has(id),
    warning: thread.blocked === null ? null : pt.blocked[thread.blocked], unavailable: thread.state !== 'listed',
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
  const copyObj = useCopy();
  const pt = copyObj.nativePriorityThreads;
  const [query, setQuery] = useState('');
  const [refusal, setRefusal] = useState<{conductors: number; total: number} | null>(null);
  const missing = conductors?.filter(id => !chosen.includes(id)) ?? [];
  const full = chosen.length >= NATIVE_MAX_PRIORITY_THREADS;
  const apply = (next: string[]) => { setRefusal(null); change(next); };
  const chooseConductors = () => {
    const next = [...chosen, ...missing];
    if (next.length <= NATIVE_MAX_PRIORITY_THREADS) return apply(next);
    setRefusal({conductors: conductors!.length, total: next.length});
  };
  const text = query.trim().toLocaleLowerCase(copyObj.locale);
  const found = rows.filter(row => `${row.title} ${row.details}`.toLocaleLowerCase(copyObj.locale).includes(text));
  let others = 0;
  // Saved and chosen threads are always on the page: nothing leaves the reserve unseen.
  const visible = found.filter(row => chosen.includes(row.id) || saved.includes(row.id) || ++others <= SHOWN);
  return <>
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <Button size="sm" variant="outline" disabled={missing.length === 0} onClick={chooseConductors}>{pt.selectAllConductors}</Button>
      <p className="pool-settings-help">{
        conductors === null ? pt.rolesUnavailable
          : conductors.length === 0 ? pt.noConductors
            : missing.length === 0 ? pt.allConductorsSelected : pt.conductorsCount(conductors.length)
      }</p>
    </div>
    {refusal ? <p role="alert" className="pool-settings-error">{pt.conductorsOverflow(refusal.conductors, refusal.total, NATIVE_MAX_PRIORITY_THREADS)}</p> : null}
    <input type="search" className="pool-settings-control pool-settings-wide" aria-label={pt.searchPlaceholder} placeholder={pt.searchPlaceholder}
      value={query} onChange={event => setQuery(event.target.value)} />
    {visible.length === 0 ? <p className="pool-settings-help">{rows.length === 0 ? pt.noThreadsInBb : pt.noMatchingThreads}</p> : (
      <ul className="pool-settings-picks" aria-label={pt.threadsListAria}>
        {visible.map(row => (
          <li key={row.id}>
            <label className="pool-settings-toggle">
              <input type="checkbox" checked={chosen.includes(row.id)} disabled={full && !chosen.includes(row.id)}
                onChange={event => apply(event.target.checked ? [...chosen, row.id] : chosen.filter(id => id !== row.id))} />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {row.title}{row.conductor ? <span className="text-muted-foreground">{pt.conductorBadge}</span> : null}
                {row.details ? <span className="pool-settings-help block">{row.details}</span> : null}
                {row.warning ? <span className="pool-settings-help block">{row.warning}</span> : null}
              </span>
            </label>
          </li>
        ))}
      </ul>
    )}
    {others > SHOWN ? <p className="pool-settings-help">{pt.shownOfUnselected(SHOWN, others)}</p> : null}
    {full ? <p className="pool-settings-help">{pt.limitReached}</p> : null}
    {rows.some(row => row.unavailable && chosen.includes(row.id))
      ? <p className="pool-settings-help">{pt.unavailableStaySelected}</p> : null}
  </>;
}
