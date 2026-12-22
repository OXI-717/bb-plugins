import { useEffect, useId, useRef, useState } from "react";
import type { RemoteSubscriptionInput, RemoteSubscriptionStatus } from "./src/subscription-wire.js";
import { AccountRowStatus } from "./account-list-row";
import { Button } from "./ui/components/ui/button";

type Provider = RemoteSubscriptionStatus["providers"][number];
type Connected = Exclude<RemoteSubscriptionStatus["state"], "none">;

const STATE: Record<Connected, { label: string; dot: string }> = {
  active: { label: "Подключён", dot: "bg-success" },
  unavailable: { label: "Недоступен", dot: "bg-warning" },
  unauthorized: { label: "Токен не принят", dot: "bg-destructive" },
  conflict: { label: "Не действует", dot: "bg-warning" },
  damaged: { label: "Файл повреждён", dot: "bg-destructive" },
};
const PROVIDER: Record<Provider["id"], string> = { codex: "Codex" };
const MODEL_WORD: Partial<Record<Intl.LDMLPluralRule, string>> = { one: "модель", few: "модели", many: "моделей" };
const plural = new Intl.PluralRules("ru");
const modelCount = (count: number) => `${count} ${MODEL_WORD[plural.select(count)] ?? "модели"}`;
/** A live check before a turn may find the pool working again before the next full check updates its models. */
const offer = (provider: Provider, state: RemoteSubscriptionStatus["state"]) => provider.available ? modelCount(provider.models.length)
  : state === "active" ? "доступен, список моделей ещё не получен" : "сейчас недоступен";

export const NO_SUBSCRIPTION: RemoteSubscriptionStatus = { state: "none", url: null, checkedAt: null, providers: [] };
/** The external pool decides about Codex here: it serves it, or keeps it closed. */
export const subscriptionEngaged = (subscription: RemoteSubscriptionStatus | undefined) =>
  subscription !== undefined && subscription.state !== "none" && subscription.state !== "conflict";

function explanation(state: Connected, occupied: boolean): string | null {
  switch (state) {
    case "active": return null;
    case "unavailable": return "Внешний пул не отвечает, Codex в нём временно недоступен или соединение остановила защита сети на этом BB. Новые задачи Codex пока не запустятся. Точную причину покажет «Проверить и обновить».";
    case "unauthorized": return "Внешний пул не принимает токен: его отозвали или заменили. Codex закрыт, пока вы не сохраните новый токен.";
    case "damaged": return "Файл подписки повреждён или открыт другим пользователям сервера. Codex закрыт. Подключите внешний пул заново или отключите подписку.";
    case "conflict": return occupied
      ? "На этом BB есть локальные аккаунты Codex, поэтому подписка не действует: Codex работает через них. Удалите эти аккаунты, чтобы перейти на внешний пул, или отключите подписку."
      : "Локальных аккаунтов Codex больше нет. Нажмите «Проверить и обновить», чтобы подписка начала действовать, или отключите её.";
  }
}

