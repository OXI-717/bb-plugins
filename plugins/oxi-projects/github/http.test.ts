import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {accountClient, readRepositoryPages, type Runner} from './api';
import {GithubCliError} from './cli-failure';
import {fetchIgnoresProxy, githubHttpRunner, githubRead} from './http';

const LIST = ['api', 'repos/example/project/issues?state=all&per_page=100&page=1'];
const PAGES = ['api', '--paginate', '--slurp', 'repos/example/project/labels?per_page=100'];
const QUERY = ['api', 'graphql', '-f', 'query=query($name:String!){viewer{login}}', '-f', 'name=a=b\nc', '-F', 'number=7'];
const env = {GH_TOKEN: 'sample-token'};

const web = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const cli = vi.fn<Runner>();
let stop: AbortController;
let run: Runner;
beforeEach(() => {
  vi.stubGlobal('fetch', web);
  for (const name of ['HTTPS_PROXY', 'https_proxy']) vi.stubEnv(name, '');
  web.mockReset();
  cli.mockReset().mockResolvedValue('sample-first\n');
  stop = new AbortController();
  run = githubHttpRunner(cli, stop.signal);
});
afterEach(() => {vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs();});

const answer = (status: number, body: unknown, headers?: Record<string, string>) => async () => Response.json(body, {status, headers});
const dropped = async () => {throw Object.assign(new TypeError('fetch failed sample-token'), {cause: {code: 'ECONNRESET'}});};
const hanging = (_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
  init.signal!.addEventListener('abort', () => reject(init.signal!.reason), {once: true});
});
const sentTokens = () => web.mock.calls.map(([, init]) => new Headers(init.headers).get('authorization'));

it('reads REST and GraphQL without a process and keeps the token out of the address', async () => {
  web.mockImplementation(answer(200, [1]));
  expect(await run(LIST, env)).toBe('[1]');
  await run(QUERY, env);
  expect(cli).not.toHaveBeenCalled();
  expect(web.mock.calls.map(([url, init]) => [init.method, url, init.body])).toEqual([
    ['GET', 'https://api.github.com/repos/example/project/issues?state=all&per_page=100&page=1', undefined],
    ['POST', 'https://api.github.com/graphql', JSON.stringify({query: 'query($name:String!){viewer{login}}', variables: {name: 'a=b\nc', number: 7}})],
  ]);
  expect(sentTokens()).toEqual(['Bearer sample-token', 'Bearer sample-token']);
});

it.each([
  ['issue', 'close', '1', '-R', 'example/project'],
  ['api', '--method', 'POST', 'repos/example/project/issues', '--raw-field', 'title=x'],
  ['api', 'repos/example/project/issues', '-f', 'title=x'],
  ['api', 'graphql', '-f', 'query=mutation{change}'],
  ['api', 'repos/example/project/../../../user'],
  ['api', 'https://example.invalid/repos/example/project'],
  ['auth', 'status'],
])('leaves %j %j to the GitHub CLI', async (...args) => {
  expect(githubRead(args)).toBeNull();
  await run(args, env);
  expect(cli).toHaveBeenCalledOnce();
  expect(web).not.toHaveBeenCalled();
});

it('follows pages inside the GitHub API only', async () => {
  const next = (url: string) => ({link: `<${url}>; rel="next", <https://api.github.com/x>; rel="last"`});
  web.mockImplementationOnce(answer(200, [1], next('https://api.github.com/repositories/1/labels?page=2'))).mockImplementationOnce(answer(200, [2]));
  expect(await run(PAGES, env)).toBe('[[1],[2]]');
  web.mockClear().mockImplementation(answer(200, [1], next('https://example.invalid/labels?page=2')));
  await expect(run(PAGES, env)).rejects.toMatchObject({kind: 'unknown'});
  expect(web).toHaveBeenCalledOnce();
});

it.each([
  [401, {message: 'Bad credentials'}, {}, 'authentication'],
  [403, {message: 'Resource not accessible by integration'}, {}, 'forbidden'],
  [403, {message: 'API rate limit exceeded for user'}, {}, 'rate_limit'],
  [403, {message: 'Forbidden'}, {'x-ratelimit-remaining': '0'}, 'rate_limit'],
  [403, {message: 'Slow down'}, {'retry-after': '60'}, 'rate_limit'],
  [429, {}, {}, 'rate_limit'],
  [404, {message: 'Not Found'}, {}, 'not_found'],
  [422, {message: 'sample-token'}, {}, 'unknown'],
] as const)('reports HTTP %i %j %j as %s without a retry or the answer text', async (status, body, headers, kind) => {
  web.mockImplementation(answer(status, body, headers));
  const error = await run(LIST, env).then(() => null, e => e as GithubCliError);
  expect(error).toMatchObject({name: 'GithubCliError', kind});
  expect(error!.message).toBe(new GithubCliError(kind, {code: 1}, ' Этап: запрос API.').message);
  expect(web).toHaveBeenCalledOnce();
});

