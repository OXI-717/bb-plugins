import { useEffect, useId, useRef, useState } from "react";
import type { RemoteSubscriptionInput, RemoteSubscriptionStatus } from "./src/subscription-wire.js";
import { AccountRowStatus } from "./account-list-row";
import type { Copy } from "./copy";
import { serverText } from "./server-text";
import { Button } from "./ui/components/ui/button";
import { useCopy } from "./use-copy";

type Provider = RemoteSubscriptionStatus["providers"][number];
type Connected = Exclude<RemoteSubscriptionStatus["state"], "none">;

const STATE_DOT: Record<Connected, string> = {
  active: "bg-success",
  unavailable: "bg-warning",
  unauthorized: "bg-destructive",
  conflict: "bg-warning",
  damaged: "bg-destructive",
};
const PROVIDER: Record<Provider["id"], string> = { codex: "Codex" };
/** A live check before a turn may find the pool working again before the next full check updates its models. */
const offer = (provider: Provider, state: RemoteSubscriptionStatus["state"], t: Copy["remoteSubscription"]) =>
  provider.available ? t.modelCount(provider.models.length)
    : state === "active" ? t.availableNoModels : t.unavailableNow;

export const NO_SUBSCRIPTION: RemoteSubscriptionStatus = { state: "none", url: null, checkedAt: null, providers: [] };
/** The external pool decides about Codex here: it serves it, or keeps it closed. */
export const subscriptionEngaged = (subscription: RemoteSubscriptionStatus | undefined) =>
  subscription !== undefined && subscription.state !== "none" && subscription.state !== "conflict";

function explanation(state: Connected, occupied: boolean, t: Copy["remoteSubscription"]): string | null {
  switch (state) {
    case "active": return null;
    case "unavailable": return t.explanations.unavailable;
    case "unauthorized": return t.explanations.unauthorized;
    case "damaged": return t.explanations.damaged;
    case "conflict": return occupied ? t.explanations.conflictOccupied : t.explanations.conflictEmpty;
  }
}

type Notice =
  | { kind: "connected" | "tokenAccepted" | "tokenAcceptedUnavailable" | "checkedUnavailable" | "disconnected" }
  | { kind: "checkedAvailable"; count: number };
type SubError = { kind: "generic" } | { kind: "server"; text: string };

function CredentialForm({ address, pending, focus, submit, cancel }: {
  /** The connected pool when only its credential is replaced. */
  address: string | null;
  pending: boolean;
  focus: boolean;
  submit: (input: RemoteSubscriptionInput) => void;
  cancel?: () => void;
}) {
  const t = useCopy();
  const [url, setUrl] = useState(address ?? "");
  const [filled, setFilled] = useState(false);
  return <form className="grid gap-3" autoComplete="off" onSubmit={event => {
    event.preventDefault();
    const field = event.currentTarget.elements.namedItem("clientToken") as HTMLInputElement;
    const token = field.value.trim();
    field.value = "";
    setFilled(false);
    if (token && url.trim() && !pending) submit({ url: url.trim(), token });
  }}>
    {address === null && <label className="pool-settings-field">{t.remoteSubscription.poolUrl}
      <input className="pool-settings-control pool-settings-wide" type="text" inputMode="url" placeholder="https://pool.example"
        autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={512} autoFocus={focus} disabled={pending}
        value={url} onChange={event => setUrl(event.target.value)} />
    </label>}
    <label className="pool-settings-field">{t.remoteCodex.clientToken}
      <input className="pool-settings-control pool-settings-wide" name="clientToken" type="password"
        autoComplete="new-password" maxLength={256} autoFocus={focus && address !== null} disabled={pending}
        onChange={event => setFilled(!!event.target.value.trim())} />
    </label>
    <div className="flex flex-wrap gap-2">
      <Button type="submit" disabled={!filled || !url.trim() || pending}>
        {pending ? t.common.checking : address === null ? t.remoteSubscription.connect : t.remoteCodex.saveToken}
      </Button>
      {cancel && <Button type="button" variant="outline" disabled={pending} onClick={cancel}>{t.common.cancel}</Button>}
    </div>
  </form>;
}

