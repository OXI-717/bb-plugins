import "./admissionReport.css";
import { useId, useState } from "react";
import {
  experimental_THREAD_ACTION_GROUPS,
  experimental_useSidebarThreads,
  type PluginBrowserBbSdk,
  type PluginThreadActionRegistration,
} from "@get-bb/plugin-sdk/app";
import { atom, createStore, useAtomValue } from "jotai";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { useThreadIndex, type ThreadIndex } from "../model/sidebar-thread-index.js";
import { copy, currentCopy, useCopy, useUiLanguage } from "../copy.js";
import type { UiLanguage } from "../../ui-language.js";

export const recoveryPrompt =
  "Контекст сессии перезапущен. Кратко сверься с текущей задачей и правилами проекта и продолжи работу.";

/** How long one SDK call may take before the step counts as failed. */
const CALL_TIMEOUT_MS = 15_000;
/** How long a stopped thread may take to settle before clearing is refused. */
export const SETTLE_TIMEOUT_MS = 12_000;
export const SETTLE_POLL_MS = 400;

export type RestartFailure =
  | "busy"
  | "gone"
  | "host-offline"
  | "read-failed"
  | "stop-failed"
  | "stop-timeout"
  | "clear-failed";

export type RestartOutcome =
  | { ok: true; recovery: "skipped" | "sent" | "failed" | "unconfirmed" }
  | { ok: false; reason: RestartFailure };

export interface RestartClock {
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Resolves once a call without an abort signal has run out of time. */
  expire(ms: number): Promise<void>;
}

const realClock: RestartClock = {
  now: () => Date.now(),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  expire: ms => new Promise(resolve => setTimeout(resolve, ms)),
};
let defaultClock = realClock;

/** Tests replace the polling clock so the bounded wait runs instantly. */
export function setRestartClockForTest(clock: RestartClock | null) {
  defaultClock = clock ?? realClock;
}

const store = createStore();
const pendingAtom = atom<ReadonlySet<string>>(new Set<string>());
const pendingIds = new Set<string>();

function setPending(threadId: string, pending: boolean) {
  if (pending) pendingIds.add(threadId);
  else pendingIds.delete(threadId);
  store.set(pendingAtom, new Set(pendingIds));
}

export function isRestartPending(threadId: string): boolean {
  return pendingIds.has(threadId);
}

type ThreadState = Awaited<ReturnType<PluginBrowserBbSdk["threads"]["get"]>>;

function isGone(thread: ThreadState) {
  return thread.archivedAt !== null || thread.deletedAt !== null || thread.visibility !== "visible";
}

// BB clears context only for an idle or failed thread; the runtime view must agree.
function isSettled(thread: ThreadState) {
  const runtime = thread.runtime.displayStatus;
  return (thread.status === "idle" || thread.status === "error") &&
    (runtime === "idle" || runtime === "error");
}

async function waitUntilSettled(
  sdk: PluginBrowserBbSdk,
  threadId: string,
  clock: RestartClock,
): Promise<RestartOutcome | null> {
  const deadline = clock.now() + SETTLE_TIMEOUT_MS;
  for (;;) {
    const thread = await sdk.threads
      .get({ threadId, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) })
      .catch(() => null);
    if (thread !== null) {
      if (isGone(thread)) return { ok: false, reason: "gone" };
      if (thread.runtime.displayStatus === "waiting-for-host") return { ok: false, reason: "host-offline" };
      if (isSettled(thread)) return null;
    }
    if (clock.now() >= deadline) return { ok: false, reason: "stop-timeout" };
    await clock.sleep(SETTLE_POLL_MS);
  }
}

