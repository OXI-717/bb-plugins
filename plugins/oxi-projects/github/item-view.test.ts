import {afterEach, expect, it, vi} from 'vitest';
import {githubRead} from './http';
import {readApi} from './upstream-read';

afterEach(() => {vi.restoreAllMocks();});

const page = (nodes: unknown[], next: string | null = null) => ({nodes, pageInfo: {hasNextPage: next !== null, endCursor: next}});
const note = (body: string) => ({author: {login: 'example-user'}, body, createdAt: '2026-10-15T10:00:00Z'});
const item = (comments: unknown, extra = {}) => ({
  number: 7, title: 'Task', body: 'Text', state: 'OPEN', url: 'https://github.com/example/project/issues/7',
  createdAt: '2026-10-14T10:00:00Z', updatedAt: '2026-10-15T10:00:00Z', author: {login: 'example-user', id: 'U_1'},
  labels: {nodes: [{name: 'bug'}]}, assignees: {nodes: [{login: 'example-user'}]}, comments, ...extra,
});
const answer = (value: unknown) => JSON.stringify({data: {repository: {item: value}}});
const target = {repo: 'example/project', number: 7};
const cursors = (args: string[]) => args.filter(arg => /^(comments|reviews|checks)=/.test(arg));

it('reads an issue with every page of comments by requests that need no process', async () => {
  const gh = vi.fn<(args: string[], timeout?: number) => Promise<string>>()
    .mockResolvedValueOnce(answer(item(page([note('one')], 'next'))))
    .mockResolvedValueOnce(answer(item(page([note('two')]))));
  const {issue} = await readApi(gh).getIssue(target);
  expect(issue).toMatchObject({...target, title: 'Task', state: 'OPEN', author: 'example-user', labels: ['bug'], assignees: ['example-user']});
  expect(issue.comments.map(comment => comment.body)).toEqual(['one', 'two']);
  expect(gh.mock.calls.map(([args]) => cursors(args))).toEqual([[], ['comments=next']]);
  expect(gh.mock.calls.every(([args]) => githubRead(args))).toBe(true);
});

it('marks apps the way the GitHub CLI does and accepts a deleted author', async () => {
  const author = async (value: unknown) => (await readApi(async () => answer(item(page([]), {author: value}))).getIssue(target)).issue.author;
  expect(await author({login: 'example-bot'})).toBe('app/example-bot');
  expect(await author(null)).toBe('');
});

it('reads a pull request and pages its comments, reviews and checks independently', async () => {
  const pull = (comments: unknown, reviews: unknown, contexts: unknown) => item(comments, {
    isDraft: true, baseRefName: 'main', headRefName: 'topic', additions: 1, deletions: 2, changedFiles: 3, reviewDecision: null,
    mergeStateStatus: 'CLEAN', reviews, commits: {nodes: [{commit: {statusCheckRollup: {contexts}}}]},
    reviewRequests: {nodes: [{requestedReviewer: {login: 'example-user'}}, {requestedReviewer: {name: 'Team', slug: 'team'}}, {requestedReviewer: null}]},
  });
  const review = {author: {login: 'example-user'}, state: 'APPROVED', body: 'Good', submittedAt: '2026-10-15T10:00:00Z'};
  const check = (name: string, status: string, conclusion: string | null) => ({__typename: 'CheckRun', name, status, conclusion, detailsUrl: 'https://example.invalid'});
  const views = [
    pull(page([note('one')]), page([review]), page([check('a', 'COMPLETED', 'SUCCESS'), check('b', 'REQUESTED', null)], 'more')),
    pull(page([note('one')]), page([review]), page([{__typename: 'StatusContext', context: 'c', state: 'FAILURE', targetUrl: 'https://example.invalid'}])),
  ];
  const gh = vi.fn(async (args: string[]) => args[1] === 'graphql' ? answer(views.shift()) : '[[]]');
  const {pull: result} = await readApi(gh).getPull(target);
  expect(result).toMatchObject({state: 'DRAFT', reviewDecision: '', reviewRequests: ['example-user', 'Team'], changedFiles: 3});
  expect(result.comments).toHaveLength(1);
  expect(result.reviews).toHaveLength(1);
  expect(result.checks.map(entry => [entry.name, entry.status])).toEqual([['a', 'success'], ['b', 'pending'], ['c', 'failure']]);
  expect(gh.mock.calls.every(([args]) => githubRead(args))).toBe(true);
});

it('fails instead of returning a partial item', async () => {
  await expect(readApi(async () => answer(null)).getIssue(target)).rejects.toThrow('GitHub');
  const gh = vi.fn(async () => answer(item(page([note('one')], 'same'))));
  await expect(readApi(gh).getIssue(target)).rejects.toThrow('GitHub');
  expect(gh).toHaveBeenCalledTimes(2);
});

it('limits the size of an item across all its pages', async () => {
  const size = Buffer.byteLength;
  vi.spyOn(Buffer, 'byteLength').mockImplementation((value, encoding) =>
    typeof value === 'string' && value.startsWith('{"data"') ? 40 * 1024 * 1024 : size(value, encoding));
  let pages = 0;
  const gh = vi.fn(async () => answer(item(page([note('one')], `next-${++pages}`))));
  await expect(readApi(gh).getIssue(target)).rejects.toMatchObject({kind: 'response_too_large'});
  expect(gh).toHaveBeenCalledTimes(2);
});