export function RemoteSubscriptionPanel({ state: subscription, occupied, expanded, time, set, refresh, clear, settled }: {
  state: RemoteSubscriptionStatus;
  /** This BB has local Codex accounts. The owner removes them before connecting a pool. */
  occupied: boolean;
  /** An empty pool shows the form at once. Otherwise one button opens it. */
  expanded: boolean;
  time: (timestamp: number) => string;
  set: (input: RemoteSubscriptionInput) => Promise<RemoteSubscriptionStatus>;
  refresh: () => Promise<RemoteSubscriptionStatus>;
  clear: () => Promise<RemoteSubscriptionStatus>;
  /** Rereads the page after every answer, a refusal included: it may have changed what the server holds. */
  settled: () => Promise<void>;
}) {
  const t = useCopy();
  const rs = t.remoteSubscription;
  const title = useId();
  const [view, setView] = useState<"connect" | "token" | "disconnect" | null>(null);
  const [pending, setPending] = useState<"set" | "refresh" | "clear" | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [error, setError] = useState<SubError | null>(null);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  // A background refresh may briefly lose the "empty pool" evidence. Keep the form that is being filled in.
  useEffect(() => { if (expanded) setView(current => current ?? "connect"); }, [expanded]);
  const { state, url, checkedAt, providers } = subscription;
  const open = (next: typeof view) => { setNotice(null); setError(null); setView(next); };

  async function run(kind: NonNullable<typeof pending>, action: () => Promise<Notice>, credential?: string) {
    setPending(kind);
    setNotice(null);
    setError(null);
    let done: Notice | null = null;
    let failed: SubError | null = null;
    try { done = await action(); }
    catch (failure) {
      const text = failure instanceof Error ? failure.message : "";
      failed = !text || (credential && text.includes(credential)) ? { kind: "generic" } : { kind: "server", text };
    }
    await settled();
    if (!live.current) return;
    setPending(null);
    setNotice(done);
    setError(failed);
    if (done) setView(null);
  }
  const connect = (input: RemoteSubscriptionInput) => void run("set", async (): Promise<Notice> => (await set(input)).state === "active"
    ? { kind: url === null ? "connected" : "tokenAccepted" }
    : { kind: "tokenAcceptedUnavailable" }, input.token);
  const check = () => void run("refresh", async (): Promise<Notice> => {
    const next = await refresh();
    const codex = next.providers.find(provider => provider.id === "codex");
    return codex?.available ? { kind: "checkedAvailable", count: codex.models.length } : { kind: "checkedUnavailable" };
  });
  const disconnect = () => void run("clear", async (): Promise<Notice> => { await clear(); return { kind: "disconnected" }; });

  const reason = state === "none" ? null : explanation(state, occupied, rs);
  // Another tab may connect or disconnect at any time, so an open step counts only where it still makes sense.
  const confirming = view === "disconnect" && state !== "none";
  const replacing = view === "token" && url !== null;
  const form = state === "damaged" ? !confirming : state === "none" && !occupied && (expanded || view === "connect");
  const noticeText = notice === null ? null
    : notice.kind === "checkedAvailable" ? rs.checkedAvailable(rs.modelCount(notice.count)) : rs[notice.kind];
  const errorText = error === null ? null
    : error.kind === "generic" ? rs.genericError : serverText(t, error.text);
  return <section aria-labelledby={title} className="pool-settings pool-subscription space-y-3">
    <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
      <div className="min-w-0">
        <h2 id={title} className="text-sm font-semibold text-foreground">{rs.title}</h2>
        <p className="mt-0.5 text-xs leading-snug text-subtle-foreground/75">{subscriptionEngaged(subscription) ? rs.engagedHelp : rs.idleHelp}</p>
      </div>
      {state !== "none" && <div className="shrink-0 text-xs"><AccountRowStatus label={rs.states[state]} dot={STATE_DOT[state]} /></div>}
    </div>
    <div className="grid gap-3 border-t border-border pt-3">
      {url !== null && <div className="grid gap-1">
        <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">{url}</p>
        {providers.map(provider => <p key={provider.id} className="text-sm">{PROVIDER[provider.id]}: {offer(provider, state, rs)}</p>)}
        {checkedAt !== null && <p className="pool-settings-help">{rs.checkedAt(time(checkedAt))}</p>}
      </div>}
      {reason && <p className="text-sm">{reason}</p>}
      {state === "none" && occupied && <p className="pool-settings-help">{rs.localOccupiedHelp}</p>}
      {noticeText && <p role="status" className="text-sm">{noticeText}</p>}
      {errorText && <p role="alert" className="text-sm text-destructive-text [overflow-wrap:anywhere]">{errorText}</p>}
      {state === "none" && !occupied && !form && <div>
        <Button type="button" variant="outline" onClick={() => open("connect")}>{rs.connectButton}</Button>
      </div>}
      {form && <CredentialForm key="connect" address={null} pending={pending === "set"} focus={view === "connect" && !expanded}
        submit={connect} cancel={view === "connect" && !expanded ? () => open(null) : undefined} />}
      {replacing && <CredentialForm key="token" address={url} pending={pending === "set"} focus
        submit={connect} cancel={() => open(null)} />}
      {state !== "none" && !confirming && !replacing && <div className="flex flex-wrap gap-2">
        {state !== "damaged" && !(state === "conflict" && occupied) && <Button type="button" variant="outline" disabled={pending !== null} onClick={check}>
          {pending === "refresh" ? t.common.checking : rs.checkAndRefresh}
        </Button>}
        {url !== null && state !== "conflict" && <Button type="button" variant="outline" disabled={pending !== null} onClick={() => open("token")}>{rs.updateToken}</Button>}
        <Button type="button" variant="outline" disabled={pending !== null} onClick={() => open("disconnect")}>{rs.disconnect}</Button>
      </div>}
      {confirming && <div role="group" aria-label={rs.confirmDisconnectAria} className="grid gap-3 rounded-md border border-border px-3 py-3">
        <p className="text-sm">{state === "conflict" ? rs.confirmConflict : rs.confirmActive}</p>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="destructive" disabled={pending !== null} onClick={disconnect}>
            {pending === "clear" ? rs.disconnecting : rs.confirmDisconnectButton}
          </Button>
          <Button type="button" variant="outline" autoFocus disabled={pending !== null} onClick={() => open(null)}>{t.common.cancel}</Button>
        </div>
      </div>}
    </div>
  </section>;
}

/** What the Codex card shows instead of accounts while the external pool decides about Codex. */
export function RemoteSubscriptionSummary({ state: subscription }: { state: RemoteSubscriptionStatus }) {
  const rs = useCopy().remoteSubscription;
  const codex = subscription.providers.find(provider => provider.id === "codex");
  if (subscription.state === "none") return null;
  return <div className="grid gap-1.5 py-3 text-sm">
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">
        {subscription.url?.replace(/^https:\/\//, "").replace(/\/v1$/, "") ?? rs.externalPoolFallback}
      </span>
      <span className="text-xs"><AccountRowStatus label={rs.states[subscription.state]} dot={STATE_DOT[subscription.state]} /></span>
    </div>
    {codex && <p>{offer(codex, subscription.state, rs)}</p>}
    {!!codex?.models.length && <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{codex.models.join(", ")}</p>}
    <p className="text-xs text-muted-foreground">{rs.summaryHelp}</p>
  </div>;
}
