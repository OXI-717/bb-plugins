import {setTimeout as delay} from 'node:timers/promises';
import {copy} from '../copy';
import {untilAborted} from './abort';
import {isTokenRequest} from './account-directory';
import type {Runner} from './api';
import {cliFailureKind, GithubCliError, isRetryableGithubRead, type CliFailureKind} from './cli-failure';

const API = 'https://api.github.com';
export const MAX_BYTES = 64 * 1024 * 1024;
/** How long one `gh auth token` answer serves an account. */
const LOGIN_MS = 10 * 60_000;
/** After GitHub rejected a login, or `gh` had none, the account is asked for again no sooner than this. */
const LOGIN_RETRY_MS = 30_000;
const MAX_LOGINS = 100;

interface GithubRead {
  url: string;
  /** Present for GraphQL. */
  body?: string;
  paginate?: boolean;
  /** Return only the login, like `--jq .login`. */
  login?: boolean;
}

/** Recognizes the read commands this plugin builds. Everything else, writes included, stays with `gh`. */
export function githubRead(args: readonly string[]): GithubRead | null {
  const [command, ...rest] = args;
  if (command !== 'api') return null;
  if (rest.join(' ') === 'user --jq .login') return {url: `${API}/user`, login: true};
  if (rest[0] === 'graphql') {
    const fields: Record<string, string | number> = {};
    for (let i = 1; i < rest.length; i += 2) {
      const match = /^(\w+)=([^]*)$/.exec(rest[i + 1] ?? '');
      if (!match) return null;
      const [, name, value] = match as unknown as [string, string, string];
      if (rest[i] === '-f') fields[name] = value;
      else if (rest[i] === '-F' && /^\d+$/.test(value)) fields[name] = Number(value);
      else return null;
    }
    const {query, ...variables} = fields;
    if (typeof query !== 'string' || !/^\s*query\b/.test(query)) return null;
    return {url: `${API}/graphql`, body: JSON.stringify({query, variables})};
  }
  const paginate = rest[0] === '--paginate' && rest[1] === '--slurp';
  const [endpoint, ...extra] = paginate ? rest.slice(2) : rest;
  if (!endpoint || extra.length || !/^repos\/[\w.-]+\/[\w.-]+(?:[/?]|$)/.test(endpoint)) return null;
  const url = new URL(`/${endpoint}`, API);
  // Dot segments would leave the repository the caller named.
  if (url.pathname !== `/${endpoint.split('?')[0]}`) return null;
  return {url: url.href, paginate};
}

/** `gh` reads the proxy variables itself; fetch does so only when Node was started with that option. */
export function fetchIgnoresProxy(env: NodeJS.ProcessEnv = process.env, flags: readonly string[] = process.execArgv): boolean {
  if (!env.HTTPS_PROXY && !env.https_proxy) return false;
  return env.NODE_USE_ENV_PROXY !== '1' && ![...flags, ...(env.NODE_OPTIONS ?? '').split(/\s+/)].includes('--use-env-proxy');
}

const stage = copy.ru.server.stageApi;
/** Classifies GitHub's own words the way the `gh` output is classified. They never reach the message. */
const refused = (answer: string) => new GithubCliError(cliFailureKind({code: 1}, answer), {code: 1}, stage);

function transportKind(error: unknown): CliFailureKind {
  const cause = (error as {cause?: {code?: unknown}} | null)?.cause;
  // Without a cause the request itself was invalid. A certificate problem does not pass by itself either.
  return !cause || /CERT|SIGNATURE|ERR_SSL|ERR_TLS/.test(String(cause.code)) ? 'unknown' : 'network';
}

