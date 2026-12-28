import {useEffect, useState, type ReactNode} from 'react';
import type {AccountSpecific} from './account-specifics';
import type {AgyConnectionState} from './agy-connection';
import {Button} from './ui/components/ui/button';
import {NATIVE_MAX_CONCURRENT_SESSIONS} from './src/contracts.js';
import type {NativeProbeInput, NativeProbeResult} from './src/native-probe-wire.js';
import type {NativeAccount, NativePatch} from './native-account-view';
import {NativeCallersForm, type NativeCallersAccess} from './native-callers-form';
import {NativeLaunchAddress} from './native-launch-address';
import type {NativeEgressView} from './src/native-egress-wire.js';
import {NativePriorityReserveForm, type NativePriorityReserveAccess} from './native-priority-reserve-form';
import {NativeWaitingChats, type NativeChatsAccess} from './native-waiting-chats';
import {copy, type Copy} from './copy';
import {readUiLanguage} from './ui-language';
import {useCopy} from './use-copy';

type Projects = Array<{id: string; name: string}>;
const utc = (at: number) => `${new Date(at).toISOString().replace('T', ' ').slice(0, 19)} UTC`;

/** What an account card gets besides the common data. */
export interface AccountCardParts {
  /** «Доступ и маршрут»: how much the account does at once, when it has a number of its own. */
  capacity?: ReactNode;
  /** How the official client is connected on every machine. Open while something there needs the owner. */
  connection?: {state: AgyConnectionState; exit: string | null; content: ReactNode};
  /** The block of the provider: what no other provider has. */
  specifics?: AccountSpecific[];
  accountId?: string;
  /** Chats that cannot go on while this account is closed to them. */
  waitingChats?: ReactNode;
}

type Update = (patch: Omit<NativePatch, 'accountId'>) => void;
type Hosts = Array<{hostId: string; hostName: string | null}>;
const isBusy = (account: NativeAccount) => account.active + account.queued + account.uncertain > 0;
/** The machine of an account by name; its identifier only when BB knows no name. */
const machineName = (hostId: string | null | undefined, hosts: Hosts, t: Copy) =>
  hosts.find(host => host.hostId === hostId)?.hostName ?? hostId ?? t.nativeSettings.machineNotSet;
export const accountMachines = (account: NativeAccount, hosts: Hosts, t?: Copy) => {
  const resolved = t ?? copy[readUiLanguage()];
  return [...new Set(account.executors.map(({hostId}) => machineName(hostId, hosts, resolved)))].join(', ');
};

export function nativeCardParts({account, pending, hosts, update, stuck, loadProjects, probe, callers, launchAddress, exitSaves, reserve, chats, chatsChanged, t}: {
  account: NativeAccount;
  pending: boolean;
  hosts: Hosts;
  update: Update;
  /** Places whose session has no confirmed stop, with the controls to free them. */
  stuck: ReactNode;
  loadProjects: () => Promise<Projects>;
  probe: (input: NativeProbeInput) => Promise<NativeProbeResult>;
  callers: NativeCallersAccess;
  launchAddress: (accountId: string) => Promise<NativeEgressView | null>;
  /** How many times an exit was saved while the page is open. */
  exitSaves: number;
  reserve: NativePriorityReserveAccess;
  chats: NativeChatsAccess;
  /** Differs when any account takes other chats than before: they are where these chats can go. */
  chatsChanged: string;
  t?: Copy;
}): AccountCardParts {
  const resolved = t ?? copy[readUiLanguage()];
  const ns = resolved.nativeSettings;
  const several = account.executors.length > 1;
  return {
    accountId: account.accountId,
    waitingChats: <NativeWaitingChats accountId={account.accountId} access={chats} changed={chatsChanged} />,
    capacity: <NativeCapacitySelect account={account} pending={pending} update={update} />,
    specifics: [
      ...(stuck ? [{title: ns.stuckPlaces, content: stuck}] : []),
      {title: ns.priorityThreads, content: <NativePriorityReserveForm accountId={account.accountId} capacity={account.maxConcurrentSessions ?? 1} reserved={account.reservedSlots ?? 0} access={reserve} />},
      {title: ns.whoCanLaunch, content: account.executors.map(executor => <div key={executor.id} className="space-y-2">
        {several && <p className="text-sm [overflow-wrap:anywhere]">{machineName(executor.hostId, hosts, resolved)}</p>}
        <NativeCallersForm accountId={account.accountId} executorId={executor.id} access={callers} />
      </div>)},
      {title: several ? ns.signInMachines : ns.signInMachine, content: <>
        <p className="pool-settings-help">{ns.signInHelp}{several ? ns.signInDisabledSuffix : ''}</p>
        {account.mixedProjects && <p role="status" className="pool-settings-help">{ns.mixedProjects}</p>}
        {account.executors.map(executor => <div key={executor.id}>
          <p className="text-sm [overflow-wrap:anywhere]">{machineName(executor.hostId, hosts, resolved)} {several && <span className="text-muted-foreground">· {executor.id}</span>}</p>
          {several && <>
            <label className="pool-settings-toggle"><input type="checkbox" disabled={pending} aria-label={ns.enableExecutorAria(executor.id)} checked={executor.enabled}
              onChange={event => update({executor: {id: executor.id, enabled: event.target.checked}})} />{ns.machineEnabled}</label>
            <label className="pool-settings-toggle"><input type="checkbox" disabled={pending} aria-label={ns.allowAutopilotAria(executor.id)} checked={executor.autopilotAllowed}
              onChange={event => update({executor: {id: executor.id, autopilotAllowed: event.target.checked}})} />{ns.allowAutopilot}</label>
          </>}
        </div>)}
        <NativeLaunchAddress accountId={account.accountId} saves={exitSaves} load={launchAddress} />
      </>},
      {title: ns.accessCheck, content: <NativeProbeForm account={account} loadProjects={loadProjects} probe={probe} />},
      {title: ns.accountName, content: <AccountNameForm name={account.label ?? ''} pending={pending} save={label => update({label})} />},
    ],
  };
}

