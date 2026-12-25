import {
  experimental_THREAD_ACTION_GROUPS,
  type PluginBrowserBbSdk,
  type PluginThreadActionRegistration,
  type PluginThreadActionTarget,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import {
  classifyThreadHealth,
  readThreadBoundary,
  useThreadHealthReasons,
  type ThreadHealthReason,
} from "./threadHealth.js";
import { copy, currentCopy, useUiLanguage, type Copy } from "../copy.js";
import type { UiLanguage } from "../../ui-language.js";

const pending = new Set<string>();

async function continueThread(
  sdk: PluginBrowserBbSdk,
  threadId: string,
  reason: NonNullable<ThreadHealthReason>,
) {
  if (pending.has(threadId)) return;
  pending.add(threadId);
  let dispatched = false;
  try {
    const signal = AbortSignal.timeout(8000);
    const thread = await sdk.threads.get({ threadId, signal });
    if (
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      thread.visibility !== "visible"
    ) return;
    if (thread.runtime.displayStatus === "waiting-for-host") {
      toast.error(currentCopy().continue.offline);
      return;
    }
    if (thread.queuedMessageCount > 0) return;

    const runtimeStatus = thread.runtime.displayStatus;
    const boundary =
      reason === "manual-stop" && thread.status === "idle" && runtimeStatus === "idle"
        ? await readThreadBoundary(sdk, threadId, signal)
        : undefined;
    if (classifyThreadHealth(thread.status, runtimeStatus, boundary) !== reason) return;

    const result = reason === "error"
      ? await sdk.threads.retry({ threadId })
      : await sdk.threads.send({
          threadId,
          mode: "start",
          input: [{ type: "text", text: "Продолжаем", mentions: [] }],
        });
    dispatched = true;
    if (result.delivery === "queued") {
      const wait = "queuedMessage" in result ? result.queuedMessage.waitingOn : result.waitingOn;
      if (wait?.kind === "host-offline") {
        toast.error(currentCopy().continue.queuedOffline);
      }
    }
  } catch {
    toast.error(currentCopy().continue.failed);
  } finally {
    // A fast response can arrive between clicks, before the row status updates.
    if (dispatched) setTimeout(() => pending.delete(threadId), 500);
    else pending.delete(threadId);
  }
}

export function makeContinueAction(
  sdk: PluginBrowserBbSdk,
  thread: Pick<PluginThreadActionTarget, "id" | "archivedAt" | "status">,
  reason: ThreadHealthReason,
  t: Copy,
) {
  if (!reason || thread.archivedAt !== null) return null;
  if (thread.status !== "idle" && thread.status !== "error") return null;
  if (reason === "manual-stop" && thread.status !== "idle") return null;
  return { label: t.continue.label, icon: "Play", run: () => continueThread(sdk, thread.id, reason) };
}

export const continueHeaderAction: PluginThreadActionRegistration<{
  reasons: ReadonlyMap<string, ThreadHealthReason>;
  language: UiLanguage;
}> = {
  id: "continue-header",
  placement: "header",
  title: "Continue thread",
  icon: "Play",
  group: experimental_THREAD_ACTION_GROUPS.state,
  useData: ({ threadIds }) => ({ reasons: useThreadHealthReasons(threadIds), language: useUiLanguage() }),
  item: ({ thread, data, sdk }) => makeContinueAction(sdk, thread, data.reasons.get(thread.id) ?? null, copy[data.language]),
};