async function readText(response: Response, limit: number): Promise<{text: string; bytes: number}> {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  // The DOM types do not know that a response body can be iterated.
  for await (const chunk of (response.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    bytes += chunk.byteLength;
    if (bytes > limit) throw new GithubCliError('response_too_large', null, stage);
    chunks.push(chunk);
  }
  return {text: Buffer.concat(chunks).toString('utf8'), bytes};
}

function httpFailure(response: Response, text: string): GithubCliError {
  let message = '';
  try {message = String(JSON.parse(text)?.message ?? '');} catch { /* not JSON: the status is enough */ }
  if (response.status === 403 && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')))
    return new GithubCliError('rate_limit', null, stage);
  return refused(`gh: ${message} (HTTP ${response.status})`);
}

/** `gh` exits with an error when a GraphQL answer carries errors, even next to partial data. */
function assertNoGraphqlErrors(text: string): void {
  if (!text.includes('"errors"')) return;
  let errors: unknown;
  try {errors = JSON.parse(text)?.errors;} catch {return;}
  if (Array.isArray(errors) && errors.length)
    throw refused(errors.map(error => `GraphQL: ${error?.message}`).join('\n'));
}

function nextPage(response: Response, seen: ReadonlySet<string>): string | null {
  const link = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get('link') ?? '')?.[1];
  if (!link) return null;
  // The token goes with this request, so the address must stay on the GitHub API.
  if (new URL(link).origin !== API || seen.has(link)) throw refused('');
  return link;
}

async function send(read: GithubRead, token: string, deadline: number, signal: AbortSignal): Promise<string> {
  if (signal.aborted) throw new GithubCliError('cancelled', null, stage);
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new GithubCliError('timeout', null, stage);
  const request = new AbortController();
  let expired = false;
  const timer = setTimeout(() => {expired = true; request.abort();}, remaining);
  const cancel = () => request.abort();
  signal.addEventListener('abort', cancel, {once: true});
  try {
    const pages: string[] = [];
    const seen = new Set<string>();
    let bytes = 0;
    for (let url: string | null = read.url; url;) {
      seen.add(url);
      const response: Response = await fetch(url, {
        method: read.body === undefined ? 'GET' : 'POST',
        body: read.body,
        signal: request.signal,
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${token}`,
          'user-agent': 'bb-plugin-oxi-projects',
          'x-github-api-version': '2022-11-28',
          ...(read.body === undefined ? {} : {'content-type': 'application/json'}),
        },
      });
      // Renamed repositories redirect inside the API; fetch drops the token on any other origin.
      if (response.url && new URL(response.url).origin !== API) throw refused('');
      const answer = await readText(response, MAX_BYTES - bytes);
      bytes += answer.bytes;
      if (!response.ok) throw httpFailure(response, answer.text);
      if (read.body !== undefined) assertNoGraphqlErrors(answer.text);
      pages.push(answer.text);
      url = read.paginate ? nextPage(response, seen) : null;
    }
    if (read.paginate) return `[${pages.join(',')}]`;
    if (!read.login) return pages[0]!;
    const login: unknown = JSON.parse(pages[0]!)?.login;
    if (typeof login !== 'string') throw refused('');
    return login;
  } catch (error) {
    if (signal.aborted) throw new GithubCliError('cancelled', null, stage);
    if (expired) throw new GithubCliError('timeout', null, stage);
    if (error instanceof GithubCliError) throw error;
    throw new GithubCliError(transportKind(error), null, stage);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    request.abort();
  }
}

interface Login {
  token: Promise<string>;
  at: number;
  /** When this login was requested because GitHub had rejected the previous one. */
  rejectedAt: number;
}

/**
 * Answers the plugin's reads with requests from this process and keeps each account's `gh` login in
 * memory. Starting a process blocks the whole BB server, and for longer the more memory it holds.
 */
export function githubHttpRunner(base: Runner, signal: AbortSignal): Runner {
  const logins = new Map<string, Login>();

  async function login(...[args, env, timeout, options = {}]: Parameters<Runner>): Promise<string> {
    const account = args[5]!.toLowerCase();
    const {rejected, maxAge = LOGIN_MS} = options;
    for (;;) {
      const known = logins.get(account);
      if (known && Date.now() - known.at < maxAge) {
        if (rejected === undefined) return untilAborted(known.token, options.signal);
        const token = await untilAborted(known.token, options.signal);
        // Another request may have replaced the login, or have just learned that `gh` has no other one.
        if (token !== rejected || Date.now() - known.rejectedAt < LOGIN_RETRY_MS) return token;
        if (logins.get(account) !== known) continue;
      }
      const at = Date.now();
      // The process is shared by all waiting requests, so one of them must not cancel it.
      const token = base(args, env, timeout, {retryRead: options.retryRead}).then(value => value.trim());
      const next: Login = {token, at, rejectedAt: rejected === undefined ? -Infinity : at};
      // Account names come from editable settings: forget expired ones, and the oldest above the limit.
      logins.delete(account);
      for (const [name, entry] of logins) if (at - entry.at >= LOGIN_MS || logins.size >= MAX_LOGINS) logins.delete(name);
      logins.set(account, next);
      // `gh` answered that there is no login: do not start it again for every repository.
      const absent = () => {next.at = at - LOGIN_MS + LOGIN_RETRY_MS;};
      token.then(value => {if (!value) absent();}, error => {
        if (error instanceof GithubCliError && ['unknown', 'authentication'].includes(error.kind)) absent();
        else if (logins.get(account) === next) logins.delete(account);
      });
      return untilAborted(token, options.signal);
    }
  }

  return async (args, env, timeout = 30_000, options = {}) => {
    if (isTokenRequest(args)) return login(args, env, timeout, options);
    const read = env.GH_TOKEN && !fetchIgnoresProxy() ? githubRead(args) : null;
    if (!read) return base(args, env, timeout, options);
    const deadline = Date.now() + timeout;
    const stop = options.signal ?? signal;
    for (let attempt = 0; ; attempt++) {
      try {
        return await send(read, env.GH_TOKEN!, deadline, stop);
      } catch (error) {
        if (attempt > 0 || options.retryRead === false || !(error instanceof GithubCliError) || error.kind !== 'network'
          || !isRetryableGithubRead(args) || deadline - Date.now() <= 500) throw error;
        await delay(250, undefined, {signal: stop}).catch(() => {throw new GithubCliError('cancelled', null, stage);});
      }
    }
  };
}
