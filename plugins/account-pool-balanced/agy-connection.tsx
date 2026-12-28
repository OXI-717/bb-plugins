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
  start: (place: AgyPlace) => Promise<HostLoginStart>;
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
  return wrong || (check === null && !accepted) ? "check" : null;
}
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

/** Runs the actions that need no person, one at a time. */
function useActions({ accountId, exitId, rpc, refresh }: Pick<Shared, "rpc" | "refresh"> & { accountId: string; exitId: string | null }) {
  const [busy, setBusy] = useState<{ hostId: string; action: Action } | null>(null);
  const [failed, setFailed] = useState<{ hostId: string; code: AgyRefusal | "unreachable" } | null>(null);
  const run = async (hostId: string, action: Exclude<Action, "login">) => {
    setBusy({ hostId, action }); setFailed(null);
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
    if (code !== null) setFailed({ hostId, code });
    await refresh();
    setBusy(null);
  };
  return { busy, failed, run };
}

/** The part of an account card: every machine with its sign-in, network, models and hooks. */
export function AgyMachines({ account, signIn, ...shared }: Shared & { account: AgyAccountView; signIn: () => void }) {
  const t = useCopy().agyConnection;
  const { busy, failed, run } = useActions({ ...shared, accountId: account.accountId, exitId: account.exit?.id ?? null });
  return <div className="space-y-4 pb-3">
    {account.exit && <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{t.exitOf(account.exit.label)}</p>}
    {account.machines.map(machine => {
      const step = agyNextStep(machine), working = busy?.hostId === machine.hostId ? busy.action : null;
      return <section key={machine.hostId} aria-label={nameOf(shared.status, machine.hostId)} className="space-y-2">
        <h4 className="text-sm font-medium [overflow-wrap:anywhere]">{nameOf(shared.status, machine.hostId)}</h4>
        <MachineFacts machine={machine} status={shared.status} time={shared.time} />
        {failed?.hostId === machine.hostId && <p role="alert" className="text-xs text-destructive-text">{t.refusals[failed.code]}</p>}
        {machine.state !== null && <div className="flex flex-wrap gap-2">
          {step !== null && step !== "check" && !waitsForInstaller(failed, machine.hostId) && <Button size="sm" disabled={busy !== null} onClick={() => step === "login" ? signIn() : void run(machine.hostId, step)}>
            {working !== null && working !== "check" ? t.working[working] : t.actions[step === "login" && machine.accepted ? "loginAgain" : step]}</Button>}
          {machine.state !== "absent" && <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void run(machine.hostId, "check")}>
            {working === "check" ? t.working.check : t.actions.check}</Button>}
        </div>}
      </section>;
    })}
  </div>;
}
/** Opens by itself when something needs the owner. It never closes by itself: what a repair did is read right here. */
export function AgyMachinesBlock({ attention, content }: { attention: boolean; content: ReactNode }) {
  const t = useCopy().agyConnection;
  const [open, setOpen] = useState(attention);
  useEffect(() => { if (attention) setOpen(true); }, [attention]);
  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t.section} <span>{t[attention ? "attention" : "good"]}</span></summary>
    {content}
  </details>;
}
export const agyAttention = (account: AgyAccountView) => account.machines.some(machine => agyNextStep(machine) !== null);
/** Another click on the same button would not help: somebody else repairs this. */
const waitsForInstaller = (failed: { hostId: string; code: string } | null, hostId: string) => failed?.hostId === hostId && failed.code === "repair-by-installer";
const nameOf = (status: AgyStatus, hostId: string) => status.machines.find(machine => machine.hostId === hostId)?.name ?? hostId;

type DialogProps = Shared & {
  /** Null: a new account. */
  accountId: string | null;
  nameAccount: (accountId: string) => string;
  /** The link with its buttons, as in the other sign-ins. */
  link: (url: string) => ReactNode;
  close: () => void;
};
/** Connects an account from the first choice to the last check. Opened again, it goes on where it stopped. Stands in the dialog of the page. */
export function AgyConnectDialog({ accountId, close, ...props }: DialogProps) {
  const [connected, setConnected] = useState(accountId);
  const account = props.status.accounts.find(item => item.accountId === connected);
  if (connected === null) return <Choice {...props} connected={setConnected} close={close} />;
  return account ? <Steps {...props} account={account} close={close} /> : <Gone close={close} />;
}