async function restart(
  sdk: PluginBrowserBbSdk,
  threadId: string,
  recover: boolean,
  clock: RestartClock,
): Promise<RestartOutcome> {
  let thread: ThreadState;
  try {
    thread = await sdk.threads.get({ threadId, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
  } catch {
    return { ok: false, reason: "read-failed" };
  }
  if (isGone(thread)) return { ok: false, reason: "gone" };
  if (thread.runtime.displayStatus === "waiting-for-host") return { ok: false, reason: "host-offline" };

  // Stop is valid on an idle thread too: it also releases the loaded runtime.
  try {
    await sdk.threads.stop({ threadId, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
  } catch {
    return { ok: false, reason: "stop-failed" };
  }
  const unsettled = await waitUntilSettled(sdk, threadId, clock);
  if (unsettled) return unsettled;

  try {
    await sdk.threads.clearContext({ threadId, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
  } catch {
    return { ok: false, reason: "clear-failed" };
  }
  if (!recover) return { ok: true, recovery: "skipped" };
  // `threads.send` takes no abort signal. Bound the wait without resending:
  // a late answer may still have delivered the prompt.
  try {
    const sent = sdk.threads.send({
      threadId,
      mode: "start",
      input: [{ type: "text", text: recoveryPrompt, mentions: [] }],
    }).then(() => "sent" as const);
    const expired = clock.expire(CALL_TIMEOUT_MS).then(() => "unconfirmed" as const);
    return { ok: true, recovery: await Promise.race([sent, expired]) };
  } catch {
    return { ok: true, recovery: "failed" };
  }
}

/**
 * Stop the thread, wait a bounded time for it to settle, then clear its model
 * context in place. Children, history and bindings stay untouched. A second
 * call for a thread already restarting returns `busy` without side effects.
 */
export async function restartSession(
  sdk: PluginBrowserBbSdk,
  threadId: string,
  options: { recover: boolean },
  clock: RestartClock = defaultClock,
): Promise<RestartOutcome> {
  if (pendingIds.has(threadId)) return { ok: false, reason: "busy" };
  setPending(threadId, true);
  try {
    return await restart(sdk, threadId, options.recover, clock);
  } finally {
    setPending(threadId, false);
  }
}

export function reportRestartOutcome(outcome: RestartOutcome) {
  const t = currentCopy().restart;
  if (!outcome.ok) {
    if (outcome.reason !== "busy") toast.error(t.failures[outcome.reason]);
    return;
  }
  if (outcome.recovery === "failed") {
    toast.warning(t.recoveryFailed);
    return;
  }
  if (outcome.recovery === "unconfirmed") {
    toast.warning(t.recoveryUnconfirmed);
    return;
  }
  toast.success(outcome.recovery === "sent" ? t.recoverySent : t.done);
}

type Request = { threadId: string; title: string | null; sdk: PluginBrowserBbSdk };
const requestAtom = atom<Request | null>(null);

export function openRestartDialog(request: Request) {
  store.set(requestAtom, request);
}

export function RestartSessionDialog() {
  const request = useAtomValue(requestAtom, { store });
  if (!request) return null;
  return <RestartSessionDialogContent key={request.threadId} request={request} />;
}

function RestartSessionDialogContent({ request }: { request: Request }) {
  const t = useCopy().restart;
  const pending = useAtomValue(pendingAtom, { store });
  const [recover, setRecover] = useState(false);
  const checkboxId = useId();
  const busy = pending.has(request.threadId);
  const close = () => {
    if (store.get(requestAtom) === request) store.set(requestAtom, null);
  };
  const confirm = async () => {
    if (isRestartPending(request.threadId)) return;
    const outcome = await restartSession(request.sdk, request.threadId, { recover });
    close();
    reportRestartOutcome(outcome);
  };
  return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
    <DialogContent
      hideCloseButton
      className="session-tree-admission sm:max-w-md"
      compactContentClassName="session-tree-admission"
    >
      <DialogTitle>{t.question}</DialogTitle>
      {request.title && <DialogDescription className="session-tree-admission-description break-words">
        {request.title}
      </DialogDescription>}
      <div className="flex flex-col gap-2 text-sm">
        <div>{t.effect}</div>
        <div className="session-tree-admission-description">
          {t.kept}
        </div>
      </div>
      <div className="flex items-start gap-2 text-sm">
        <Checkbox
          id={checkboxId}
          checked={recover}
          disabled={busy}
          onCheckedChange={value => setRecover(value === true)}
          className="mt-0.5"
        />
        <label htmlFor={checkboxId} className="cursor-pointer select-none">
          {t.recover}
          <span className="session-tree-admission-description block text-xs">
            {t.recoverDetail}
          </span>
        </label>
      </div>
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={close}>{t.cancel}</Button>
        <Button disabled={busy} onClick={() => void confirm()}>
          {busy ? t.busy : t.label}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

export type RestartSessionData = {
  index: ThreadIndex;
  pending: ReadonlySet<string>;
  language: UiLanguage;
};

// "menu" placement covers the row menu, its right-click menu, the compact
// long-press drawer and the open thread header's menu at every width.
export const restartSessionAction: PluginThreadActionRegistration<RestartSessionData> = {
  id: "restart-session",
  title: "Restart session",
  icon: "ArrowReloadHorizontal",
  group: experimental_THREAD_ACTION_GROUPS.state,
  useData() {
    const { status, threads } = experimental_useSidebarThreads();
    const index = useThreadIndex(threads, status === "ready");
    const pending = useAtomValue(pendingAtom, { store });
    return { index, pending, language: useUiLanguage() };
  },
  item({ thread, data, sdk }) {
    if (thread.archivedAt !== null) return null;
    const row = data.index.get(thread.id);
    if (row && (row.isHidden || row.archivedAt !== null)) return null;
    const busy = data.pending.has(thread.id);
    const t = copy[data.language].restart;
    return {
      icon: "ArrowReloadHorizontal",
      label: t.label,
      detail: busy ? t.detailBusy : t.detail,
      disabled: busy,
      run: () => {
        if (isRestartPending(thread.id)) return;
        openRestartDialog({ threadId: thread.id, title: row?.displayTitle ?? null, sdk });
      },
    };
  },
};
