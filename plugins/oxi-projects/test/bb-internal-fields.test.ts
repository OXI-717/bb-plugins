import assert from 'node:assert/strict';
import { test } from 'node:test';
import { githubItem, startServer } from './fake-bb.ts';

const linearIssue = {
  id: 'linear-1',
  identifier: 'DEMO-1',
  title: 'Linear task',
  description: null,
  url: 'https://linear.app/demo/issue/DEMO-1',
  priorityLabel: '',
  updatedAt: '2026-12-01T00:00:00.000Z',
  state: { id: 'state-1', name: 'Todo', type: 'unstarted' },
  assignee: null,
  team: { key: 'DEMO', name: 'Demo' },
  project: null,
  labels: { nodes: [] }
};
const jiraIssue = {
  id: '1',
  key: 'COM-1',
  fields: {
    summary: 'Jira task',
    description: null,
    updated: '2026-12-01T00:00:00.000Z',
    status: { id: '1', name: 'To Do', statusCategory: { key: 'new' } },
    priority: null,
    assignee: null,
    project: { key: 'COM', name: 'Demo' },
    labels: []
  }
};

async function fakeTrackers(input: string | URL | Request) {
  const { hostname } = new URL(input instanceof Request ? input.url : input);
  if (hostname === 'api.linear.app') {
    const issues = {
      nodes: [linearIssue],
      pageInfo: { hasNextPage: false, endCursor: null }
    };
    return Response.json({ data: { issues } });
  }
  if (hostname === 'demo.atlassian.net') {
    return Response.json({ issues: [jiraIssue] });
  }
  throw new Error(`Unexpected request to ${hostname}`);
}

test('tasks of every source are read without touching internal BB fields', async t => {
  t.mock.method(globalThis, 'fetch', fakeTrackers);
  const { rpc, cli, internalReads, dispose } = await startServer({
    catalog: [{ id: 'e1', bbProjectId: 'proj_a', repos: ['o/r'] }],
    githubList: () => [{ ...githubItem('o/r#1'), account: 'work' }]
  });
  try {
    await rpc.saveProjectSource({
      projectId: 'proj_a',
      source: 'linear',
      teamKey: 'DEMO',
      credential: { operation: 'set', value: 'linear-key' }
    });
    await rpc.saveProjectSource({
      projectId: 'proj_a',
      source: 'jira',
      baseUrl: 'https://demo.atlassian.net',
      cloudId: '',
      email: 'person@example.com',
      jql: 'project = COM',
      credential: { operation: 'set', value: 'jira-token' }
    });
    for (const source of ['github', 'linear', 'jira']) {
      await rpc.refresh({ projectId: 'proj_a', source });
      const { items } = (await rpc.listItems({
        projectId: 'proj_a',
        source,
        limit: 10
      })) as { items: { source: string }[] };
      assert.deepEqual(items.map(item => item.source), [source]);
    }
    const listed = await cli(['list', '--project', 'proj_a', '--json']);
    assert.equal(listed.exitCode, 0, listed.stderr);
    for (const key of ['o/r#1', 'DEMO-1', 'COM-1']) {
      assert.ok(listed.stdout.includes(key), key);
    }
    assert.deepEqual(internalReads, []);
  } finally {
    await dispose();
  }
});