function Gone({ close }: { close: () => void }) {
  const t = useCopy().agyConnection;
  return <DialogFrame title={t.title} footer={<Button onClick={close}>{t.done}</Button>}><p role="alert" className="text-sm">{t.gone}</p></DialogFrame>;
}

function Choice({ status, rpc, refresh, nameAccount, connected, close }: Omit<DialogProps, "accountId"> & { connected: (accountId: string) => void }) {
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
    if (answer?.state === "saved") return connected(answer.accountId);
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
        {exits.length > 0 ? <p className="text-xs text-muted-foreground">{t.exitHelp}</p> : <p role="alert" className="text-destructive-text">{t.noExit}</p>}
      </div>}
      {error !== null && <p role="alert" className="text-destructive-text">{t.connectErrors[error]}</p>}
    </div>
  </DialogFrame>;
}

function Steps({ account, status, rpc, refresh, time, nameAccount, link, close }: Omit<DialogProps, "accountId"> & { account: AgyAccountView }) {
  const t = useCopy().agyConnection;
  const { accountId } = account;
  const { busy, failed, run } = useActions({ accountId, exitId: account.exit?.id ?? null, rpc, refresh });
  const [signing, setSigning] = useState<string | null>(null);
  /** Machines that the account can still get, over the same exit. */
  const more = account.exit === null || account.machines.some(({ state }) => state === "legacy") ? []
    : status.machines.filter(machine => machine.state === "ready" && !account.machines.some(({ hostId }) => hostId === machine.hostId) &&
      status.exits.some(exit => exit.id === account.exit!.id && exit.hostIds.includes(machine.hostId)));
  const current = account.machines.find(machine => agyNextStep(machine) !== null && !waitsForInstaller(failed, machine.hostId));
  const finished = account.machines.length > 0 && account.machines.every(machine => machine.accepted && agyNextStep(machine) === null && machine.state !== null);
  const signedIn = async (hostId: string) => { await run(hostId, "check"); setSigning(null); };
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
            {signing === hostId ? <SignIn key={hostId} rpc={rpc} place={place(accountId, machine)} name={nameOf(status, hostId)} link={link}
              signedIn={() => signedIn(hostId)} close={() => setSigning(null)} /> : <>
              <MachineFacts machine={machine} status={status} time={time} />
              {failed?.hostId === hostId && <p role="alert" className="text-xs text-destructive-text">{t.refusals[failed.code]}</p>}
              {waitsForInstaller(failed, hostId) ? <Button size="sm" variant="outline" disabled={busy !== null || signing !== null} onClick={() => void run(hostId, "check")}>{t.actions.check}</Button>
                : step !== null && machine !== current ? <p className="text-xs text-muted-foreground">{t.waits}</p>
                : step !== null ? <Button size="sm" disabled={busy !== null || signing !== null} onClick={() => step === "login" ? setSigning(hostId) : void run(hostId, step)}>
                  {working !== null ? t.working[working] : t.actions[step === "login" && machine.accepted ? "loginAgain" : step]}</Button>
                : machine.state === "signed-in" && <Button size="sm" variant="outline" disabled={busy !== null || signing !== null} onClick={() => setSigning(hostId)}>{t.actions.loginAgain}</Button>}
            </>}
          </li>;
        })}
      </ol>
      {finished && more.map(({ hostId, name }) => <Button key={hostId} size="sm" variant="outline" disabled={busy !== null || signing !== null}
        onClick={() => void run(hostId, "create")}>{busy?.hostId === hostId ? t.working.create : t.addMachine(name)}</Button>)}
      {failed !== null && !account.machines.some(({ hostId }) => hostId === failed.hostId) && <p role="alert" className="text-destructive-text">{t.refusals[failed.code]}</p>}
    </div>
  </DialogFrame>;
}

function SignIn({ rpc, place, name, link, signedIn, close }: {
  rpc: AgyConnectionRpc; place: AgyPlace; name: string; link: (url: string) => ReactNode; signedIn: () => Promise<void>; close: () => void;
}) {
  const t = useCopy().agyConnection, common = useCopy().common;
  const { step, failure, refusal, pasted, paste, sending, already, submit, again } = useHostLogin({
    start: () => rpc.start(place), progress: loginId => rpc.progress({ ...place, loginId }),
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
