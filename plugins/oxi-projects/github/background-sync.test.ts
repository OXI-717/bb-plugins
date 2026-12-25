import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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

beforeEach(() => {
  for (const name of ['HTTPS_PROXY', 'https_proxy']) vi.stubEnv(name, '');
  cli.mockImplementation((_file, args, _options, done) => {
    setImmediate(() => done(null, args[0] === 'auth' ? args.at(-1) : JSON.stringify(emptyPage), ''));
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  cli.mockReset();
});

const pageInfo = { hasNextPage: false, endCursor: null };
const emptyPage = { data: { repository: { issues: { nodes: [], pageInfo } } } };
const GITHUB = 'https://api.github.com/graphql';
const turn = () => new Promise(resolve => setImmediate(resolve));
/** `<token>:<repository>`; the CLI above answers with the account name as its token. */
const reader = (init: RequestInit) =>
  new Headers(init.headers).get('authorization')!.replace('Bearer ', '') +
  ':' + JSON.parse(String(init.body)).variables.name;

async function fixture(size = 8, stop?: AbortSignal) {
  const projects = Array.from({ length: 3 }, (_, i) => ({
    id: 'group' + i, bbProjectId: 'project' + i, name: 'Group ' + i,
    repositories: Array.from({ length: size }, (_, j) => ({
      repo: 'example/r' + i + '-' + j, account: 'account' + i
    }))
  }));
  const { bb, harness } = createFakePluginHost({
    pluginId: 'oxi-projects', settings: { projects: JSON.stringify(projects) }
  });
  await bb.storage.kv.set('catalog-migrated-v1', true);
  const workspace = await setupWorkspace(bb);
  const adapters = projects.map(({ bbProjectId: id }) =>
    createGithubAdapter(workspace.scopedGithub(id, stop), true, id)
  );
  return { adapters, harness };
}

it('bounds concurrent requests across project syncs and still reads every repository', async () => {
  const { adapters, harness } = await fixture();
  let active = 0, peak = 0;
  const reads: string[] = [];
  // The headers are available immediately, but the body needs another
  // event loop turn. Measure pressure on that turn without wall-clock sleeps.
  const atDelivery: number[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (url === GITHUB) {
      peak = Math.max(peak, ++active);
      reads.push(reader(init));
      await turn();
      active--;
      return Response.json(emptyPage);
    }
    const payload = new URL(url).hostname === 'example.atlassian.net'
      ? { issues: [] }
      : { data: { issues: { nodes: [], pageInfo } } };
    return new Response(new ReadableStream({
      start(stream) {
        setImmediate(() => {
          atDelivery.push(reads.length);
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
    expect(reads.sort()).toEqual(adapters.flatMap((_, i) =>
      Array.from({ length: 8 }, (_, j) => 'account' + i + ':r' + i + '-' + j)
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
  vi.stubGlobal('fetch', async () => {
    const fail = ++requests === 1;
    await turn();
    return fail ? new Response('', { status: 422 }) : Response.json(emptyPage);
  });
  try {
    const results = await Promise.allSettled(adapters.map(source => source.list()));
    expect(results.map(r => r.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
    expect(requests).toBe(24);
  } finally {
    await harness.dispose();
  }
});

it('syncs a hundred repositories without starting a process for each of them', async () => {
  const { adapters, harness } = await fixture(34);
  const fetch = vi.fn(async () => Response.json(emptyPage));
  vi.stubGlobal('fetch', fetch);
  try {
    await Promise.all(adapters.map(source => source.list()));
    await Promise.all(adapters.map(source => source.list()));
    expect(fetch).toHaveBeenCalledTimes(2 * 3 * 34);
    // One login for each of the three accounts.
    expect(cli.mock.calls.map(call => call[1].join(' ')).sort()).toEqual(
      [0, 1, 2].map(i => 'auth token --hostname github.com --user account' + i)
    );
  } finally {
    await harness.dispose();
  }
});

it.each(['disposal', 'the stop signal of the service'])('cancels running and waiting reads on %s', async cause => {
  const stop = new AbortController();
  const { adapters, harness } = await fixture(8, stop.signal);
  const started = Promise.withResolvers<void>();
  const fetch = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
    init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
    if (fetch.mock.calls.length === 4) started.resolve();
  }));
  vi.stubGlobal('fetch', fetch);
  const result = Promise.allSettled(adapters.map(source => source.list()));
  await started.promise;
  if (cause === 'disposal') await harness.dispose();
  else stop.abort();
  expect((await result).every(r => r.status === 'rejected')).toBe(true);
  await turn();
  expect(fetch).toHaveBeenCalledTimes(4);
  await harness.dispose();
});
