import { useEffect, useState, type ReactNode } from "react";
import { Button } from "./ui/components/ui/button";
import { Input } from "./ui/components/ui/input";
import { DialogFrame } from "./dialog-frame";
import { AGY_CHECK_ITEMS, type AgyAccountView, type AgyConnectInput, type AgyConnectResult, type AgyOutcome, type AgyPlace, type AgyRefusal, type AgyStatus } from "./src/agy-account-wire.js";
import type { HostLoginAnswer, HostLoginProgress, HostLoginStart } from "./src/host-login-wire.js";
import { REFUSED_ACCOUNT, useHostLogin } from "./use-host-login";
import { useCopy } from "./use-copy";

type Machine = AgyAccountView["machines"][number];
type Action = "create" | "login" | "check" | "repair";
export interface AgyConnectionRpc {
  connect: (input: AgyConnectInput) => Promise<AgyConnectResult>;
  check: (place: AgyPlace) => Promise<AgyOutcome>;
  repair: (place: AgyPlace) => Promise<AgyOutcome>;
  start: (input: AgyPlace & { again: boolean }) => Promise<HostLoginStart>;
  progress: (input: AgyPlace & { loginId: string }) => Promise<HostLoginProgress>;
  submit: (input: AgyPlace & { loginId: string; pasted: string }) => Promise<HostLoginAnswer>;
  cancel: (input: AgyPlace & { loginId: string }) => Promise<unknown>;
}
interface Shared {
  status: AgyStatus;
  rpc: AgyConnectionRpc;
  /** Reads the machines and the accounts of the pool again. */
  refresh: () => Promise<void>;
  time: (at: number) => string;
}

/** The one thing to do next on this machine, or null when nothing is known to be wrong. */
export function agyNextStep({ state, check, conflict, accepted }: Machine): Action | null {
  if (state === null) return null;
  if (state === "absent") return "create";
  const wrong = check !== null && AGY_CHECK_ITEMS.some(item => check[item] !== "ok");
  if (state === "legacy") return wrong ? "check" : null;
  if (state === "broken" || (check !== null && check.hooks !== "ok")) return "repair";
  // Through a wrong exit nobody signs in.
  if (check !== null && check.exit !== "ok") return "check";
  if (conflict !== null || state !== "signed-in") return "login";
  return wrong || !accepted ? "check" : null;
}
/** `quiet`: a machine does not answer now, a sleeping laptop for example. Nobody has to do anything. */
export type AgyConnectionState = "good" | "attention" | "quiet";
export function agyConnectionState(account: AgyAccountView, status: AgyStatus): AgyConnectionState {
  const hosts = account.machines.map(machine => status.machines.find(({ hostId }) => hostId === machine.hostId));
  if (account.machines.some(machine => agyNextStep(machine) !== null) ||
    hosts.some(host => host?.state === "missing" || host?.client === "client-unsigned" || host?.client === "client-missing")) return "attention";
  return hosts.some(host => host === undefined || host.state === "silent") ? "quiet" : "good";
}
/** Somebody has signed in here before, so a new sign-in takes the place of that one. */
const hasSignIn = ({ state, accepted }: Machine) => accepted || state === "signed-in";
const place = (accountId: string, { hostId }: Machine): AgyPlace => ({ accountId, hostId });

/** What the machine says about the account, point by point. */
function MachineFacts({ machine, status, time }: { machine: Machine; status: AgyStatus; time: Shared["time"] }) {
  const t = useCopy().agyConnection;
  const { check, conflict, state } = machine;
  const host = status.machines.find(({ hostId }) => hostId === machine.hostId);
  if (state === null) return <p className="text-xs text-muted-foreground">{host?.state === "missing" ? t.missing : t.silent}</p>;
  return <div className="space-y-1.5">
    {state === "legacy" && <p className="text-xs text-muted-foreground">{t.legacy}</p>}
    {check !== null && <>
      <ul className="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
        {AGY_CHECK_ITEMS.map(item => <li key={item} className="flex items-baseline gap-1.5">
          <span aria-hidden="true" className={`size-1.5 shrink-0 self-center rounded-full ${check[item] === "ok" ? "bg-success" : "bg-warning"}`} />
          <span className="min-w-0 [overflow-wrap:anywhere]">{t.items[item]}: {check[item] === "ok" ? t.ok[item] : t.codes[check[item]]}</span>
        </li>)}
      </ul>
      <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{[check.email, t.checkedAt(time(check.at))].filter(Boolean).join(" · ")}</p>
    </>}
    {check === null && state !== "absent" && state !== "legacy" && <p className="text-xs text-muted-foreground">{state === "signed-in" ? t.unchecked : t.noLogin}</p>}
    {conflict !== null && <p role="alert" className="text-xs text-destructive-text">{t.conflicts[conflict]}</p>}
    {(host?.client === "client-changed" || host?.client === "client-unsigned" || host?.client === "client-missing") &&
      <p role="status" className="text-xs text-warning-text">{t.clients[host.client]}</p>}
  </div>;
}