/** Sessions of the official client: every account has its own number. */
function NativeCapacitySelect({account, pending, update}: {account: NativeAccount; pending: boolean; update: Update}) {
  const ns = useCopy().nativeSettings;
  const capacity = account.maxConcurrentSessions ?? 1, busy = isBusy(account);
  return <><select className="pool-settings-control" aria-label={ns.concurrencyAria} value={capacity}
    disabled={pending || (busy && capacity === NATIVE_MAX_CONCURRENT_SESSIONS)}
    onChange={event => update({maxConcurrentSessions: Number(event.target.value)})}>
    {Array.from({length: NATIVE_MAX_CONCURRENT_SESSIONS}, (_, index) => index + 1).map(value =>
      <option key={value} value={value} disabled={busy && value < capacity}>{value}</option>)}
  </select><span className="pool-settings-help">{ns.concurrencyHelp}</span></>;
}

function NativeProbeForm({account, loadProjects, probe}: {
  account: NativeAccount; loadProjects: () => Promise<Projects>; probe: (input: NativeProbeInput) => Promise<NativeProbeResult>;
}) {
  const t = useCopy();
  const ns = t.nativeSettings;
  const [projects, setProjects] = useState<Projects>([]);
  const [projectId, setProjectId] = useState('');
  const [model, setModel] = useState('');
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState<{kind: 'result'; result: NativeProbeResult} | {kind: 'failed'} | null>(null);
  useEffect(() => {
    let live = true;
    void loadProjects().then(value => { if (live) setProjects(value); }).catch(() => {});
    return () => { live = false; };
  }, []);
  const run = async (executorId: string, hostId: string) => {
    setRunning(true); setOutcome(null);
    try {
      const result = await probe({accountId: account.accountId, executorId, hostId, projectId, ...(model.trim() ? {model: model.trim()} : {})});
      setOutcome({kind: 'result', result});
    } catch {
      setOutcome({kind: 'failed'});
    } finally { setRunning(false); }
  };
  const message = outcome === null ? ''
    : outcome.kind === 'failed' ? ns.probeFailed
      : `${utc(outcome.result.observedAt)} · ${outcome.result.model ?? ns.catalog} · ${ns.probeText[outcome.result.status]}${outcome.result.catalog.length ? ns.catalogModelsCount(outcome.result.catalog.length) : ''}`;
  return <>
    <p className="pool-settings-help">{ns.probeHelp}</p>
    <div className="pool-settings-fields">
      <label className="pool-settings-field">{ns.probeProject}
        <select className="pool-settings-control" value={projectId} onChange={event => setProjectId(event.target.value)}>
          <option value="">{t.common.chooseProject}</option>
          {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
      </label>
      <label className="pool-settings-field">{ns.probeModel}
        <input className="pool-settings-control" maxLength={160} placeholder={ns.catalogOnlyPlaceholder} value={model} onChange={event => setModel(event.target.value)} />
      </label>
    </div>
    <div className="flex flex-wrap gap-2">{account.executors.map(executor => <Button key={executor.id} size="sm" variant="outline"
      disabled={running || !projectId || !executor.hostId} onClick={() => void run(executor.id, executor.hostId!)}>
      {account.executors.length > 1 ? ns.checkExecutor(executor.id) : ns.checkAccount}
    </Button>)}</div>
    {message && <p role="status" className="pool-settings-help">{message}</p>}
  </>;
}

/** The name in the list and in the chat header while the account has no email. */
function AccountNameForm({ name, pending, save }: { name: string; pending: boolean; save: (name: string) => void }) {
  const ns = useCopy().nativeSettings;
  const [draft, setDraft] = useState(name);
  useEffect(() => setDraft(name), [name]);
  const next = draft.trim();
  return <>
    <input className="pool-settings-control" aria-label={ns.accountName} maxLength={120} value={draft} disabled={pending} onChange={event => setDraft(event.target.value)} />
    <div><Button size="sm" variant="outline" disabled={pending || !next || next === name} onClick={() => save(next)}>{ns.saveName}</Button></div>
  </>;
}
