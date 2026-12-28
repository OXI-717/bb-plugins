/** Signs an official command-line client in on the machine where it will run.
 *
 * The client gets a terminal of its own, prints a link and waits for the address that the sign-in page
 * returns to. This module knows no client: a description names its command and its texts. The address with
 * its one-time code goes to the client's terminal and is kept nowhere, and what the client prints is only
 * matched against the description, so neither can reach a log, an answer or an error. */
import {spawn, type ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import {stripVTControlCharacters} from 'node:util';
import type {HostLoginAnswer, HostLoginFailure, HostLoginProgress, HostLoginRefusal, HostLoginStart} from './host-login-wire.js';

const OUTPUT_CHARS = 256 * 1024;
/** How long a sign-in may take, how soon the client must print its link, and how soon it must answer an address. */
const TIMES = {login: 10 * 60_000, link: 45_000, answer: 45_000};

export interface HostLoginClient {
  /** The whole command. Nothing from a request is ever added to it. */
  command: readonly string[];
  env: NodeJS.ProcessEnv;
  /** Where the printed link may lead. */
  authorizeUrl: string;
  /** The path of the page on this machine that the sign-in returns to. */
  returnPath: string;
  /** Printed when the client is ready to take the address. */
  prompt: string;
  /** What the client says when it fails. The first match counts. */
  failures: readonly (readonly [RegExp, HostLoginFailure])[];
  /** The `error` of a return address. */
  refused(error: string): HostLoginFailure;
}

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

interface Expected {link: string; page: URL; state: string}

/** The link and the address it returns to, or null for anything but the described sign-in. */
export function readLink(text: string, client: Pick<HostLoginClient, 'authorizeUrl' | 'returnPath'>): Expected | null {
  // Only finished lines: a link that is still being printed would lose its end.
  for (const word of text.slice(0, text.lastIndexOf('\n') + 1).split(/\s+/)) {
    if (!word.startsWith(client.authorizeUrl + '?') || !URL.canParse(word)) continue;
    const query = new URL(word).searchParams, target = query.get('redirect_uri') ?? '', state = query.get('state');
    if (!state || !URL.canParse(target)) continue;
    const page = new URL(target);
    if (page.protocol === 'http:' && page.hostname === '127.0.0.1' && page.port && page.pathname === client.returnPath &&
      !page.username && !page.password && !page.search && !page.hash) return {link: word, page, state};
  }
  return null;
}

/** Takes only the address of this very sign-in, and of that only what the client needs. */
export function readReturn(address: string, expected: Pick<Expected, 'page' | 'state'>):
  {url: string} | {error: string} | {refused: HostLoginRefusal} {
  const text = address.trim();
  if (/[\p{Cc}\s]/u.test(text) || !URL.canParse(text)) return {refused: 'not-address'};
  const url = new URL(text), one = (name: string) => {
    const values = url.searchParams.getAll(name);
    return values.length === 1 && values[0] ? values[0] : null;
  };
  const state = one('state'), code = one('code'), error = one('error');
  if (url.origin !== expected.page.origin || url.pathname !== expected.page.pathname || url.username || url.password || url.hash) {
    // Without a code it is the link itself or a page on the way: the sign-in has not returned yet.
    return {refused: state !== null && code !== null ? 'other-login' : 'not-address'};
  }
  if (state === null) return {refused: 'not-address'};
  if (state !== expected.state) return {refused: 'other-login'};
  if (error !== null) return {error};
  if (code === null) return {refused: 'not-address'};
  return {url: `${expected.page.href}?${new URLSearchParams({state, code})}`};
}

interface Session {
  id: string;
  child: ChildProcess;
  output: string;
  expected: Expected | null;
  expiresAt: number;
  progress: HostLoginProgress;
  sent: boolean;
  timer: NodeJS.Timeout;
  waiting: Set<() => void>;
  release(): void;
}

export class HostLogin {
  private session: Session | null = null;
  constructor(private readonly client: () => Promise<HostLoginClient | null>, private readonly times = TIMES) {}

  /** `retain` keeps the plugin's process on this machine: BB ends an idle one sooner than a person signs in. */
  async start(retain: () => {dispose(): unknown}): Promise<HostLoginStart> {
    const client = await this.client();
    if (!client) return {state: 'failed', reason: 'client-missing'};
    // The page that began the earlier one may be gone.
    this.dispose();
    const lease = retain();
    const child = spawn('python3', ['-I', '-c', TERMINAL, ...client.command],
      {cwd: homedir(), env: client.env, stdio: ['pipe', 'pipe', 'ignore']});
    const session: Session = {id: randomUUID(), child, output: '', expected: null, expiresAt: Date.now() + this.times.login,
      progress: {state: 'waiting'}, sent: false, waiting: new Set(), release: () => void lease.dispose(),
      timer: setTimeout(() => this.settle(session, 'expired'), this.times.login)};
    this.session = session;
    child.stdin!.on('error', () => {});
    child.stdout!.setEncoding('utf8').on('data', (data: string) => {
      if (session.progress.state !== 'waiting') return;
      session.output += data;
      if (session.output.length > OUTPUT_CHARS) return this.settle(session, 'client-failed');
      if (session.expected) return;
      const text = stripVTControlCharacters(session.output);
      if (text.includes(client.prompt)) session.expected = readLink(text, client);
      this.wake(session);
    });
    child.once('error', () => this.settle(session, 'client-failed'));
    child.once('close', code => {
      const text = stripVTControlCharacters(session.output);
      this.settle(session, code === 0 ? null : client.failures.find(([pattern]) => pattern.test(text))?.[1] ?? 'client-failed');
    });
    await this.until(session, () => session.expected !== null, this.times.link);
    if (session.expected && session.progress.state === 'waiting')
      return {state: 'started', loginId: session.id, authorizeUrl: session.expected.link, expiresAt: session.expiresAt};
    this.settle(session, 'client-failed');
    return session.progress.state === 'failed' ? session.progress : {state: 'failed', reason: 'client-failed'};
  }

  /** Also `complete` when the browser runs on this machine and reached the client by itself. */
  progress(loginId: string): HostLoginProgress {
    return this.session?.id === loginId ? this.session.progress : {state: 'failed', reason: 'expired'};
  }

  async submit(loginId: string, address: string): Promise<HostLoginAnswer> {
    const session = this.session;
    if (session?.id !== loginId || session.progress.state !== 'waiting' || !session.expected) return this.progress(loginId);
    if (!session.sent) {
      const read = readReturn(address, session.expected);
      if ('refused' in read) return {state: 'refused', reason: read.refused};
      if ('error' in read) {
        this.settle(session, (await this.client())?.refused(read.error) ?? 'declined');
        return session.progress;
      }
      session.sent = true;
      session.output = '';
      session.child.stdin!.write(read.url + '\r');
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
    session.child.stdin?.end();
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
