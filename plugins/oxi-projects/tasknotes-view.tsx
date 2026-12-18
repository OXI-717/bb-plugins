import {useEffect, useState} from 'react';
import {useRpc, Markdown} from '@get-bb/plugin-sdk/app';
import type {notesContract, Note} from './tasknotes-contract';
import {WorkActions} from './work-actions';
import {Button} from './components/ui/button';

const groups = ['Свои действия', 'Ожидания', 'Командные вопросы', 'Уточнения', 'Без разметки'] as const;
function group(row: Note) {
  const action = row.team_action;
  if (
    row.tags.includes('team_action') ||
    action === true ||
    (typeof action === 'string' && action.trim()) ||
    (Array.isArray(action) && action.some((item) => item.trim()))
  )
    return groups[2];
  if (row.attribution_confident === true) {
    if (row.direction === 'owed_by_me') return groups[0];
    if (row.direction === 'waiting_on') return groups[1];
  }
  return row.direction || row.attribution_confident === false ? groups[3] : groups[4];
}

function Metadata({row}: {row: Note}) {
  const meetings = [...new Set([row.source_meeting, ...(row.source_meetings ?? [])].filter(Boolean))];
  const action = row.team_action;
  const fields = [
    ['Встречи', meetings.join(', ')],
    ['Ссылка на встречу', row.meeting_link],
    [
      'Направление',
      row.direction === 'owed_by_me'
        ? 'от меня'
        : row.direction === 'waiting_on'
          ? 'жду ответа'
          : row.direction === 'uncertain'
            ? 'неясно'
            : row.direction,
    ],
    [
      'Атрибуция',
      row.attribution_confident === true
        ? 'подтверждена'
        : row.attribution_confident === false
          ? 'не подтверждена'
          : row.direction
            ? 'неизвестна'
            : null,
    ],
    [
      'Командное действие',
      Array.isArray(action)
        ? action.join(', ')
        : typeof action === 'boolean'
          ? action
            ? 'да'
            : 'нет'
          : action,
    ],
    ['Запланировано', row.scheduled],
    ['Срок', row.due],
    ['Проверенный тикет', row.verified_ticket],
    ['Роль дирижёра', row.conductor_role],
    ['Связанный тред', row.related_thread],
  ].filter(([, value]) => value);
  return fields.length ? (
    <span className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
      {fields.map(([label, value]) => (
        <span key={label}>
          <span className="text-muted-foreground">{label}: </span>
          {value}
        </span>
      ))}
    </span>
  ) : null;
}

type Props = {projectId: string; connections: {id: string; label: string}[]};
export function TaskNotesView(props: Props) {
  return (
    <Notes key={JSON.stringify([props.projectId, props.connections.map((item) => item.id)])} {...props} />
  );
}
function Notes({projectId, connections}: Props) {
  const [connection, setConnection] = useState(connections[0]?.id ?? '');
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState('');
  if (!connection) return <p>TaskNotes не подключён.</p>;
  return (
    <div className="p-4 space-y-3 [overflow-wrap:anywhere]">
      <div className="flex gap-2">
        <select
          className="min-w-0 bg-background"
          aria-label="Хранилище TaskNotes"
          value={connection}
          onChange={(event) => setConnection(event.target.value)}
        >
          {connections.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </select>
        <Button variant="outline" onClick={() => setRevision((current) => current + 1)}>
          Обновить
        </Button>
      </div>
      <input
        aria-label="Поиск TaskNotes"
        className="w-full rounded border border-border bg-background p-2"
        placeholder="Поиск по задачам, статусам и тегам"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <Listing
        key={JSON.stringify([connection, revision])}
        projectId={projectId}
        connectionId={connection}
        query={query}
      />
    </div>
  );
}

type Scope = {projectId: string; connectionId: string};
function Listing({projectId, connectionId, query}: Scope & {query: string}) {
  const rpc = useRpc<typeof notesContract>();
  const [listing, setListing] = useState<{tasks: Note[]; skipped: number} | null>(null);
  const [error, setError] = useState(false);
  const [selected, setSelected] = useState('');
  useEffect(() => {
    let live = true;
    rpc.call('notesList', {projectId, connectionId}).then(
      (result) => {
        if (live) setListing(Array.isArray(result) ? {tasks: result, skipped: 0} : result);
      },
      () => {
        if (live) setError(true);
      },
    );
    return () => {
      live = false;
    };
  }, [rpc, projectId, connectionId]);
  if (error) return <p role="alert">Не удалось загрузить задачи TaskNotes.</p>;
  if (!listing) return <p role="status">Загружаем локальные задачи…</p>;
  const visible = listing.tasks.filter((row) =>
    [row.title, row.status, ...row.tags].join(' ').toLowerCase().includes(query.toLowerCase()),
  );
  return (
    <>
      {listing.skipped > 0 && <p role="status">Пропущено: {listing.skipped}. Список неполный.</p>}
      {!visible.length && (
        <p>
          {listing.tasks.length
            ? 'Ничего не найдено.'
            : listing.skipped
              ? 'Нет доступных задач.'
              : 'В этом подключении локальных задач нет.'}
        </p>
      )}
      {groups.map((name) => {
        const rows = visible.filter((row) => group(row) === name);
        return rows.length ? (
          <div key={name} className="space-y-1">
            <h3 className="font-medium">
              {name} · {rows.length}
            </h3>
            {rows.map((row) => (
              <section key={row.path} className="rounded border border-border">
                <button
                  aria-expanded={selected === row.path}
                  onClick={() => setSelected((current) => (current === row.path ? '' : row.path))}
                  className="block w-full p-3 text-left space-y-1 hover:bg-muted"
                >
                  <span>{row.title}</span>
                  <span className="block text-xs text-muted-foreground">
                    {[row.status, row.priority, ...row.tags].filter(Boolean).join(' · ')}
                  </span>
                  <Metadata row={row} />
                  <span className="block text-xs text-muted-foreground">
                    {selected === row.path ? 'Свернуть' : 'Открыть описание'}
                  </span>
                </button>
                {selected === row.path && (
                  <Detail projectId={projectId} connectionId={connectionId} row={row} />
                )}
              </section>
            ))}
          </div>
        ) : null;
      })}
    </>
  );
}

function Detail({projectId, connectionId, row}: Scope & {row: Note}) {
  const rpc = useRpc<typeof notesContract>();
  const [value, setValue] = useState<Note | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let live = true;
    rpc.call('notesRead', {projectId, connectionId, path: row.path}).then(
      (result) => {
        if (!live) return;
        if (result.path !== row.path) setError(true);
        else setValue(result);
      },
      () => {
        if (live) setError(true);
      },
    );
    return () => {
      live = false;
    };
  }, [rpc, projectId, connectionId, row.path]);
  return (
    <div className="border-t border-border p-3 space-y-3">
      {error ? (
        <p role="alert">Не удалось открыть задачу.</p>
      ) : value ? (
        <article aria-label={`Подробности: ${row.title}`} className="space-y-3">
          <Metadata row={{...row, ...value}} />
          <Markdown content={value.details || 'Описание отсутствует.'} />
          <WorkActions
            reference={{
              projectId,
              source: 'tasknotes',
              kind: 'issue',
              locator: JSON.stringify([connectionId, value.path]),
            }}
          />
          <p className="text-xs text-muted-foreground">{value.path}</p>
        </article>
      ) : (
        <p role="status">Загружаем описание…</p>
      )}
    </div>
  );
}
