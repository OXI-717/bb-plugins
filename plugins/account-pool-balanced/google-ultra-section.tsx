import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "./ui/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./ui/components/ui/collapsible";
import { Dialog } from "./ui/components/ui/dialog";
import { Icon } from "./ui/components/ui/icon";
import { Input } from "./ui/components/ui/input";
import { Switch } from "./ui/components/ui/switch";
import { DialogFrame } from "./dialog-frame";
import { useKeptData } from "./kept-data";
import type { GoogleUltraChange, GoogleUltraInfo, GoogleUltraStatus } from "./src/google-ultra-wire.js";
import type { HostLoginAnswer, HostLoginFailure, HostLoginProgress, HostLoginRefusal, HostLoginStart } from "./src/host-login-wire.js";
import { useCopy } from "./use-copy";

/** Google asks for a new sign-in every seven days. */
const LOGIN_TERM_MS = 7 * 24 * 60 * 60_000;
const PROGRESS_MS = 3_000;
/** When to ask again while a machine has not told whether it has the client. */
const ASK_AGAIN_MS = [60_000, 5 * 60_000, 15 * 60_000];
/** Google said no to the account. Its page asks for the account anew each time. */
const REFUSED: ReadonlySet<string> = new Set<HostLoginFailure>(["declined", "admin-blocked", "account-not-allowed", "no-access"]);

type Login = { hostId: string; loginId: string };
export interface GoogleUltraRpc {
  status: () => Promise<GoogleUltraStatus>;
  projects: () => Promise<Array<{ id: string; name: string }>>;
  start: (hostId: string) => Promise<HostLoginStart>;
  progress: (login: Login) => Promise<HostLoginProgress>;
  submit: (input: Login & { pasted: string }) => Promise<HostLoginAnswer>;
  cancel: (login: Login) => Promise<unknown>;
  setProject: (input: { hostId: string; projectId: string; enabled: boolean }) => Promise<GoogleUltraChange>;
  logout: (hostId: string) => Promise<GoogleUltraChange>;
}
export interface GoogleUltraProps {
  rpc: GoogleUltraRpc;
  time: (at: number) => string;
  /** The link with its buttons, as in the other sign-ins. */
  link: (url: string) => ReactNode;
}

const foreign = (login: GoogleUltraInfo["login"]) => login?.email != null && !/@(gmail|googlemail)\.com$/i.test(login.email);