/** Why the last action on a machine did not work. */
type Refused = Readonly<Record<string, AgyRefusal | "unreachable">>;
/** Runs the actions that need no person, one at a time. */
function useActions({ accountId, exitId, rpc, refresh, refused = {} }: Pick<Shared, "rpc" | "refresh"> & { accountId: string; exitId: string | null; refused?: Refused }) {
  const [busy, setBusy] = useState<{ hostId: string; action: Action } | null>(null);
  const [failed, setFailed] = useState(refused);
  const run = async (hostId: string, action: Exclude<Action, "login">) => {
    setBusy({ hostId, action }); setFailed(({ [hostId]: _, ...others }) => others);
    const code = await (async () => {
      if (action === "create") {
        if (exitId === null) return "unknown-exit";
        const made = await rpc.connect({ accountId, hostIds: [hostId], exitId });
        if (made.state === "refused") return made.code === "machine-unavailable" ? "no-answer" : made.code === "exit-busy" ? "exit-busy" : "failed";
        if (made.failed[0]) return made.failed[0].code;
      }
      const answer = await rpc[action === "repair" ? "repair" : "check"]({ accountId, hostId });
      return answer.state === "refused" ? answer.code : null;
    })().catch(() => "unreachable" as const);
    if (code !== null) setFailed(others => ({ ...others, [hostId]: code }));
    await refresh();
    setBusy(null);
    return code === null;
  };
  return { busy, failed, run };
}

/** The part of an account card: every machine with its sign-in, network, models and hooks. */
export function AgyMachines({ account, signIn, ...shared }: Shared & { account: AgyAccountView; signIn: (hostId: string) => void }) {
  const t = useCopy().agyConnection;
  const { busy, failed, run } = useActions({ ...shared, accountId: account.accountId, exitId: account.exit?.id ?? null });
  return <div className="space-y-4 pb-3">
    {account.exit && <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{t.exitOf(account.exit.label)}</p>}
    {account.machines.map(machine => {
      const step = agyNextStep(machine), working = busy?.hostId === machine.hostId ? busy.action : null;
      return <section key={machine.hostId} aria-label={nameOf(shared.status, machine.hostId)} className="space-y-2">
        <h4 className="text-sm font-medium [overflow-wrap:anywhere]">{nameOf(shared.status, machine.hostId)}</h4>
        <MachineFacts machine={machine} status={shared.status} time={shared.time} />
        <Refusal code={failed[machine.hostId]} />
        {machine.state !== null && <div className="flex flex-wrap gap-2">
          {step !== null && step !== "check" && failed[machine.hostId] !== INSTALLER && <Button size="sm" disabled={busy !== null} onClick={() => step === "login" ? signIn(machine.hostId) : void run(machine.hostId, step)}>
            {working !== null && working !== "check" ? t.working[working] : t.actions[step === "login" && hasSignIn(machine) ? "loginAgain" : step]}</Button>}
          {machine.state !== "absent" && <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void run(machine.hostId, "check")}>
            {working === "check" ? t.working.check : t.actions.check}</Button>}
        </div>}
      </section>;
    })}
  </div>;
}
/** Opens by itself when something needs the owner. It never closes by itself: what a repair did is read right here. */
export function AgyMachinesBlock({ state, content }: { state: AgyConnectionState; content: ReactNode }) {
  const t = useCopy().agyConnection;
  const attention = state === "attention";
  const [open, setOpen] = useState(attention);
  useEffect(() => { if (attention) setOpen(true); }, [attention]);
  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t.section} <span>{t[state]}</span></summary>
    {content}
  </details>;
}
/** Another click on the same button would not help: somebody else repairs this. */
const INSTALLER = "repair-by-installer";
function Refusal({ code }: { code: Refused[string] | undefined }) {
  const t = useCopy().agyConnection;
  return code === undefined ? null : <p role="alert" className="text-xs text-destructive-text">{t.refusals[code]}</p>;
}
const nameOf = (status: AgyStatus, hostId: string) => status.machines.find(machine => machine.hostId === hostId)?.name ?? hostId;

