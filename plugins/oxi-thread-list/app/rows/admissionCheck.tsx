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
import { admissionLabel as label } from "./actionNames.js";

const pluginId = "account-pool-balanced";
const recovery = z.object({
  state: z.enum(["absent", "active", "uncertain", "ambiguous"]),
  leaseId: z.uuid().optional(),
});
const checked = z.object({ state: z.enum(["released", "kept", "absent"]) });

const absent = "Pooler не нашёл допуска этого треда. Состояние процесса неизвестно.";
async function readAdmission(sdk: PluginBrowserBbSdk, row: PluginSidebarThread) {
  const signal = AbortSignal.timeout(15_000);
  const thread = await sdk.threads.get({ threadId: row.id, include: "environment", signal });
  const changed = "Данные треда изменились. Откройте меню заново.";
  if (thread.id !== row.id || thread.projectId !== row.projectId ||
      thread.providerId !== "acp-agy" || thread.archivedAt !== null ||
      thread.deletedAt !== null || thread.visibility !== "visible" ||
      !thread.environmentId || thread.environmentId !== row.environment?.id) return changed;
  const env = "environment" in thread ? thread.environment : null;
  if (!env || env.id !== thread.environmentId || env.projectId !== thread.projectId ||
      !env.hostId || env.hostId !== row.host?.id) return changed;

  const tuple = { threadId: thread.id, projectId: thread.projectId, hostId: env.hostId };
  const lookup = await sdk.plugins.callRpc({
    pluginId, method: "native.threadRecovery", input: tuple, outputSchema: recovery, signal,
  });
  switch (lookup.state) {
    case "absent": return absent;
    case "active": return "По данным Pooler допуск активен. Отзывчивость процесса не проверялась.";
    case "ambiguous": return "Pooler не смог однозначно определить допуск этого треда.";
    case "uncertain":
      if (!lookup.leaseId) return "Состояние допуска неизвестно. Pooler не вернул идентификатор для проверки.";
  }
  const result = await sdk.plugins.callRpc({
    pluginId, method: "native.checkThreadStopped", input: { ...tuple, leaseId: lookup.leaseId },
    outputSchema: checked, signal: AbortSignal.timeout(30_000),
  });
  switch (result.state) {
    case "absent": return "При повторной проверке допуск не найден. Состояние процесса неизвестно.";
    case "kept": return "Проверка не подтвердила освобождение выбранного допуска.";
    case "released": return "Pooler проверил и освободил допуск этого треда.";
  }
}

type Report = { title: string; message: string };
const store = createStore();
const report = atom<Report | null>(null);
const pending = new Map<string, Report>();

async function check(sdk: PluginBrowserBbSdk, row: PluginSidebarThread) {
  const existing = pending.get(row.id);
  if (existing) {
    store.set(report, existing);
    return;
  }
  const initial = { title: row.displayTitle, message: "Проверяем допуск в Pooler…" };
  pending.set(row.id, initial);
  store.set(report, initial);
  const message = await readAdmission(sdk, row).catch(
    () => "Не удалось получить результат проверки. Состояние допуска неизвестно.",
  );
  pending.delete(row.id);
  // A dismissed or superseded request must not replace the visible report.
  if (store.get(report) === initial) store.set(report, { ...initial, message });
}

export function AdmissionReport() {
  const current = useAtomValue(report, { store });
  if (!current) return null;
  return <Dialog open onOpenChange={open => { if (!open) store.set(report, null); }}>
    <DialogContent hideCloseButton className="session-tree-admission sm:max-w-sm" compactContentClassName="session-tree-admission">
      <DialogTitle>Допуск исполнителя</DialogTitle>
      <DialogDescription className="session-tree-admission-description break-words">{current.title}</DialogDescription>
      <p role="status" className="text-sm">{current.message}</p>
      <DialogFooter><DialogClose asChild><Button variant="outline">Закрыть</Button></DialogClose></DialogFooter>
    </DialogContent>
  </Dialog>;
}

export const admissionCheck: PluginThreadActionRegistration<ThreadIndex> = {
  id: "check-executor-admission",
  title: "Check executor admission",
  group: experimental_THREAD_ACTION_GROUPS.state,
  icon: "Search",
  useData() {
    const { status, threads } = experimental_useSidebarThreads();
    return useThreadIndex(threads, status === "ready");
  },
  item({ thread, data, sdk }) {
    const row = data.get(thread.id);
    if (row?.providerId !== "acp-agy" || row.isHidden || row.archivedAt !== null ||
        thread.archivedAt !== null || row.projectId !== thread.projectId ||
        !row.host?.id || !row.environment?.id) return null;
    return {
      icon: "Search", label,
      detail: "Pooler может освободить допуск после проверки остановки.",
      run: () => check(sdk, row),
    };
  },
};