/** The Google AI Ultra plan in OpenCode. Its requests do not go through the pool: only the sign-in and the list of projects are here. */
export function GoogleUltraSection({ rpc, time, link }: GoogleUltraProps) {
  const t = useCopy().googleUltra;
  // Each reading starts the client's launcher on every machine, so the page asks once and after its own changes.
  const read = useKeptData(rpc.status, { poll: false });
  const asked = useRef(0), { data, refresh } = read;
  useEffect(() => {
    if (!data?.unanswered || asked.current >= ASK_AGAIN_MS.length) return;
    const timer = setTimeout(() => { asked.current++; void refresh(); }, ASK_AGAIN_MS[asked.current]);
    return () => clearTimeout(timer);
  }, [data, refresh]);
  const [chosen, setChosen] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"login" | "logout" | null>(null);
  const machines = read.data?.machines ?? [];
  const machine = machines.find(({ hostId }) => hostId === chosen) ?? machines[0];
  if (!machine) return null;
  const { info } = machine, login = info?.login ?? null;
  const until = login?.at == null ? null : login.at + LOGIN_TERM_MS;
  const over = until !== null && until <= Date.now();
  // A damaged list has its own message.
  const next = info?.projects == null ? null : info.projects.length === 0 ? t.noProjects : login !== null && !over ? t.nextChat : null;
  return <section aria-label={t.title} className="space-y-3">
    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
      <div className="min-w-0">
        <h2 className="text-sm font-semibold text-foreground">{t.title}</h2>
        <p className="mt-0.5 text-xs leading-snug text-subtle-foreground/75">{t.description}</p>
      </div>
      {machines.length > 1 && <label className="flex shrink-0 items-center gap-2 self-start text-xs text-muted-foreground">{t.machine}
        <select className="h-8 max-w-48 rounded-md border border-input bg-background px-2 text-sm text-foreground" value={machine.hostId} onChange={event => setChosen(event.target.value)}>
          {machines.map(({ hostId, name }) => <option key={hostId} value={hostId}>{name}</option>)}
        </select>
      </label>}
    </div>
    <div className="space-y-4 border-t border-border pt-3 text-sm">
      {info === null ? <p role="status" className="flex flex-wrap items-center gap-2">{t.silent(machine.name)}
        <Button size="sm" variant="outline" onClick={() => void read.refresh()}>{t.retry}</Button></p> : <>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 space-y-1">
            <p className="flex items-center gap-2 font-medium">
              <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${login === null ? "bg-muted-foreground" : over ? "bg-warning" : "bg-success"}`} />
              <span role="status">{login === null ? t.none : until === null ? t.undated : over ? t.over(time(until)) : t.until(time(until))}</span>
            </p>
            <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{login?.email ? `${login.email} · ${machine.name}` : machine.name}</p>
            {login === null ? <p className="text-xs text-muted-foreground">{t.personalOnly}</p>
              : <p className="text-xs text-muted-foreground">{t.weekly}</p>}
            {foreign(login) && <p className="text-xs text-warning-text">{t.foreign}</p>}
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            <Button size="sm" variant={login === null || over ? undefined : "outline"} onClick={() => setDialog("login")}>{login === null ? t.signIn : t.signInAgain}</Button>
            {login !== null && <Button size="sm" variant="outline" onClick={() => setDialog("logout")}>{t.signOut}</Button>}
          </div>
        </div>
        {next !== null && <p className="text-xs font-medium">{next}</p>}
        <ProjectList key={machine.hostId} allowed={info.projects} load={rpc.projects} refresh={read.refresh}
          save={(projectId, enabled) => rpc.setProject({ hostId: machine.hostId, projectId, enabled })} />
      </>}
    </div>
    <Dialog open={dialog !== null} onOpenChange={open => { if (!open) setDialog(null); }}>
      {dialog === "login" && <LoginDialog hostId={machine.hostId} name={machine.name} rpc={rpc} link={link} signedIn={read.refresh} close={() => setDialog(null)}
        result={login === null ? null : <>
          <p className="[overflow-wrap:anywhere]">{[login.email, until === null ? null : t.until(time(until))].filter(Boolean).join(" · ")}</p>
          {foreign(login) && <p className="text-warning-text">{t.foreign}</p>}
          {next !== null && <p className="font-medium">{next}</p>}
        </>} />}
      {dialog === "logout" && <LogoutDialog name={machine.name} logout={() => rpc.logout(machine.hostId)} settled={read.refresh} close={() => setDialog(null)} />}
    </Dialog>
  </section>;
}

function ProjectList({ allowed, load, save, refresh }: {
  allowed: string[] | null;
  load: GoogleUltraRpc["projects"];
  save: (projectId: string, enabled: boolean) => Promise<GoogleUltraChange>;
  refresh: () => Promise<void>;
}) {
  const t = useCopy().googleUltra;
  const [open, setOpen] = useState(false);
  const { data: catalog, error: unnamed } = useKeptData(load, { key: open ? "open" : null, poll: false });
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<"listUnusable" | "saveError" | null>(null);
  const names = new Map(catalog?.map(({ id, name }) => [id, name]));
  const rows = [...new Set([...names.keys(), ...allowed ?? []])]
    .map(id => ({ id, name: names.get(id) ?? (catalog ? t.unknownProject(id) : id) }))
    .sort((a, b) => Number(!names.has(a.id)) - Number(!names.has(b.id)) || a.name.localeCompare(b.name));
  const change = async (id: string, enabled: boolean) => {
    setSaving(id); setError(null);
    try {
      const result = await save(id, enabled);
      if (result.state === "refused") setError(result.code === "list-unusable" ? "listUnusable" : "saveError");
    } catch { setError("saveError"); }
    await refresh();
    setSaving(null);
  };
  return <div className="space-y-2">
    {allowed === null ? <p role="alert" className="text-xs text-destructive-text">{t.listUnusable}</p>
      : <Collapsible open={open} onOpenChange={setOpen} className="rounded-lg border border-border px-4">
        <CollapsibleTrigger className="flex w-full items-center gap-2 py-2.5 text-left text-sm font-medium text-foreground">
          <Icon name="ChevronRight" className="size-4 shrink-0 transition-transform [[data-state=open]>&]:rotate-90" />
          {t.projects(allowed.length)}
        </CollapsibleTrigger>
        <CollapsibleContent className="space-y-2 border-t border-border py-3">
          <p className="rounded-md border border-warning/40 p-3 text-xs leading-relaxed">{t.training}</p>
          {unnamed !== null && <p role="alert" className="text-xs text-destructive-text">{t.catalogError}</p>}
          <ul className="max-h-80 divide-y divide-border overflow-y-auto">
            {rows.map(({ id, name }) => <li key={id} className="flex min-h-11 items-center justify-between gap-3 py-1.5 pr-1">
              <span className="min-w-0 [overflow-wrap:anywhere]">{name}</span>
              <Switch checked={allowed.includes(id)} disabled={saving !== null} aria-label={t.allowAria(name)} onCheckedChange={enabled => void change(id, enabled)} />
            </li>)}
          </ul>
        </CollapsibleContent>
      </Collapsible>}
    {error !== null && <p role="alert" className="text-xs text-destructive-text">{t[error]}</p>}
  </div>;
}

function LoginDialog({ hostId, name, rpc, link, signedIn, result, close }: {
  hostId: string; name: string; rpc: GoogleUltraRpc; link: (url: string) => ReactNode;
  signedIn: () => Promise<void>; result: ReactNode; close: () => void;
}) {
  const t = useCopy().googleUltra, common = useCopy().common;
  const [attempt, setAttempt] = useState(0);
  const [step, setStep] = useState<Extract<HostLoginStart, { state: "started" }> | null>(null);
  const [failure, setFailure] = useState<HostLoginFailure | "unreachable" | null>(null);
  const [refusal, setRefusal] = useState<HostLoginRefusal | null>(null);
  const [address, setAddress] = useState("");
  const [sending, setSending] = useState(false);
  const [done, setDone] = useState(false);
  const access = useRef({ rpc, signedIn }); access.current = { rpc, signedIn };
  const busy = useRef(false);
  /** The sign-in that still waits on the machine. */
  const open = useRef<Login | null>(null);
  const settle = async (answer: HostLoginAnswer) => {
    if (answer.state === "refused") return setRefusal(answer.reason);
    open.current = null;
    if (answer.state === "failed") { setStep(null); setFailure(answer.reason); }
    if (answer.state === "complete") { await access.current.signedIn(); setDone(true); }
  };
  const settled = useRef(settle); settled.current = settle;
  useEffect(() => {
    let live = true, timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = (which: Login) => void access.current.rpc.cancel(which).catch(() => undefined);
    const watch = (which: Login) => {
      timer = setTimeout(async () => {
        // The answer to a sent address tells more than this question.
        const progress = busy.current ? null : await access.current.rpc.progress(which).catch(() => null);
        if (!live || open.current !== which) return;
        if (progress === null || progress.state === "waiting" || busy.current) return watch(which);
        await settled.current(progress);
      }, PROGRESS_MS);
    };
    setStep(null); setFailure(null); setRefusal(null); setAddress("");
    access.current.rpc.start(hostId).then(answer => {
      const which = answer.state === "started" ? { hostId, loginId: answer.loginId } : null;
      if (!live) { if (which) cancel(which); return; }
      if (answer.state === "failed") return setFailure(answer.reason);
      open.current = which;
      setStep(answer);
      watch(which!);
    }, () => { if (live) setFailure("unreachable"); });
    return () => {
      live = false; clearTimeout(timer);
      if (open.current) cancel(open.current);
      open.current = null;
    };
  }, [hostId, attempt]);
  const submit = async () => {
    if (!step || busy.current) return;
    busy.current = true; setSending(true); setRefusal(null);
    const text = address.trim();
    setAddress("");
    await settle(await rpc.submit({ hostId, loginId: step.loginId, pasted: text }).catch((): HostLoginAnswer => ({ state: "failed", reason: "no-answer" })));
    busy.current = false; setSending(false);
  };
  return <DialogFrame title={t.loginTitle} className="sm:max-w-xl" footer={done ? <Button onClick={close}>{t.done}</Button> : <>
    <Button variant="outline" onClick={close}>{common.cancel}</Button>
    {failure !== null ? <Button onClick={() => setAttempt(attempt + 1)}>{t[REFUSED.has(failure) ? "otherAccount" : "again"]}</Button>
      : <Button disabled={!step || sending || !address.trim()} onClick={() => void submit()}>{sending ? t.sending : t.finish}</Button>}
  </>}>
    <div className="space-y-4 text-sm">
      {done ? <div role="status" className="space-y-1"><h3 className="text-base font-semibold">{t.signedIn}</h3>{result}<p className="text-muted-foreground">{t.planUnchecked}</p></div>
        : failure !== null ? <p role="alert" className="text-destructive-text">{t.failures[failure]}</p>
        : <>
          <p className="text-muted-foreground">{t.where(name)} {t.personalOnly}</p>
          {step === null ? <p role="status">{t.preparing}</p> : <>
            <div className="space-y-2"><p>{t.stepOpen}</p>{link(step.authorizeUrl)}</div>
            <div className="space-y-2">
              <label className="block space-y-2"><span className="block">{t.stepPaste}</span>
                <Input type="password" autoComplete="off" spellCheck={false} placeholder="http://127.0.0.1:…" value={address} disabled={sending}
                  aria-invalid={refusal === null ? undefined : true}
                  onChange={event => { setAddress(event.target.value); setRefusal(null); }}
                  onKeyDown={event => { if (event.key === "Enter" && address.trim()) void submit(); }} />
              </label>
              {refusal !== null && <p role="alert" className="text-destructive-text">{t.refusals[refusal]}</p>}
              <p className="text-xs text-muted-foreground">{t.brokenPage}</p>
              <p className="text-xs text-muted-foreground">{t.noReturn}</p>
            </div>
          </>}
        </>}
    </div>
  </DialogFrame>;
}

function LogoutDialog({ name, logout, settled, close }: { name: string; logout: () => Promise<GoogleUltraChange>; settled: () => Promise<void>; close: () => void }) {
  const t = useCopy().googleUltra, common = useCopy().common;
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const run = async () => {
    setBusy(true); setFailed(false);
    const answer = await logout().catch(() => null);
    await settled();
    if (answer?.state === "done") return close();
    setBusy(false); setFailed(true);
  };
  return <DialogFrame title={t.signOut} footer={<>
    <Button variant="outline" disabled={busy} onClick={close}>{common.cancel}</Button>
    <Button disabled={busy} onClick={() => void run()}>{busy ? t.signingOut : t.signOutConfirm}</Button>
  </>}>
    <p className="text-sm">{t.signOutHelp(name)}</p>
    {failed && <p role="alert" className="text-sm text-destructive-text">{t.signOutFailed}</p>}
  </DialogFrame>;
}
