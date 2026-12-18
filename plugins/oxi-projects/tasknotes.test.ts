import {resolve} from 'node:path';
import {it, expect, vi} from 'vitest';
import {notesContract, notesHostContract} from './tasknotes-contract';

vi.mock('node:child_process', () => ({execFile: vi.fn()}));
import {execFile} from 'node:child_process';
import {listNotes, readNote, safeNotePath} from './tasknotes-host';
const c = {
  id: 'n',
  label: 'Notes',
  kind: 'tasknotes' as const,
  hostId: 'h',
  vaultPath: resolve('demo-vault'),
  executable: resolve('demo-cli'),
  projectName: 'Project',
  folders: ['_PROJECTS/Project/tasks'],
  tags: ['chosen'],
};
const row = {
  path: '_PROJECTS/Project/tasks/demo.md',
  title: 'Demo',
  status: 'open',
  tags: ['chosen'],
  source_meetings: ['Alpha', 'Beta'],
  direction: 'owed_by_me',
  scheduled: '2030-01-01',
  due: '2030-02-02',
};
function respond(list: unknown, show: unknown = row) {
  vi.mocked(execFile)
    .mockClear()
    .mockImplementation(((
      _file: string,
      args: string[],
      _opts: unknown,
      callback: (error: null, data: string, stderr: string) => void,
    ) => callback(null, JSON.stringify(args[0] === 'list' ? list : show), '')) as any);
}
it('filters archived status from a legacy list even with a false archive flag', async () => {
  respond([{...row, status: '  ArChIvEd  ', archived: false}]);
  expect(await listNotes(c, new AbortController().signal)).toEqual([]);
});
it('rejects archived status on show after an active list result', async () => {
  respond([row], {...row, status: ' ARCHIVED ', archived: false});
  await expect(readNote(c, row.path, new AbortController().signal)).rejects.toThrow('не относится');
  expect(execFile).toHaveBeenCalledTimes(2);
});
it('projects only a count across both RPC boundaries in one call', async () => {
  respond({
    tasks: [
      {...row, archived: 'false', attribution_confident: 'false'},
      {...row, path: c.folders[0] + '/Archive/demo.md'},
      {...row, archived: 'true'},
      {...row, archived: true},
    ],
    skipped: [{path: 'Other/private.md', error: 'invalid_frontmatter'}],
  });
  const result = notesContract.notesList.output.parse(
    notesHostContract.list.output.parse(await listNotes(c, new AbortController().signal)),
  );
  expect(result).toMatchObject({tasks: [{...row, attribution_confident: false}], skipped: 1});
  expect(JSON.stringify(result)).not.toContain('private');
  expect(execFile).toHaveBeenCalledTimes(1);
});
it.each([
  {path: c.folders[0] + '/another.md'},
  {tags: []},
  {archived: 'true'},
  {projects: ['[[_PROJECTS/Other]]']},
])('checks show scope %j', async (change) => {
  respond([row], {...row, ...change});
  await expect(readNote(c, row.path, new AbortController().signal)).rejects.toThrow();
});
it('filters notes to the configured folder/tags and confines reads to project membership', async () => {
  vi.mocked(execFile).mockImplementation(((
    _file: string,
    args: string[],
    _opts: unknown,
    callback: (error: null, data: string, stderr: string) => void,
  ) =>
    callback(
      null,
      JSON.stringify([
        {path: '_PROJECTS/Project/tasks/a.md', title: 'A', status: 'open', tags: ['chosen']},
        {path: '_PROJECTS/Other/tasks/b.md', title: 'B', status: 'open', tags: ['chosen']},
      ]),
      '',
    )) as any);
  const signal = new AbortController().signal;
  expect(await listNotes(c, signal)).toMatchObject([{title: 'A'}]);
  await expect(readNote(c, '_PROJECTS/Other/tasks/b.md', signal)).rejects.toThrow('не относится');
  expect(vi.mocked(execFile).mock.calls.every((call) => !(call[1] as string[]).includes('show'))).toBe(true);
});
it('rejects absolute and traversal note paths', () => {
  expect(safeNotePath('../a.md')).toBe(false);
  expect(safeNotePath(resolve('demo-vault', 'a.md'))).toBe(false);
  expect(safeNotePath('tasks/a.md')).toBe(true);
});
it.each([false, 'false', 'unknown', null, true, 'true'])(
  'normalizes confidence without guessing: %j',
  async (raw) => {
    const fields = {
      ...row,
      attribution_confident: raw,
      team_action: ['publish'],
      meeting_link: '[[Agenda]]',
      verified_ticket: 'DEMO-1',
      conductor_role: 'observer',
      related_thread: 'example',
      source_meeting: 'Alpha',
    };
    respond({tasks: [fields], skipped: []}, fields);
    const expected = {
      ...fields,
      attribution_confident: raw === 'unknown' ? null : raw === 'false' ? false : raw === 'true' ? true : raw,
    };
    const signal = new AbortController().signal;
    expect(await listNotes(c, signal)).toMatchObject({tasks: [expected]});
    expect(await readNote(c, row.path, signal)).toMatchObject(expected);
  },
);
it.each([
  ['false', false],
  [null, null],
  ['prepare report', 'prepare report'],
  [true, true],
])('retains task action %j', async (raw, expected) => {
  respond([{...row, team_action: raw, scheduled: null, due: ''}]);
  expect(await listNotes(c, new AbortController().signal)).toMatchObject([
    {team_action: expected, scheduled: null, due: ''},
  ]);
});