function CredentialForm({ address, pending, focus, submit, cancel }: {
  /** The connected pool when only its credential is replaced. */
  address: string | null;
  pending: boolean;
  focus: boolean;
  submit: (input: RemoteSubscriptionInput) => void;
  cancel?: () => void;
}) {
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
    {address === null && <label className="pool-settings-field">Адрес внешнего пула
      <input className="pool-settings-control pool-settings-wide" type="text" inputMode="url" placeholder="https://pool.example"
        autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={512} autoFocus={focus} disabled={pending}
        value={url} onChange={event => setUrl(event.target.value)} />
    </label>}
    <label className="pool-settings-field">Клиентский токен
      <input className="pool-settings-control pool-settings-wide" name="clientToken" type="password"
        autoComplete="new-password" maxLength={256} autoFocus={focus && address !== null} disabled={pending}
        onChange={event => setFilled(!!event.target.value.trim())} />
    </label>
    <div className="flex flex-wrap gap-2">
      <Button type="submit" disabled={!filled || !url.trim() || pending}>
        {pending ? "Проверяю…" : address === null ? "Подключить" : "Сохранить токен"}
      </Button>
      {cancel && <Button type="button" variant="outline" disabled={pending} onClick={cancel}>Отмена</Button>}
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
  const title = useId();
  const [view, setView] = useState<"connect" | "token" | "disconnect" | null>(null);
  const [pending, setPending] = useState<"set" | "refresh" | "clear" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  // A background refresh may briefly lose the "empty pool" evidence. Keep the form that is being filled in.
  useEffect(() => { if (expanded) setView(current => current ?? "connect"); }, [expanded]);
  const { state, url, checkedAt, providers } = subscription;
  const open = (next: typeof view) => { setNotice(null); setError(null); setView(next); };

  async function run(kind: NonNullable<typeof pending>, action: () => Promise<string>, credential?: string) {
    setPending(kind);
    setNotice(null);
    setError(null);
    let done: string | null = null;
    let failed: string | null = null;
    try { done = await action(); }
    catch (failure) {
      const text = failure instanceof Error ? failure.message : "";
      failed = !text || (credential && text.includes(credential)) ? "Не удалось выполнить действие. Проверьте введённые данные и повторите." : text;
    }
    await settled();
    if (!live.current) return;
    setPending(null);
    setNotice(done);
    setError(failed);
    if (done) setView(null);
  }
  const connect = (input: RemoteSubscriptionInput) => void run("set", async () => (await set(input)).state === "active"
    ? url === null ? "Внешний пул подключён." : "Токен сохранён, внешний пул его принял."
    : "Токен принят, но Codex во внешнем пуле сейчас недоступен.", input.token);
  const check = () => void run("refresh", async () => {
    const next = await refresh();
    const codex = next.providers.find(provider => provider.id === "codex");
    return codex?.available ? `Проверено: Codex доступен, ${modelCount(codex.models.length)}.` : "Пул ответил, но Codex в нём сейчас недоступен.";
  });
  const disconnect = () => void run("clear", async () => { await clear(); return "Подписка отключена, токен удалён с этого BB."; });

  const reason = state === "none" ? null : explanation(state, occupied);
  // Another tab may connect or disconnect at any time, so an open step counts only where it still makes sense.
  const confirming = view === "disconnect" && state !== "none";
  const replacing = view === "token" && url !== null;
  const form = state === "damaged" ? !confirming : state === "none" && !occupied && (expanded || view === "connect");
  return <section aria-labelledby={title} className="pool-settings pool-subscription space-y-3">
    <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
      <div className="min-w-0">
        <h2 id={title} className="text-sm font-semibold text-foreground">Подписка на внешний пул</h2>
        <p className="mt-0.5 text-xs leading-snug text-subtle-foreground/75">{subscriptionEngaged(subscription)
          ? "Codex во всех проектах и на всех машинах этого BB работает только через внешний пул."
          : "Codex может работать через пул аккаунтов на другом сервере. Адрес и клиентский токен даёт владелец того пула."}</p>
      </div>
      {state !== "none" && <div className="shrink-0 text-xs"><AccountRowStatus {...STATE[state]} /></div>}
    </div>
    <div className="grid gap-3 border-t border-border pt-3">
      {url !== null && <div className="grid gap-1">
        <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">{url}</p>
        {providers.map(provider => <p key={provider.id} className="text-sm">{PROVIDER[provider.id]}: {offer(provider, state)}</p>)}
        {checkedAt !== null && <p className="pool-settings-help">Проверено {time(checkedAt)}</p>}
      </div>}
      {reason && <p className="text-sm">{reason}</p>}
      {state === "none" && occupied && <p className="pool-settings-help">
        На этом BB есть локальные аккаунты Codex. Чтобы подключить внешний пул, сначала удалите их.
      </p>}
      {notice && <p role="status" className="text-sm">{notice}</p>}
      {error && <p role="alert" className="text-sm text-destructive-text [overflow-wrap:anywhere]">{error}</p>}
      {state === "none" && !occupied && !form && <div>
        <Button type="button" variant="outline" onClick={() => open("connect")}>Подключить внешний пул</Button>
      </div>}
      {form && <CredentialForm key="connect" address={null} pending={pending === "set"} focus={view === "connect" && !expanded}
        submit={connect} cancel={view === "connect" && !expanded ? () => open(null) : undefined} />}
      {replacing && <CredentialForm key="token" address={url} pending={pending === "set"} focus
        submit={connect} cancel={() => open(null)} />}
      {state !== "none" && !confirming && !replacing && <div className="flex flex-wrap gap-2">
        {state !== "damaged" && !(state === "conflict" && occupied) && <Button type="button" variant="outline" disabled={pending !== null} onClick={check}>
          {pending === "refresh" ? "Проверяю…" : "Проверить и обновить"}
        </Button>}
        {url !== null && state !== "conflict" && <Button type="button" variant="outline" disabled={pending !== null} onClick={() => open("token")}>Обновить токен</Button>}
        <Button type="button" variant="outline" disabled={pending !== null} onClick={() => open("disconnect")}>Отключить</Button>
      </div>}
      {confirming && <div role="group" aria-label="Подтверждение отключения" className="grid gap-3 rounded-md border border-border px-3 py-3">
        <p className="text-sm">{state === "conflict"
          ? "Токен будет удалён с этого BB. Локальные аккаунты Codex продолжат работать."
          : "Токен будет удалён с этого BB, а текущие задачи Codex прервутся. Дальше Codex будет работать по обычным настройкам этого BB."}</p>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="destructive" disabled={pending !== null} onClick={disconnect}>
            {pending === "clear" ? "Отключаю…" : "Да, отключить"}
          </Button>
          <Button type="button" variant="outline" autoFocus disabled={pending !== null} onClick={() => open(null)}>Отмена</Button>
        </div>
      </div>}
    </div>
  </section>;
}

/** What the Codex card shows instead of accounts while the external pool decides about Codex. */
export function RemoteSubscriptionSummary({ state: subscription }: { state: RemoteSubscriptionStatus }) {
  const codex = subscription.providers.find(provider => provider.id === "codex");
  if (subscription.state === "none") return null;
  return <div className="grid gap-1.5 py-3 text-sm">
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">
        {subscription.url?.replace(/^https:\/\//, "").replace(/\/v1$/, "") ?? "Внешний пул"}
      </span>
      <span className="text-xs"><AccountRowStatus {...STATE[subscription.state]} /></span>
    </div>
    {codex && <p>{offer(codex, subscription.state)}</p>}
    {!!codex?.models.length && <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{codex.models.join(", ")}</p>}
    <p className="text-xs text-muted-foreground">Локальный вход Codex на этом BB не используется. Подключением управляет раздел «Подписка на внешний пул».</p>
  </div>;
}