type DialogProps = Shared & {
  /** Null: a new account. */
  accountId: string | null;
  /** Begins with the sign-in on this machine: it was asked for in the card. */
  signIn?: string | null;
  nameAccount: (accountId: string) => string;
  /** The link with its buttons, as in the other sign-ins. */
  link: (url: string) => ReactNode;
  close: () => void;
};
/** Connects an account from the first choice to the last check. Opened again, it goes on where it stopped. Stands in the dialog of the page. */
export function AgyConnectDialog({ accountId, signIn = null, close, ...props }: DialogProps) {
  const [connected, setConnected] = useState(accountId);
  const [refused, setRefused] = useState<Refused>({});
  const account = props.status.accounts.find(item => item.accountId === connected);
  if (connected === null) return <Choice {...props} close={close}
    connected={(made, failed = {}) => { setRefused(failed); setConnected(made); }} />;
  return account ? <Steps {...props} account={account} refused={refused} signIn={signIn} close={close} /> : <Gone close={close} />;
}

function Gone({ close }: { close: () => void }) {
  const t = useCopy().agyConnection;
  return <DialogFrame title={t.title} footer={<Button onClick={close}>{t.done}</Button>}><p role="alert" className="text-sm">{t.gone}</p></DialogFrame>;
}

function Choice({ status, rpc, refresh, nameAccount, connected, close }: Omit<DialogProps, "accountId" | "signIn"> & { connected: (accountId: string, failed?: Refused) => void }) {
  const t = useCopy().agyConnection, common = useCopy().common;
  const ready = status.machines.filter(({ state }) => state === "ready").map(({ hostId }) => hostId);
  const [off, setOff] = useState<readonly string[]>([]);
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<keyof typeof t.connectErrors | null>(null);
  const hostIds = ready.filter(hostId => !off.includes(hostId));
  const exits = status.exits.filter(exit => exit.free && hostIds.every(hostId => exit.hostIds.includes(hostId)));
  const exit = exits.find(({ id }) => id === picked) ?? exits[0];
  const unfinished = status.accounts.filter(account => account.machines.some(machine => !machine.accepted));
  const go = async () => {
    if (!exit) return;
    setBusy(true); setError(null);
    const answer = await rpc.connect({ accountId: null, hostIds, exitId: exit.id }).catch(() => null);
    if (answer?.state === "saved") {
      // Network and hooks are known before anybody signs in.
      await Promise.all(hostIds.filter(hostId => !answer.failed.some(item => item.hostId === hostId))
        .map(hostId => rpc.check({ accountId: answer.accountId, hostId }).catch(() => undefined)));
    }
    await refresh();
    setBusy(false);
    if (answer?.state === "saved") return connected(answer.accountId, Object.fromEntries(answer.failed.map(({ hostId, code }) => [hostId, code])));
    setError(answer?.code ?? "unreachable");
  };
  return <DialogFrame title={t.title} className="sm:max-w-xl" footer={<>
    <Button variant="outline" onClick={close}>{common.cancel}</Button>
    <Button disabled={busy || hostIds.length === 0 || !exit} onClick={() => void go()}>{busy ? t.preparing : t.next}</Button>
  </>}>
    <div className="space-y-4 text-sm">
      {unfinished.length > 0 && <section className="space-y-2 rounded-lg border border-border p-3">
        <h3 className="font-medium">{t.unfinished}</h3>
        {unfinished.map(({ accountId }) => <div key={accountId} className="flex items-center justify-between gap-3">
          <span className="min-w-0 [overflow-wrap:anywhere]">{nameAccount(accountId)}</span>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => connected(accountId)}>{t.resume}</Button>
        </div>)}
      </section>}
      <p className="text-muted-foreground">{t.intro}</p>
      <fieldset className="space-y-2" disabled={busy}>
        <legend className="mb-2 font-medium">{t.machines}</legend>
        {status.machines.map(({ hostId, name, state }) => <label key={hostId} className="flex items-start gap-2">
          <input type="checkbox" className="mt-0.5" disabled={state !== "ready"} checked={hostIds.includes(hostId)}
            onChange={event => setOff(event.target.checked ? off.filter(id => id !== hostId) : [...off, hostId])} />
          <span className="min-w-0 [overflow-wrap:anywhere]">{name}
            {state !== "ready" && <span className="block text-xs text-muted-foreground">{state === "missing" ? t.missing : t.silent}</span>}</span>
        </label>)}
      </fieldset>
      {hostIds.length > 0 && <div className="space-y-1">
        <label className="flex flex-col gap-2"><span className="font-medium">{t.exit}</span>
          {exits.length > 0 && <select className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm text-foreground" disabled={busy}
            value={exit!.id} onChange={event => setPicked(event.target.value)}>
            {exits.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
          </select>}
        </label>
        {exits.length > 0 ? <p className="text-xs text-muted-foreground">{t.exitHelp}</p> : <>
          <p role="alert" className="text-destructive-text">{t.noExit}</p>
          {status.exits.length > 0 && <ul className="space-y-1 text-xs [overflow-wrap:anywhere]">
            {status.exits.map(({ id, label, free, holder }) => <li key={id}>{label}: {free ? t.exitNotEverywhere : holder === null ? t.exitOutside : nameAccount(holder)}</li>)}
          </ul>}
          <p className="text-xs text-muted-foreground">{t.moreExits}</p>
        </>}
      </div>}
      {error !== null && <p role="alert" className="text-destructive-text">{t.connectErrors[error]}</p>}
    </div>
  </DialogFrame>;
}

