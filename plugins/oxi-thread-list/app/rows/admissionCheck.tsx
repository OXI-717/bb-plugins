import "./admissionReport.css";
import {
  experimental_THREAD_ACTION_GROUPS,
  experimental_useSidebarThreads,
  type PluginBrowserBbSdk,
  type PluginSidebarThread,
  type PluginThreadActionRegistration,
} from "@get-bb/plugin-sdk/app";
import { atom, createStore, useAtomValue } from "jotai";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { useThreadIndex, type ThreadIndex } from "../model/sidebar-thread-index.js";
import { copy, useCopy, useUiLanguage, type Copy } from "../copy.js";
import type { UiLanguage } from "../../ui-language.js";

const pluginId = "account-pool-balanced";
const recovery = z.object({
  state: z.enum(["absent", "active", "uncertain", "ambiguous"]),
  leaseId: z.uuid().optional(),
});
const checked = z.object({ state: z.enum(["released", "kept", "absent"]) });

type Result = keyof Copy["admission"]["results"];

async function readAdmission(sdk: PluginBrowserBbSdk, row: PluginSidebarThread): Promise<Result> {
  const signal = AbortSignal.timeout(15_000);
  const thread = await sdk.threads.get({ threadId: row.id, include: "environment", signal });
  if (thread.id !== row.id || thread.projectId !== row.projectId ||
      thread.providerId !== "acp-agy" || thread.archivedAt !== null ||
      thread.deletedAt !== null || thread.visibility !== "visible" ||
      !thread.environmentId || thread.environmentId !== row.environment?.id) return "changed";
  const env = "environment" in thread ? thread.environment : null;
  if (!env || env.id !== thread.environmentId || env.projectId !== thread.projectId ||
      !env.hostId || env.hostId !== row.host?.id) return "changed";

  const tuple = { threadId: thread.id, projectId: thread.projectId, hostId: env.hostId };
  const lookup = await sdk.plugins.callRpc({
    pluginId, method: "native.threadRecovery", input: tuple, outputSchema: recovery, signal,
  });
  switch (lookup.state) {
    case "absent":
    case "active":
    case "ambiguous": return lookup.state;
    case "uncertain":
      if (!lookup.leaseId) return "noId";
  }
  const result = await sdk.plugins.callRpc({
    pluginId, method: "native.checkThreadStopped", input: { ...tuple, leaseId: lookup.leaseId },
    outputSchema: checked, signal: AbortSignal.timeout(30_000),
  });
  return result.state === "absent" ? "absentAfterCheck" : result.state;
}

type Report = { title: string; result: Result };
const store = createStore();
const report = atom<Report | null>(null);
const pending = new Map<string, Report>();

async function check(sdk: PluginBrowserBbSdk, row: PluginSidebarThread) {
  const existing = pending.get(row.id);
  if (existing) {
    store.set(report, existing);
    return;
  }
  const initial: Report = { title: row.displayTitle, result: "checking" };
  pending.set(row.id, initial);
  store.set(report, initial);
  const result = await readAdmission(sdk, row).catch(() => "failed" as const);
  pending.delete(row.id);
  // A dismissed or superseded request must not replace the visible report.
  if (store.get(report) === initial) store.set(report, { ...initial, result });
}

export function AdmissionReport() {
  const t = useCopy().admission;
  const current = useAtomValue(report, { store });
  if (!current) return null;
  return <Dialog open onOpenChange={open => { if (!open) store.set(report, null); }}>
    <DialogContent hideCloseButton className="session-tree-admission sm:max-w-sm" compactContentClassName="session-tree-admission">
      <DialogTitle>{t.title}</DialogTitle>
      <DialogDescription className="session-tree-admission-description break-words">{current.title}</DialogDescription>
      <p role="status" className="text-sm">{t.results[current.result]}</p>
      <DialogFooter><DialogClose asChild><Button variant="outline">{t.close}</Button></DialogClose></DialogFooter>
    </DialogContent>
  </Dialog>;
}

export const admissionCheck: PluginThreadActionRegistration<{ index: ThreadIndex; language: UiLanguage }> = {
  id: "check-executor-admission",
  title: "Check executor admission",
  group: experimental_THREAD_ACTION_GROUPS.state,
  icon: "Search",
  useData() {
    const { status, threads } = experimental_useSidebarThreads();
    return { index: useThreadIndex(threads, status === "ready"), language: useUiLanguage() };
  },
  item({ thread, data, sdk }) {
    const row = data.index.get(thread.id);
    const t = copy[data.language].admission;
    if (row?.providerId !== "acp-agy" || row.isHidden || row.archivedAt !== null ||
        thread.archivedAt !== null || row.projectId !== thread.projectId ||
        !row.host?.id || !row.environment?.id) return null;
    return {
      icon: "Search",
      label: t.label,
      detail: t.detail,
      run: () => check(sdk, row),
    };
  },
};
