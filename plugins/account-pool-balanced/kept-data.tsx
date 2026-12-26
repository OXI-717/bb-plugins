import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { readUiLanguage, subscribeUiLanguage } from "./ui-language";

const POLL_MS = 15_000;
const RETRY_MS = 1_500;
/** Failures shorter than this are nobody's business: the page looks as before. */
const TROUBLE_MS = 60_000;
/** A reading without an answer for so long is given up for a new one. */
const HUNG_MS = 30_000;

const REFUSED = new Set(["forbidden", "not_found", "conflict", "invalid", "invalid_json", "invalid_input",
  "unknown_method", "invalid_caller", "forbidden_origin", "unsupported_media_type"]);
// A plugin that BB is updating is away for a moment, whatever the status of the answer.
const AWAY = new Set(["plugin_not_found", "plugin_not_running"]);

/** The server understood the request and said no. Anything else is a failure on the way and may pass by itself. */
export function isRefusal(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, status } = error as { code?: unknown; status?: unknown };
  if (typeof code === "string" && AWAY.has(code)) return false;
  return typeof code === "string" && REFUSED.has(code) ||
    typeof status === "number" && status >= 400 && status < 500 && ![408, 425, 429].includes(status);
}

export interface KeptView<T> {
  /** The last good reading. A failure never takes it away. */
  data: T | null;
  /** To be shown as an error: there was no good reading yet, or the server refused. */
  error: unknown;
  /** Time of the last good reading, once readings have failed for a minute. */
  staleSince: number | null;
}

/** Reads once at the start and after `refresh`; `tick` keeps it going. */
export function keepData<T>(read: () => Promise<T>, publish: (view: KeptView<T>) => void, poll = true) {
  let view: KeptView<T> = { data: null, error: null, staleSince: null };
  let request = 0, startedAt: number | null = null, goodAt = 0, failing = false, retried = false, live = true;
  let retry: ReturnType<typeof setTimeout> | undefined, trouble: ReturnType<typeof setTimeout> | undefined;
  const show = (next: KeptView<T>) => { view = next; publish(next); };
  const troubled = (since: number) => {
    if (view.data === null) return;
    trouble ??= setTimeout(() => show({ ...view, staleSince: goodAt }), Math.max(0, since + TROUBLE_MS - Date.now()));
  };
  /** Also for data that came another way: a reading started before it must not replace it. */
  const set = (data: T) => {
    if (!live) return;
    request++;
    startedAt = null; goodAt = Date.now(); failing = false; retried = false;
    clearTimeout(retry); clearTimeout(trouble); trouble = undefined;
    show({ data, error: null, staleSince: null });
  };
  const refresh = async (): Promise<void> => {
    if (!live) return;
    const id = ++request, at = Date.now();
    startedAt = at;
    clearTimeout(retry);
    try {
      const next = await read();
      if (live && id === request) set(next);
    } catch (error) {
      if (!live || id !== request) return;
      startedAt = null; failing = true;
      const refused = isRefusal(error);
      if (view.data === null || refused) show({ ...view, error });
      if (refused) return;
      troubled(at);
      if (!retried) { retried = true; retry = setTimeout(() => void refresh(), RETRY_MS); }
    }
  };
  const tick = () => {
    if (startedAt !== null) {
      const waiting = Date.now() - startedAt;
      if (waiting >= POLL_MS) { failing = true; troubled(startedAt); }
      if (waiting >= HUNG_MS) void refresh();
    } else if (poll || failing) void refresh();
  };
  return { set, refresh, tick, stop: () => { live = false; clearTimeout(retry); clearTimeout(trouble); } };
}

/** The one way this plugin reads what it shows. `key` names the thing that is read, null means nothing to read now.
 * `poll: false` reads again only on request or while it fails. A change of `again` asks for a new reading. */
export function useKeptData<T>(read: () => Promise<T>, { key = "", every = POLL_MS, poll = true, again }: {
  key?: string | null; every?: number; poll?: boolean; again?: unknown;
} = {}) {
  const [shown, setShown] = useState<KeptView<T> & { key: string | null }>({ key, data: null, error: null, staleSince: null });
  // The page passes a new callback on every render; it must not restart the reading.
  const reader = useRef(read);
  reader.current = read;
  const session = useRef<ReturnType<typeof keepData<T>> | null>(null);
  const started = useRef<unknown>(undefined);
  useEffect(() => {
    if (key === null) return;
    setShown({ key, data: null, error: null, staleSince: null });
    const current = keepData<T>(() => reader.current(), view => setShown({ key, ...view }), poll);
    session.current = current;
    started.current = current;
    void current.refresh();
    const timer = setInterval(current.tick, every);
    const visible = () => { if (poll && document.visibilityState === "visible") void current.refresh(); };
    document.addEventListener("visibilitychange", visible);
    return () => {
      current.stop();
      session.current = null;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [key, every, poll]);
  useEffect(() => {
    // The first reading has just begun above.
    if (started.current === session.current) started.current = undefined;
    else void session.current?.refresh();
  }, [again, key, every, poll]);
  const refresh = useCallback(async () => { await session.current?.refresh(); }, []);
  const set = useCallback((data: T) => { session.current?.set(data); }, []);
  const view = shown.key === key && key !== null ? shown : { data: null, error: null, staleSince: null };
  return { data: view.data, error: view.error, staleSince: view.staleSince, refresh, set };
}

const texts = {
  ru: (minutes: number) => `Обновлено ${minutes} мин назад, связь прерывается`,
  en: (minutes: number) => `Updated ${minutes} min ago, the connection is unstable`,
};

/** How old the shown data is, while it cannot be renewed. */
export function useStaleText(since: number | null): string | null {
  const language = useSyncExternalStore(subscribeUiLanguage, readUiLanguage, readUiLanguage);
  const [, setNow] = useState(0);
  useEffect(() => {
    if (since === null) return;
    const timer = setInterval(() => setNow(Date.now()), POLL_MS);
    return () => clearInterval(timer);
  }, [since]);
  return since === null ? null : texts[language](Math.max(1, Math.floor((Date.now() - since) / 60_000)));
}

/** Set around a part of the page that already stands under such a line. */
export const StaleAbove = createContext(false);

export function StaleNote({ since, className = "" }: { since: number | null; className?: string }) {
  const text = useStaleText(since), above = useContext(StaleAbove);
  return text === null || above ? null : <p role="status" className={`text-xs text-muted-foreground ${className}`}>{text}</p>;
}