function Steps({ account, status, rpc, refresh, time, nameAccount, link, refused, signIn, close }: Omit<DialogProps, "accountId"> & { account: AgyAccountView; refused: Refused }) {
  const t = useCopy().agyConnection;
  const { accountId } = account;
  const { busy, failed, run } = useActions({ accountId, exitId: account.exit?.id ?? null, rpc, refresh, refused });
  const signInOn = (hostId: string) => {
    const machine = account.machines.find(item => item.hostId === hostId);
    return machine ? { hostId, again: hasSignIn(machine), was: machine.check?.seen ?? null } : null;
  };
  const [signing, setSigning] = useState(() => signIn ? signInOn(signIn) : null);
  /** The sign-in that a new one has just replaced. */
  const [renewed, setRenewed] = useState<{ hostId: string; was: string | null } | null>(null);
  const begin = (hostId: string) => { setRenewed(null); setSigning(signInOn(hostId)); };
  /** Machines that the account can still get, over the same exit. */
  const more = account.exit === null || account.machines.some(({ state }) => state === "legacy") ? []
    : status.machines.filter(machine => machine.state === "ready" && !account.machines.some(({ hostId }) => hostId === machine.hostId) &&
      status.exits.some(exit => exit.id === account.exit!.id && exit.hostIds.includes(machine.hostId)));
  const current = account.machines.find(machine => agyNextStep(machine) !== null && failed[machine.hostId] !== INSTALLER);
  const finished = account.machines.length > 0 && account.machines.every(machine => machine.accepted && agyNextStep(machine) === null && machine.state !== null);
  const signedIn = async ({ hostId, again, was }: NonNullable<typeof signing>, already: boolean) => {
    const checked = await run(hostId, "check");
    if (checked && again && !already) setRenewed({ hostId, was });
    setSigning(null);
  };
  return <DialogFrame title={t.accountTitle(nameAccount(accountId))} className="sm:max-w-xl"
    footer={<Button variant={finished ? undefined : "outline"} onClick={close}>{finished || account.machines.length === 0 ? t.done : t.later}</Button>}>
    <div className="space-y-4 text-sm">
      {finished ? <p role="status" className="text-base font-semibold">{t.finished}</p> : account.machines.some(({ accepted }) => !accepted) && <p className="text-muted-foreground">{t.offUntil}</p>}
      {account.machines.length === 0 && <p>{t.unknownHere}</p>}
      {account.exit && <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{t.exitOf(account.exit.label)}</p>}
      <ol className="space-y-3">
        {account.machines.map(machine => {
          const { hostId } = machine, step = agyNextStep(machine), working = busy?.hostId === hostId ? busy.action : null;
          return <li key={hostId} className="space-y-2 rounded-lg border border-border p-3">
            <h3 className="font-medium [overflow-wrap:anywhere]">{nameOf(status, hostId)}</h3>
            {signing?.hostId === hostId ? <SignIn key={hostId} rpc={rpc} again={signing.again} place={place(accountId, machine)} name={nameOf(status, hostId)} link={link}
              signedIn={already => signedIn(signing, already)} close={() => setSigning(null)} /> : <>
              <MachineFacts machine={machine} status={status} time={time} />
              {renewed?.hostId === hostId && machine.check?.login === "ok" && <div role="status" className="space-y-1 text-xs">
                {renewed.was !== null && machine.check.email !== null && machine.check.email !== renewed.was &&
                  <p className="text-warning-text [overflow-wrap:anywhere]">{t.otherNow(machine.check.email, renewed.was)}</p>}
                <p className="text-muted-foreground">{t.openChats}</p>
              </div>}
              <Refusal code={failed[hostId]} />
              {failed[hostId] === INSTALLER ? <Button size="sm" variant="outline" disabled={busy !== null || signing !== null} onClick={() => void run(hostId, "check")}>{t.actions.check}</Button>
                : step !== null && machine !== current && !hasSignIn(machine) ? <p className="text-xs text-muted-foreground">{t.waits}</p>
                : step !== null ? <Button size="sm" disabled={busy !== null || signing !== null} onClick={() => step === "login" ? begin(hostId) : void run(hostId, step)}>
                  {working !== null ? t.working[working] : t.actions[step === "login" && hasSignIn(machine) ? "loginAgain" : step]}</Button>
                : machine.state === "signed-in" && <Button size="sm" variant="outline" disabled={busy !== null || signing !== null} onClick={() => begin(hostId)}>{t.actions.loginAgain}</Button>}
            </>}
          </li>;
        })}
      </ol>
      {finished && more.map(({ hostId, name }) => <Button key={hostId} size="sm" variant="outline" disabled={busy !== null || signing !== null}
        onClick={() => void run(hostId, "create")}>{busy?.hostId === hostId ? t.working.create : t.addMachine(name)}</Button>)}
      {more.map(({ hostId }) => <Refusal key={hostId} code={failed[hostId]} />)}
    </div>
  </DialogFrame>;
}

