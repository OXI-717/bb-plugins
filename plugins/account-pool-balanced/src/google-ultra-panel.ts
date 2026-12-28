import type {GoogleUltraChange, GoogleUltraInfo, GoogleUltraStatus} from './google-ultra-wire.js';
import type {HostLoginAnswer, HostLoginProgress, HostLoginStart} from './host-login-wire.js';

/** How long the server waits for each answer of the machine. */
const TIMES = {googleUltraInfo: 12_000, googleUltraLoginStart: 60_000, googleUltraLoginProgress: 10_000,
  googleUltraLoginSubmit: 60_000, googleUltraLoginCancel: 10_000, googleUltraSetProject: 10_000, googleUltraLogout: 150_000};
type Method = keyof typeof TIMES;
interface Login {hostId: string; loginId: string}

export interface GoogleUltraAccess {
  hosts(): Promise<readonly {id: string; name: string; status: string}[]>;
  /** The machine of this server: it is offered first. */
  server(): Promise<string | null>;
  projects(): Promise<readonly {id: string}[]>;
  call(method: Method, input: object, call: {hostId: string; timeoutMs: number}): Promise<unknown>;
  /** One entry of the change journal for one sign-in. */
  record(hostId: string, refusal: string | null): void;
}

/** The server's side: which machine is meant, and nothing about the sign-in itself. */
export class GoogleUltraPanel {
  /** Machines that had the launcher. One of them that is silent now is shown as such. */
  private readonly known = new Set<string>();
  private recorded: string | null = null;
  constructor(private readonly access: GoogleUltraAccess) {}

  async status(): Promise<GoogleUltraStatus> {
    const [hosts, server] = await Promise.all([this.access.hosts(), this.access.server().catch(() => null)]);
    let unanswered = false;
    const machines = (await Promise.all(hosts.map(async host => {
      const info = host.status === 'connected' ? await this.ask<GoogleUltraInfo | null>(host.id, 'googleUltraInfo')
        .catch(() => {unanswered = true; return undefined;}) : undefined;
      if (info) this.known.add(host.id);
      else if (info === null) this.known.delete(host.id);
      return this.known.has(host.id) ? [{hostId: host.id, name: host.name, info: info ?? null}] : [];
    }))).flat();
    // "Nowhere installed" would be a guess, and the page would not ask again. An error makes it repeat the question.
    if (unanswered && machines.length === 0) throw Error('No machine told whether it has Google AI Ultra.');
    return {machines: machines.sort((a, b) =>
      Number(b.hostId === server) - Number(a.hostId === server) || a.name.localeCompare(b.name))};
  }

  async start({hostId}: {hostId: string}): Promise<HostLoginStart> {
    if (!(await this.access.hosts()).some(({id, status}) => id === hostId && status === 'connected')) throw Error('This machine is not connected.');
    return this.ask(hostId, 'googleUltraLoginStart');
  }

  async progress({hostId, loginId}: Login): Promise<HostLoginProgress> {
    const progress = await this.ask<HostLoginProgress>(hostId, 'googleUltraLoginProgress', {loginId});
    if (progress.state === 'complete') this.note(loginId, hostId, null);
    return progress;
  }

  async submit({hostId, loginId, pasted}: Login & {pasted: string}): Promise<HostLoginAnswer> {
    // An error of the call could carry its input. The page only needs to know that the machine is silent.
    const answer = await this.ask<HostLoginAnswer>(hostId, 'googleUltraLoginSubmit', {loginId, pasted})
      .catch((): HostLoginAnswer => ({state: 'failed', reason: 'no-answer'}));
    if (answer.state === 'complete' || answer.state === 'failed') this.note(loginId, hostId, answer.state === 'failed' ? answer.reason : null);
    return answer;
  }

  async cancel({hostId, loginId}: Login): Promise<null> {
    await this.ask(hostId, 'googleUltraLoginCancel', {loginId});
    return null;
  }

  async setProject({hostId, projectId, enabled}: {hostId: string; projectId: string; enabled: boolean}): Promise<GoogleUltraChange> {
    // A project that BB no longer has can still be taken off the list.
    if (enabled && !(await this.access.projects()).some(({id}) => id === projectId)) return {state: 'refused', code: 'project-unknown'};
    const {state} = await this.ask<{state: 'saved' | 'list-unusable'}>(hostId, 'googleUltraSetProject', {projectId, enabled});
    return state === 'saved' ? {state: 'done'} : {state: 'refused', code: state};
  }

  async logout({hostId}: {hostId: string}): Promise<GoogleUltraChange> {
    const {state} = await this.ask<{state: 'done' | 'failed'}>(hostId, 'googleUltraLogout');
    return state === 'done' ? {state} : {state: 'refused', code: 'logout-failed'};
  }

  private note(loginId: string, hostId: string, refusal: string | null): void {
    if (this.recorded === loginId) return;
    this.recorded = loginId;
    this.access.record(hostId, refusal);
  }

  private async ask<T>(hostId: string, method: Method, input: object = {}): Promise<T> {
    return await this.access.call(method, input, {hostId, timeoutMs: TIMES[method]}) as T;
  }
}
