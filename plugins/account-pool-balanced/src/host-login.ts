/** Signs an official command-line client in on the machine where it will run.
 *
 * The client prints a link and waits for what the person brings back from the browser: the address that the
 * sign-in page returns to, or a code. This module knows no client: a description names its command, its texts,
 * its check and whether it needs a terminal of its own. What is pasted goes to the client's input and is kept
 * nowhere, and what the client prints is only matched against the description, so neither can reach a log, an
 * answer or an error. */
import {spawn, type ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import {stripVTControlCharacters} from 'node:util';
import type {HostLoginAnswer, HostLoginFailure, HostLoginProgress, HostLoginRefusal, HostLoginStart, HostLoginTakes} from './host-login-wire.js';

const OUTPUT_CHARS = 256 * 1024;
/** How long a sign-in may take, how soon the client must print its link, and how soon it must answer what was pasted. */
const TIMES = {login: 10 * 60_000, link: 45_000, answer: 45_000};

export interface HostLoginClient {
  /** The whole command. Nothing from a request is ever added to it unchecked. */
  command: readonly string[];
  /** All variables of the client, a proxy too. Nothing from a request is ever added to them. */
  env: NodeJS.ProcessEnv;
  /** `pipes`: an ordinary program that reads lines. A terminal would repeat what is pasted in the output. */
  over: 'terminal' | 'pipes';
  /** The sign-in in all that the client has printed so far, once it is ready to take what the person brings back. */
  read(printed: string): HostLoginOpened | null;
  /** Why the client ended without a sign-in, by what it printed last. Null: it did not tell. */
  failure(printed: string): HostLoginFailure | null;
  /** Does what it printed last say that it is signed in? Without this its good end is enough. */
  succeeded?(printed: string): boolean;
}
export interface HostLoginOpened {
  /** The link to show. */
  link: string;
  /** What the person brings back from the browser. */
  takes: HostLoginTakes;
  /** What to type in, or why the pasted text is not taken. `failed` ends the sign-in. */
  check(pasted: string): {send: string} | {refused: HostLoginRefusal} | {failed: HostLoginFailure};
}
/** A client that talks to a person: it prints a link among other words, then a question. */
export interface TalkingClient {
  /** Where the printed link may lead. */
  authorizeUrl: string;
  /** The sign-in that this link begins, or null for a link that is not the described one. */
  open(link: URL): HostLoginOpened | null;
  /** Printed when the client is ready to take it. */
  prompt: string;
  /** What the client says when it fails. The first match counts. */
  failures: readonly (readonly [RegExp, HostLoginFailure])[];
}
export const talking = (client: TalkingClient): Pick<HostLoginClient, 'over' | 'read' | 'failure'> => ({
  over: 'terminal',
  read: printed => printed.includes(client.prompt) ? readLink(printed, client) : null,
  failure: printed => client.failures.find(([pattern]) => pattern.test(printed))?.[1] ?? null,
});

/** Node has no terminals of its own. Closing this program's input, as the death of the plugin does, ends the
 * client with everything it started. */
const TERMINAL = String.raw`
import fcntl, os, pty, select, signal, struct, sys, termios, time
pid, terminal = pty.fork()
if pid == 0:
    try:
        # A wide terminal keeps the link on one line.
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack('HHHH', 50, 8000, 0, 0))
        os.execvp(sys.argv[1], sys.argv[1:])
    finally:
        os._exit(127)
def leave(*_):
    raise SystemExit(1)
signal.signal(signal.SIGTERM, leave)
def everyone(what):
    try:
        os.killpg(pid, what)
    except OSError:
        pass
def ended(seconds):
    until = time.monotonic() + seconds
    while True:
        done, status = os.waitpid(pid, os.WNOHANG)
        if done or time.monotonic() > until:
            return status if done else None
        time.sleep(0.02)
finished = False
try:
    while True:
        ready = select.select([terminal, 0], [], [])[0]
        if terminal in ready:
            try:
                data = os.read(terminal, 65536)
            except OSError:
                data = b''
            if not data:
                finished = True
                break
            while data:
                data = data[os.write(1, data):]
        if 0 in ready:
            data = os.read(0, 65536)
            if not data:
                break
            while data:
                data = data[os.write(terminal, data):]
finally:
    if not finished:
        everyone(signal.SIGTERM)
    status = ended(2)
    everyone(signal.SIGKILL)
    if status is None:
        status = ended(2)
sys.exit(os.WEXITSTATUS(status) if status is not None and os.WIFEXITED(status) else 1)
`;

/** How long a program without a terminal may take to end by itself once its input is closed, and then once it is asked to. */
const LEAVE_MS = 5_000, KILL_MS = 2_000;
/** Starts the client. `leave` ends it with everything it started; the death of the plugin closes its input too. */
function launch({command, env, over}: HostLoginClient): {child: ChildProcess; line: string; leave(): void} {
  const options = {cwd: homedir(), env, stdio: ['pipe', 'pipe', 'ignore'] as ['pipe', 'pipe', 'ignore']};
  if (over === 'terminal') {
    const child = spawn('python3', ['-I', '-c', TERMINAL, ...command], options);
    return {child, line: '\r', leave: () => void child.stdin.end()};
  }
  const child = spawn(command[0]!, command.slice(1), {...options, detached: true});
  const everyone = (signal: NodeJS.Signals) => {try {process.kill(-child.pid!, signal);} catch {/* Gone, or not ours to stop. */}};
  return {child, line: '\n', leave: () => {
    child.stdin.end();
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
    let timer = setTimeout(() => {everyone('SIGTERM'); timer = setTimeout(everyone, KILL_MS, 'SIGKILL');}, LEAVE_MS);
    child.once('close', () => clearTimeout(timer));
  }};
}

/** The first printed link that begins the described sign-in. */
export function readLink(text: string, client: Pick<TalkingClient, 'authorizeUrl' | 'open'>): HostLoginOpened | null {
  // Only finished lines: a link that is still being printed would lose its end.
  for (const word of text.slice(0, text.lastIndexOf('\n') + 1).split(/\s+/)) {
    const opened = word.startsWith(client.authorizeUrl + '?') && URL.canParse(word) ? client.open(new URL(word)) : null;
    if (opened) return opened;
  }
  return null;
}

/** For clients that take the address of a page on this machine: `open` of their description, without the link to show.
 * Null for a `path` that each link chooses anew. Takes only the address of this very sign-in, and of that only what the client needs. */
export function returnAddress(link: URL, path: string | null, refused: (error: string) => HostLoginFailure): HostLoginOpened['check'] | null {
  const target = link.searchParams.get('redirect_uri') ?? '', expected = link.searchParams.get('state');
  if (!expected || !URL.canParse(target)) return null;
  const page = new URL(target);
  if (page.protocol !== 'http:' || page.hostname !== '127.0.0.1' || !page.port || (path !== null && page.pathname !== path) ||
    page.username || page.password || page.search || page.hash) return null;
  return pasted => {
    const text = pasted.trim();
    if (/[\p{Cc}\s]/u.test(text) || !URL.canParse(text)) return {refused: 'not-address'};
    const url = new URL(text), one = (name: string) => {
      const values = url.searchParams.getAll(name);
      return values.length === 1 && values[0] ? values[0] : null;
    };
    const state = one('state'), code = one('code'), error = one('error');
    if (url.origin !== page.origin || url.pathname !== page.pathname || url.username || url.password || url.hash) {
      // Without a code it is the link itself or a page on the way: the sign-in has not returned yet.
      return {refused: state !== null && code !== null ? 'other-login' : 'not-address'};
    }
    if (state === null) return {refused: 'not-address'};
    if (state !== expected) return {refused: 'other-login'};
    if (error !== null) return {failed: refused(error)};
    if (code === null) return {refused: 'not-address'};
    return {send: `${page.href}?${new URLSearchParams({state, code})}`};
  };
}

/** For clients that take a code. The page that shows it has it in its address too, so that address will do as well. */
export function returnedCode(link: URL): HostLoginOpened['check'] | null {
  const target = link.searchParams.get('redirect_uri') ?? '', expected = link.searchParams.get('state');
  return pasted => {
    const text = pasted.trim();
    if (!/^https?:/i.test(text)) return /^[\x21-\x7e]{4,2048}$/.test(text) ? {send: text} : {refused: 'not-code'};
    if (!URL.canParse(text) || !URL.canParse(target)) return {refused: 'not-code'};
    const url = new URL(text), page = new URL(target), code = url.searchParams.getAll('code');
    if (code.length !== 1 || !/^[\x21-\x7e]{4,2048}$/.test(code[0]!)) return {refused: 'not-code'};
    return expected !== null && url.origin === page.origin && url.pathname === page.pathname && url.searchParams.get('state') === expected
      ? {send: code[0]!} : {refused: 'other-login'};
  };
}

interface Session {
  id: string;
  child: ChildProcess;
  line: string;
  leave(): void;
  output: string;
  opened: HostLoginOpened | null;
  expiresAt: number;
  progress: HostLoginProgress;
  sent: boolean;
  timer: NodeJS.Timeout;
  waiting: Set<() => void>;
  release(): void;
}

export class HostLogin {
  private session: Session | null = null;
  constructor(private readonly times = TIMES) {}

  /** `retain` keeps the plugin's process on this machine: BB ends an idle one sooner than a person signs in. */
  async start(client: HostLoginClient | null, retain: () => {dispose(): unknown}): Promise<HostLoginStart> {
    if (!client) return {state: 'failed', reason: 'client-missing'};
    // The page that began the earlier one may be gone.
    this.dispose();
    const lease = retain();
    const {child, line, leave} = launch(client);
    const session: Session = {id: randomUUID(), child, line, leave, output: '', opened: null, expiresAt: Date.now() + this.times.login,
      progress: {state: 'waiting'}, sent: false, waiting: new Set(), release: () => void lease.dispose(),
      timer: setTimeout(() => this.settle(session, 'expired'), this.times.login)};
    this.session = session;
    child.stdin!.on('error', () => {});
    child.stdout!.setEncoding('utf8').on('data', (data: string) => {
      if (session.progress.state !== 'waiting') return;
      session.output += data;
      if (session.output.length > OUTPUT_CHARS) return this.settle(session, 'client-failed');
      if (session.opened) return;
      session.opened = client.read(stripVTControlCharacters(session.output));
      this.wake(session);
    });
    child.once('error', () => this.settle(session, 'client-failed'));
    child.once('close', code => {
      const printed = stripVTControlCharacters(session.output);
      this.settle(session, code === 0 && (client.succeeded?.(printed) ?? true) ? null : client.failure(printed) ?? 'client-failed');
    });
    await this.until(session, () => session.opened !== null, this.times.link);
    if (session.opened && session.progress.state === 'waiting')
      return {state: 'started', loginId: session.id, authorizeUrl: session.opened.link, takes: session.opened.takes, expiresAt: session.expiresAt};
    this.settle(session, 'client-failed');
    // Complete: it was signed in already, or the browser of this machine was faster than the link.
    return session.progress.state === 'waiting' ? {state: 'failed', reason: 'client-failed'} : session.progress;
  }

  /** Also `complete` when the browser runs on this machine and reached the client by itself. */
  progress(loginId: string): HostLoginProgress {
    return this.session?.id === loginId ? this.session.progress : {state: 'failed', reason: 'expired'};
  }

  async submit(loginId: string, pasted: string): Promise<HostLoginAnswer> {
    const session = this.session;
    if (session?.id !== loginId || session.progress.state !== 'waiting' || !session.opened) return this.progress(loginId);
    if (!session.sent) {
      const checked = session.opened.check(pasted);
      if ('refused' in checked) return {state: 'refused', reason: checked.refused};
      if ('failed' in checked) {
        this.settle(session, checked.failed);
        return session.progress;
      }
      session.sent = true;
      session.output = '';
      session.child.stdin!.write(checked.send + session.line);
    }
    await this.until(session, () => false, this.times.answer);
    this.settle(session, 'no-answer');
    return session.progress;
  }

  cancel(loginId: string): void {
    if (this.session?.id === loginId) this.dispose();
  }

  dispose(): void {
    if (this.session) this.settle(this.session, 'cancelled');
  }

  /** The first outcome stays. Null is success. */
  private settle(session: Session, reason: HostLoginFailure | null): void {
    if (session.progress.state !== 'waiting') return;
    session.progress = reason === null ? {state: 'complete'} : {state: 'failed', reason};
    clearTimeout(session.timer);
    session.output = '';
    session.leave();
    session.release();
    this.wake(session);
  }

  private wake(session: Session): void {for (const check of [...session.waiting]) check();}

  private until(session: Session, done: () => boolean, ms: number): Promise<void> {
    return new Promise(resolve => {
      const finish = () => {clearTimeout(timer); session.waiting.delete(check); resolve();};
      const check = () => {if (done() || session.progress.state !== 'waiting') finish();};
      const timer = setTimeout(finish, ms);
      session.waiting.add(check);
      check();
    });
  }
}