function SignIn({ rpc, again: renews, place, name, link, signedIn, close }: {
  rpc: AgyConnectionRpc; again: boolean; place: AgyPlace; name: string; link: (url: string) => ReactNode; signedIn: (already: boolean) => Promise<void>; close: () => void;
}) {
  const t = useCopy().agyConnection, common = useCopy().common;
  const { step, failure, refusal, pasted, paste, sending, already, submit, again } = useHostLogin({
    start: () => rpc.start({ ...place, again: renews }), progress: loginId => rpc.progress({ ...place, loginId }),
    submit: (loginId, text) => rpc.submit({ ...place, loginId, pasted: text }), cancel: loginId => rpc.cancel({ ...place, loginId }),
  }, signedIn);
  const address = step?.takes === "address";
  // The check that follows closes this part.
  if (already) return <p role="status">{t.alreadySignedIn}</p>;
  return <div className="space-y-3">
    {failure !== null ? <p role="alert" className="text-destructive-text">{t.failures[failure]}</p> : <>
      <p className="text-muted-foreground">{t.where(name)}</p>
      {step === null ? <p role="status">{t.preparingLink}</p> : <>
        <div className="space-y-2"><p>{t.stepOpen}</p>{link(step.authorizeUrl)}</div>
        <label className="block space-y-2"><span className="block">{address ? t.stepAddress : t.stepCode}</span>
          <Input type="password" autoComplete="off" spellCheck={false} value={pasted} disabled={sending} aria-invalid={refusal === null ? undefined : true}
            onChange={event => paste(event.target.value)} onKeyDown={event => { if (event.key === "Enter") void submit(); }} />
        </label>
        {refusal !== null && <p role="alert" className="text-destructive-text">{refusal === "other-login" ? t.otherLogin : address ? t.notAddress : t.notCode}</p>}
        <p className="text-xs text-muted-foreground">{address ? t.addressHelp : t.codeHelp}</p>
      </>}
    </>}
    <div className="flex flex-wrap gap-2">
      {failure !== null ? <Button size="sm" onClick={again}>{t[REFUSED_ACCOUNT.has(failure) ? "otherAccount" : "again"]}</Button>
        : <Button size="sm" disabled={!step || sending || !pasted.trim()} onClick={() => void submit()}>{sending ? t.sending : t.finish}</Button>}
      <Button size="sm" variant="outline" disabled={sending} onClick={close}>{common.cancel}</Button>
    </div>
  </div>;
}
