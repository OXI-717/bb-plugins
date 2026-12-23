import { afterEach, expect, it, vi } from 'vitest';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { setupWorkspace } from '../workspace-server';
import { createGithubAdapter } from '../sources/github';
import { createJiraAdapter } from '../sources/jira';
import { createLinearAdapter } from '../sources/linear';

const cli = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFile: cli }));
vi.mock('../sources/github', async importOriginal => ({
  ...await importOriginal<typeof import('../sources/github')>(),
  resolveGhPath: async () => 'fixture-gh'
}));

afterEach(() => {
  vi.unstubAllGlobals();
  cli.mockReset();
});

const pageInfo = { hasNextPage: false, endCursor: null };
const emptyPage = JSON.stringify({ data: { repository: { issues: { nodes: [], pageInfo } } } });

async function fixture() {
  const projects = Array.from({ length: 3 }, (_, i) => ({
    id: 'group' + i, bbProjectId: 'project' + i, name: 'Group ' + i,
    repositories: Array.from({ length: 8 }, (_, j) => ({
      repo: 'example/r' + i + '-' + j, account: 'account' + i
    }))
  }));
  const { bb, harness } = createFakePluginHost({
    pluginId: 'oxi-projects', settings: { projects: JSON.stringify(projects) }
  });
  await bb.storage.kv.set('catalog-migrated-v1', true);
  const workspace = await setupWorkspace(bb);
  const adapters = projects.map(({ bbProjectId: id }) =>
    createGithubAdapter(workspace.scopedGithub(id), true, id)
  );
  return { adapters, harness };
}

it('bounds concurrent CLI work across project syncs and still reads every repository', async () => {
  const { adapters, harness } = await fixture();
  let active = 0, peak = 0;
  const reads: string[] = [];
  cli.mockImplementation((_file, args, options, done) => {
    peak = Math.max(peak, ++active);
    const auth = args[0] === 'auth';
    if (!auth) reads.push(options.env.GH_TOKEN + ':' + args.find((s: string) => s.startsWith('name=')));
    setImmediate(() => {
      active--;
      done(null, auth ? args.at(-1) : emptyPage, '');
    });
  });
  // The headers are available immediately, but the body needs another
  // event loop turn. Measure pressure on that turn without wall-clock sleeps.
  const atDelivery: number[] = [];
  const fetch = vi.fn(async (url: string) => {
    const payload = new URL(url).hostname === 'example.atlassian.net'
      ? { issues: [] }
      : { data: { issues: { nodes: [], pageInfo } } };
    return new Response(new ReadableStream({
      start(stream) {
        setImmediate(() => {
          atDelivery.push(cli.mock.calls.length);
          stream.enqueue(new TextEncoder().encode(JSON.stringify(payload)));
          stream.close();
        });
      }
    }));
  });
  vi.stubGlobal('fetch', fetch);
  const jira = createJiraAdapter({
    enabled: true, baseUrl: 'https://example.atlassian.net', cloudId: '',
    email: 'test@example.invalid', apiToken: 'fixture', jql: 'project = TEST'
  });
  const linear = createLinearAdapter({ enabled: true, teamKey: 'TEAM', apiKey: 'fixture' });
  try {
    await Promise.all([...adapters, jira, linear].map(source => source.list({ refresh: false })));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(reads.sort()).toEqual(adapters.flatMap((_, i) =>
      Array.from({ length: 8 }, (_, j) => 'account' + i + ':name=r' + i + '-' + j)
    ));
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
    expect(atDelivery).toHaveLength(2);
    expect(Math.max(...atDelivery)).toBeLessThanOrEqual(4);
  } finally {
    await harness.dispose();
  }
});

it('drains queued scans after a failed read without returning a partial project', async () => {
  const { adapters, harness } = await fixture();
  let requests = 0;
  cli.mockImplementation((_file, args, _options, done) => {
    const auth = args[0] === 'auth';
    const fail = !auth && ++requests === 1;
    setImmediate(() => done(fail ? { code: 1 } : null, auth ? args.at(-1) : emptyPage, ''));
  });
  try {
    const results = await Promise.allSettled(adapters.map(source => source.list()));
    expect(results.map(r => r.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
    expect(requests).toBe(24);
  } finally {
    await harness.dispose();
  }
});

it('cancels waiting reads on disposal without launching their CLI commands', async () => {
  const { adapters, harness } = await fixture();
  const started = Promise.withResolvers<void>();
  cli.mockImplementation((_file, _args, options, done) => {
    options.signal.addEventListener('abort', () => done({ code: 'ABORT_ERR' }, '', ''));
    started.resolve();
  });
  const result = Promise.allSettled(adapters.map(source => source.list()));
  await started.promise;
  await harness.dispose();
  expect((await result).every(r => r.status === 'rejected')).toBe(true);
  expect(cli).toHaveBeenCalledTimes(1);
});
