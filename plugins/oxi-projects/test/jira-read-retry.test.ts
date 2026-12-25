import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && specifier.endsWith('.js')) {
      const source = new URL(`${specifier.slice(0, -'.js'.length)}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(source))) return { shortCircuit: true, url: source.href };
    }
    return nextResolve(specifier, context);
  }
});

const { createJiraAdapter } = await import('../sources/jira.ts');
type Adapter = ReturnType<typeof createJiraAdapter>;
type Answer = () => Response;

const issue = (id: string) => ({ id, key: `DEMO-${id}`, fields: {
  summary: 'x', description: null, updated: '2026-09-25T00:00:00.000+0000',
  status: { id: '3', name: 'Open', statusCategory: { key: 'new' } }, priority: null, assignee: null,
  project: { key: 'DEMO', name: 'Example' }, labels: []
} });
const page = (id: string, nextPageToken?: string): Answer => () => Response.json({ issues: [issue(id)], nextPageToken });
const status = (code: number, headers?: Record<string, string>): Answer => () => new Response('', { status: code, headers });

async function calling(answers: Answer[], run: (adapter: Adapter) => Promise<unknown>) {
  const original = globalThis.fetch;
  const pageTokens: unknown[] = [];
  let error: Error | undefined;
  let value: unknown;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    const answer = answers[pageTokens.length];
    pageTokens.push(init?.body === undefined ? undefined : JSON.parse(String(init.body)).nextPageToken);
    assert.ok(answer, 'unexpected extra request');
    return answer();
  }) as typeof fetch;
  try {
    value = await run(createJiraAdapter({
      enabled: true, baseUrl: 'https://fixture.atlassian.net', cloudId: '', email: 'e@x', apiToken: 't', jql: 'project = DEMO'
    }));
  } catch (caught) {
    error = caught as Error;
  } finally {
    globalThis.fetch = original;
  }
  return { value, error, pageTokens };
}
const list = (answers: Answer[]) => calling(answers, adapter => adapter.list({ refresh: true }));

const temporary: Record<string, Answer> = {
  'network failure': () => { throw new TypeError('fetch failed'); },
  'unreadable response': () => new Response('', { status: 200 }),
  'HTTP 503': status(503)
};
for (const [name, failure] of Object.entries(temporary)) {
  test(`list repeats the same page after ${name}`, async () => {
    const { value, error, pageTokens } = await list([page('1', 'next'), failure, page('2')]);
    assert.equal(error, undefined);
    assert.deepEqual((value as Array<{ key: string }>).map(item => item.key), ['DEMO-1', 'DEMO-2']);
    assert.deepEqual(pageTokens, [undefined, 'next', 'next']);
  });
}

test('list stops after two repeats and keeps the reason', async () => {
  const { error, pageTokens } = await list([status(503), status(503), status(503)]);
  assert.match(error?.message ?? '', /HTTP 503/);
  assert.equal(pageTokens.length, 3);
});

const permanent: Record<string, Answer> = {
  'HTTP 401': status(401),
  'HTTP 429': status(429),
  'HTTP 503 with Retry-After': status(503, { 'retry-after': '60' })
};
for (const [name, answer] of Object.entries(permanent)) {
  test(`list does not repeat ${name}`, async () => {
    const { error, pageTokens } = await list([answer]);
    assert.match(error?.message ?? '', /HTTP \d+/);
    assert.equal(pageTokens.length, 1);
  });
}

test('other Jira requests are never repeated', async () => {
  const { error, pageTokens } = await calling([status(503)], adapter => adapter.statusOptions('1'));
  assert.match(error?.message ?? '', /HTTP 503/);
  assert.equal(pageTokens.length, 1);
});
