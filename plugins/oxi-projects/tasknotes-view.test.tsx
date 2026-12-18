// @vitest-environment jsdom
import React from 'react';
import {it, expect, vi} from 'vitest';
import {act, cleanup, render, screen, fireEvent, within} from '@testing-library/react';
import {afterEach} from 'vitest';
afterEach(() => {
  cleanup();
  rpc.call.mockReset();
});
const props = {projectId: 'demo', connections: [{id: 'notes', label: 'Notes'}]};
const base = {
  title: 'Review',
  path: 'review.md',
  status: 'open',
  tags: [],
  source_meeting: 'Alpha',
  source_meetings: ['Alpha', 'Beta'],
  meeting_link: '[[Agenda]]',
  verified_ticket: 'DEMO-1',
  related_thread: 'example',
  conductor_role: 'observer',
  scheduled: '2030-01-01',
  due: '2030-02-02',
};
it('groups shared meetings by responsibility and keeps list context on sparse reads', async () => {
  const tasks = [
    {direction: 'owed_by_me', attribution_confident: true},
    {direction: 'waiting_on', attribution_confident: true},
    {direction: 'uncertain', attribution_confident: false, tags: ['team_action']},
    {direction: 'owed_by_me', attribution_confident: false},
    {},
    {team_action: ['publish', 'check']},
    {direction: 'waiting_on'},
  ].map((fields, index) => ({...base, ...fields, path: index + '.md'}));
  rpc.call.mockResolvedValueOnce({tasks, skipped: 2}).mockResolvedValueOnce({path: '0.md', details: 'Body'});
  render(<TaskNotesView {...props} />);
  await screen.findByText(/Пропущено: 2/);
  expect(screen.getAllByRole('heading').map((el) => el.textContent)).toEqual([
    'Свои действия · 1',
    'Ожидания · 1',
    'Командные вопросы · 2',
    'Уточнения · 2',
    'Без разметки · 1',
  ]);
  const first = screen.getAllByRole('button', {name: /Review/})[0];
  fireEvent.click(first);
  const detail = await screen.findByRole('article');
  for (const field of [
    'Alpha',
    'Beta',
    '[[Agenda]]',
    'DEMO-1',
    'example',
    'observer',
    '2030-01-01',
    '2030-02-02',
  ]) {
    expect(first.textContent).toContain(field);
    expect(detail.textContent).toContain(field);
  }
});
it('isolates late reads even when projects reuse paths', async () => {
  const late = Promise.withResolvers<unknown>();
  rpc.call
    .mockResolvedValueOnce([base])
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce([base])
    .mockResolvedValueOnce({...base, details: 'Current'});
  const view = render(<TaskNotesView {...props} />);
  fireEvent.click(await screen.findByRole('button', {name: /Review/}));
  view.rerender(<TaskNotesView {...props} projectId="other" />);
  fireEvent.click(await screen.findByRole('button', {name: /Review/}));
  await screen.findByText('Current');
  await act(async () => late.resolve({...base, details: 'Old'}));
  expect(screen.queryByText('Old')).toBeNull();
  expect(rpc.call.mock.calls.filter(([method]) => method === 'notesRead').at(-1)?.[1].projectId).toBe(
    'other',
  );
});
it('reports skips even for an empty list', async () => {
  rpc.call.mockResolvedValueOnce({tasks: [], skipped: 3});
  render(<TaskNotesView {...props} />);
  await screen.findByText(/Пропущено: 3/);
});
const {rpc} = vi.hoisted(() => ({rpc: {call: vi.fn()}}));
vi.mock('@get-bb/plugin-sdk/app', () => ({
  useRpc: () => rpc,
  Markdown: ({content}: any) => <div>{content}</div>,
}));
vi.mock('./work-actions', () => ({WorkActions: () => <button>Подготовить тред</button>}));
import {TaskNotesView} from './tasknotes-view';
it('opens details inside the clicked card before subsequent tasks, with local loading and collapse', async () => {
  const rows = Array.from({length: 100}, (_, i) => ({
    path: `task-${i}.md`,
    title: `Задача ${i}`,
    status: 'open',
    tags: [],
  }));
  rpc.call.mockImplementation(async (method: string, input: any) =>
    method === 'notesList'
      ? rows
      : {...rows.find((n) => n.path === input.path), details: `Описание ${input.path}`},
  );
  render(<TaskNotesView projectId="p" connections={[{id: 'notes', label: 'Заметки'}]} />);
  const first = (await screen.findByText('Задача 0')).closest('button')!;
  const second = screen.getByText('Задача 1').closest('button')!;
  fireEvent.click(first);
  expect(within(first.closest('section')!).getByRole('status').textContent).toContain('Загружаем');
  const detail = await screen.findByRole('article', {name: 'Подробности: Задача 0'});
  expect(first.closest('section')!.contains(detail)).toBe(true);
  expect(detail.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(second);
  await screen.findByRole('article', {name: 'Подробности: Задача 1'});
  expect(screen.queryByText('Описание task-0.md')).toBeNull();
  fireEvent.click(second);
  expect(screen.queryByRole('article')).toBeNull();
});
it('ignores a previous card resolving after the current one', async () => {
  const late = Promise.withResolvers<unknown>();
  const second = {...base, path: 'second.md', title: 'Second'};
  rpc.call
    .mockResolvedValueOnce([base, second])
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce({...second, details: 'Current'});
  render(<TaskNotesView {...props} />);
  fireEvent.click(await screen.findByText('Review'));
  fireEvent.click(screen.getByText('Second'));
  await screen.findByText('Current');
  await act(async () => late.resolve({...base, details: 'Old'}));
  expect(screen.getByText('Current')).toBeTruthy();
  expect(screen.queryByText('Old')).toBeNull();
});