it.each([
  ['Could not resolve to a Repository with the name example/project', 'not_found'],
  ['Resource not accessible by personal access token', 'forbidden'],
  ['API rate limit exceeded', 'rate_limit'],
  ['Something else', 'unknown'],
])('does not accept partial GraphQL data: %s', async (message, kind) => {
  web.mockImplementation(answer(200, {data: {repository: null}, errors: [{message}]}));
  await expect(run(QUERY, env)).rejects.toMatchObject({kind});
});

it('repeats a REST read once after a network failure and never prints the cause', async () => {
  web.mockImplementationOnce(dropped).mockImplementationOnce(answer(200, []));
  expect(await run(LIST, env)).toBe('[]');
  web.mockClear().mockImplementation(dropped);
  const error = await run(LIST, env).then(() => null, e => e as GithubCliError);
  expect(error).toMatchObject({kind: 'network'});
  expect(error!.message).not.toContain('sample-token');
  expect(web).toHaveBeenCalledTimes(2);
  await expect(run(LIST, env, 20_000, {retryRead: false})).rejects.toMatchObject({kind: 'network'});
  await expect(run(QUERY, env)).rejects.toMatchObject({kind: 'network'});
  expect(web).toHaveBeenCalledTimes(4);
});

it('lets the page traversal repeat only the failed page', async () => {
  web.mockImplementationOnce(answer(503, {})).mockImplementationOnce(answer(200, []));
  expect(await readRepositoryPages((args, timeout, options) => run(args, env, timeout, options), 'example/project', 'all', 'issue')).toEqual([]);
  expect(web).toHaveBeenCalledTimes(2);
});

it('stops a slow answer at the deadline, also in the middle of the body', async () => {
  web.mockImplementationOnce(hanging);
  await expect(run(LIST, env, 20)).rejects.toMatchObject({kind: 'timeout'});
  web.mockImplementationOnce(async (_url, init) => new Response(new ReadableStream({
    start(stream) {
      stream.enqueue(new TextEncoder().encode('['));
      init.signal!.addEventListener('abort', () => stream.error(init.signal!.reason));
    },
  })));
  await expect(run(LIST, env, 20)).rejects.toMatchObject({kind: 'timeout'});
  expect(web).toHaveBeenCalledTimes(2);
});

it('limits the answer size across pages', async () => {
  const cancelled = vi.fn();
  web.mockImplementation(async () => new Response(new ReadableStream({
    pull: stream => stream.enqueue(new Uint8Array(16 * 1024 * 1024)), cancel: cancelled,
  }, {highWaterMark: 0})));
  await expect(run(LIST, env)).rejects.toMatchObject({kind: 'response_too_large'});
  expect(cancelled).toHaveBeenCalledOnce();
});

it.each(['the plugin', 'the caller'])('aborts a running request when %s stops, and starts no new one', async who => {
  const caller = new AbortController();
  const options = who === 'the caller' ? {signal: caller.signal} : undefined;
  web.mockImplementation(hanging);
  const reading = run(LIST, env, undefined, options);
  (who === 'the caller' ? caller : stop).abort();
  await expect(reading).rejects.toMatchObject({kind: 'cancelled'});
  await expect(run(LIST, env, undefined, options)).rejects.toMatchObject({kind: 'cancelled'});
  expect(web).toHaveBeenCalledOnce();
});

it('asks the GitHub CLI for an account once, and again after ten minutes or for a change', async () => {
  vi.useFakeTimers();
  await Promise.all([accountClient('first', run), accountClient('first', run), accountClient('First', run), accountClient('second', run)]);
  expect(cli.mock.calls.map(([args]) => args[5])).toEqual(['first', 'second']);
  vi.advanceTimersByTime(9 * 60_000);
  await accountClient('first', run);
  expect(cli).toHaveBeenCalledTimes(2);
  await accountClient('first', run, {maxAge: 0});
  expect(cli).toHaveBeenCalledTimes(3);
  vi.advanceTimersByTime(10 * 60_000);
  await accountClient('first', run);
  expect(cli).toHaveBeenCalledTimes(4);
});

