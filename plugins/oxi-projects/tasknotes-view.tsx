import {useEffect, useState} from 'react';
import {useRpc, Markdown} from '@get-bb/plugin-sdk/app';
import type {notesContract, Note} from './tasknotes-contract';
import {WorkActions} from './work-actions';
import {Button} from './components/ui/button';
import {useCopy} from './use-copy';

const groups = ['own', 'waiting', 'team', 'unclear', 'unmarked'] as const;
function group(row: Note) {
  const action = row.team_action;
  if (
    row.tags.includes('team_action') ||
    action === true ||
    (typeof action === 'string' && action.trim()) ||
    (Array.isArray(action) && action.some((item) => item.trim()))
  )
    return 'team';
  if (row.attribution_confident === true) {
    if (row.direction === 'owed_by_me') return 'own';
    if (row.direction === 'waiting_on') return 'waiting';
  }
  return row.direction || row.attribution_confident === false ? 'unclear' : 'unmarked';
}

function Metadata({row}: {row: Note}) {
  const texts = useCopy().notes, names = texts.fields;
  const meetings = [...new Set([row.source_meeting, ...(row.source_meetings ?? [])].filter(Boolean))];
  const action = row.team_action;
  const fields = [
    [names.meetings, meetings.join(', ')],
    [names.meetingLink, row.meeting_link],
    [
      names.direction,
      row.direction && Object.hasOwn(texts.directions, row.direction)
        ? texts.directions[row.direction as keyof typeof texts.directions]
        : row.direction,
    ],
    [
      names.attribution,
      row.attribution_confident === true
        ? texts.attributionConfirmed
        : row.attribution_confident === false
          ? texts.attributionUnconfirmed
          : row.direction
            ? texts.attributionUnknown
            : null,
    ],
    [
      names.teamAction,
      Array.isArray(action)
        ? action.join(', ')
        : typeof action === 'boolean'
          ? action
            ? texts.yes
            : texts.no
          : action,
    ],
    [names.scheduled, row.scheduled],
    [names.due, row.due],
    [names.ticket, row.verified_ticket],
    [names.conductor, row.conductor_role],
    [names.thread, row.related_thread],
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
  const t = useCopy(), texts = t.notes;
  const [connection, setConnection] = useState(connections[0]?.id ?? '');
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState('');
  if (!connection) return <p>{texts.notConnected}</p>;
  return (
    <div className="p-4 space-y-3 [overflow-wrap:anywhere]">
      <div className="flex gap-2">
        <select
          className="min-w-0 bg-background"
          aria-label={texts.vault}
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
          {t.common.refresh}
        </Button>
      </div>
      <input
        aria-label={texts.search}
        className="w-full rounded border border-border bg-background p-2"
        placeholder={texts.searchPlaceholder}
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
  const t = useCopy(), texts = t.notes;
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
  if (error) return <p role="alert">{texts.loadFailed}</p>;
  if (!listing) return <p role="status">{texts.loading}</p>;
  const visible = listing.tasks.filter((row) =>
    [row.title, row.status, ...row.tags].join(' ').toLowerCase().includes(query.toLowerCase()),
  );
  return (
    <>
      {listing.skipped > 0 && <p role="status">{texts.skipped(listing.skipped)}</p>}
      {!visible.length && (
        <p>
          {listing.tasks.length
            ? texts.nothingFound
            : listing.skipped
              ? texts.noneAvailable
              : texts.none}
        </p>
      )}
      {groups.map((name) => {
        const rows = visible.filter((row) => group(row) === name);
        return rows.length ? (
          <div key={name} className="space-y-1">
            <h3 className="font-medium">
              {texts.groups[name]} · {rows.length}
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
                    {selected === row.path ? t.common.collapse : texts.openDescription}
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
  const texts = useCopy().notes;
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
        <p role="alert">{texts.readFailed}</p>
      ) : value ? (
        <article aria-label={texts.details(row.title)} className="space-y-3">
          <Metadata row={{...row, ...value}} />
          <Markdown content={value.details || texts.noBody} />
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
        <p role="status">{texts.loadingDescription}</p>
      )}
    </div>
  );
}