it('signs in again after 401 and repeats the read with the new login', async () => {
  const clients = await Promise.all([accountClient('first', run), accountClient('first', run)]);
  cli.mockResolvedValue('sample-second');
  web.mockImplementation(async (_url, init) => new Headers(init.headers).get('authorization') === 'Bearer sample-second'
    ? Response.json([]) : Response.json({message: 'Bad credentials'}, {status: 401}));
  expect(await Promise.all(clients.map(client => client(LIST)))).toEqual(['[]', '[]']);
  expect(cli).toHaveBeenCalledTimes(2);
  expect(sentTokens().sort()).toEqual(['Bearer sample-first', 'Bearer sample-first', 'Bearer sample-second', 'Bearer sample-second']);
});

it('repeats every read of one client that met the old login, also after another read replaced it', async () => {
  const client = await accountClient('first', run);
  cli.mockResolvedValue('sample-second');
  const late = Promise.withResolvers<void>();
  let old = 0;
  web.mockImplementation(async (_url, init) => {
    if (new Headers(init.headers).get('authorization') === 'Bearer sample-second') return Response.json([]);
    if (++old === 2) await late.promise;
    return Response.json({message: 'Bad credentials'}, {status: 401});
  });
  const reads = [client(LIST), client(LIST)];
  expect(await reads[0]).toBe('[]');
  late.resolve();
  expect(await reads[1]).toBe('[]');
  expect(cli).toHaveBeenCalledTimes(2);
});

it('waits for a new login no longer than the read itself may take', async () => {
  const client = await accountClient('first', run);
  cli.mockReturnValue(new Promise(() => {}));
  web.mockImplementation(answer(401, {message: 'Bad credentials'}));
  await expect(client(LIST, 100)).rejects.toMatchObject({kind: 'authentication'});
  expect(cli).toHaveBeenCalledTimes(2);
  expect(web).toHaveBeenCalledOnce();
});

it('does not start the CLI for every repository while GitHub keeps answering 401', async () => {
  vi.useFakeTimers();
  web.mockImplementation(answer(401, {message: 'Bad credentials'}));
  const read = async () => (await accountClient('first', run))(LIST);
  for (let i = 0; i < 5; i++) await expect(read()).rejects.toMatchObject({kind: 'authentication'});
  expect(cli).toHaveBeenCalledTimes(2);
  expect(web).toHaveBeenCalledTimes(5);
  vi.advanceTimersByTime(30_000);
  await expect(read()).rejects.toMatchObject({kind: 'authentication'});
  expect(cli).toHaveBeenCalledTimes(3);
});

it('remembers a missing login briefly and a failed start not at all', async () => {
  vi.useFakeTimers();
  for (const [kind, starts] of [['unknown', 1], ['timeout', 2]] as const) {
    cli.mockReset().mockRejectedValue(new GithubCliError(kind, null));
    await expect(accountClient(kind, run)).rejects.toMatchObject({kind});
    await expect(accountClient(kind, run)).rejects.toMatchObject({kind});
    expect(cli).toHaveBeenCalledTimes(starts);
  }
  cli.mockReset().mockResolvedValue('sample-first');
  vi.advanceTimersByTime(30_000);
  await accountClient('unknown', run);
  expect(cli).toHaveBeenCalledOnce();
});

it('keeps a limited number of logins and forgets the oldest', async () => {
  for (let i = 0; i <= 100; i++) await accountClient(`user-${i}`, run);
  expect(cli).toHaveBeenCalledTimes(101);
  await accountClient('user-1', run);
  await accountClient('user-100', run);
  expect(cli).toHaveBeenCalledTimes(101);
  await accountClient('user-0', run);
  expect(cli).toHaveBeenCalledTimes(102);
});

it('never repeats a change after 401', async () => {
  const client = await accountClient('first', run, {maxAge: 0});
  cli.mockReset().mockRejectedValue(new GithubCliError('authentication', null));
  await expect(client(['issue', 'close', '1', '-R', 'example/project'])).rejects.toMatchObject({kind: 'authentication'});
  expect(cli).toHaveBeenCalledOnce();
});

it('reads through the CLI when fetch would bypass the configured proxy', async () => {
  const HTTPS_PROXY = 'http://127.0.0.1:9';
  expect(fetchIgnoresProxy({}, [])).toBe(false);
  expect(fetchIgnoresProxy({HTTPS_PROXY}, [])).toBe(true);
  expect(fetchIgnoresProxy({https_proxy: HTTPS_PROXY}, ['--use-env-proxy'])).toBe(false);
  expect(fetchIgnoresProxy({HTTPS_PROXY, NODE_USE_ENV_PROXY: '1'}, [])).toBe(false);
  expect(fetchIgnoresProxy({HTTPS_PROXY, NODE_OPTIONS: '--use-system-ca --use-env-proxy'}, [])).toBe(false);
  vi.stubEnv('HTTPS_PROXY', HTTPS_PROXY);
  await run(LIST, env);
  expect(cli).toHaveBeenCalledOnce();
  expect(web).not.toHaveBeenCalled();
});
