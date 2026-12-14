import type { PluginBrowserBbSdk } from "@get-bb/plugin-sdk/app";
import { atom, createStore } from "jotai";
import { toast } from "sonner";
import {
  THREAD_ROLE_LABELS,
  type AssignedThreadRole,
} from "../../shared/thread-roles.js";
import {
  isRoleSavePending,
  setThreadRole,
  type RolesRpc,
} from "./roles-sync.js";

/**
 * Starting prompts for each role. They are generic on purpose: no project,
 * repository, person or path names, so they are safe in any thread.
 */
export const ROLE_PROMPTS: Record<AssignedThreadRole, string> = {
  conductor:
    "Ты — Дирижёр проекта (главный координирующий тред). Держи общую карту трека задач проекта вне чата, чтобы она переживала компакцию, и доводи все процессы до сходимости. Делегируй доменную работу постоянным Оркестраторам 1-го уровня и не плоди разовых исполнителей 1-го уровня мимо них. Общайся с владельцем кратко и простым человеческим языком без техжаргона; любые вопросы и запросы согласования задавай строго через карточку AskUserQuestion (рекомендованный вариант первым). Не вешай длинные таймеры и ожидания внутри активного хода — завершай ход, система разбудит по завершению дочерних тредов.",
  orchestrator:
    "Ты — постоянный доменный Оркестратор. Работаешь в одном из двух режимов. Под родителем-Дирижёром: принимай задачи от Дирижёра и докладывай ему кратко, с проверяемыми фактами и точными результатами. Самостоятельно, без Дирижёра: работай напрямую с владельцем, общайся кратко и простым человеческим языком без техжаргона, любые вопросы и запросы согласования задавай через карточку AskUserQuestion (рекомендованный вариант первым) и не вешай длинные таймеры и ожидания внутри активного хода — завершай ход, система разбудит по завершению дочерних тредов. В обоих режимах держи постоянный контекст домена в постоянной папке проекта, декомпозируй задачи на узких исполнителей в изолированных рабочих деревьях с выбором подходящей модели, проверяй диффы, тесты и независимое ревью, убирай чистые временные worktree и архивируй завершённых одноразовых исполнителей. Не обходи хуки и защитные проверки и не делай мерж, релиз или деплой без прохождения гейтов и явного согласования.",
};

/** How long one SDK call may take before the step counts as failed. */
export const ROLE_PROMPT_TIMEOUT_MS = 15_000;

export type RolePromptFailure =
  | "busy"
  | "gone"
  | "host-offline"
  | "thread-busy"
  | "role-saving"
  | "read-failed"
  | "assign-failed"
  | "assign-timeout"
  | "send-failed";

export type RolePromptOutcome =
  | {
      ok: true;
      role: AssignedThreadRole;
      delivery: "sent" | "queued" | "host-offline" | "unconfirmed";
    }
  | { ok: false; reason: RolePromptFailure };

export interface RolePromptClock {
  /** Resolves once a call without an abort signal has run out of time. */
  expire(ms: number): Promise<void>;
}

const realClock: RolePromptClock = {
  expire: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
let defaultClock = realClock;

/** Tests replace the timeout clock so the bounded wait runs instantly. */
export function setRolePromptClockForTest(clock: RolePromptClock | null) {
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

export const rolePromptStore = store;
export const rolePromptPendingAtom = pendingAtom;

export function isRolePromptPending(threadId: string): boolean {
  return pendingIds.has(threadId);
}

type ThreadState = Awaited<ReturnType<PluginBrowserBbSdk["threads"]["get"]>>;

function isGone(thread: ThreadState) {
  return (
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.visibility !== "visible"
  );
}

async function send(
  sdk: PluginBrowserBbSdk,
  rpc: RolesRpc,
  threadId: string,
  role: AssignedThreadRole,
  assign: boolean,
  clock: RolePromptClock,
): Promise<RolePromptOutcome> {
  // The shown role is optimistic until its save settles; never prompt an
  // unsaved role that may still roll back.
  if (!assign && isRoleSavePending(threadId)) {
    return { ok: false, reason: "role-saving" };
  }
  let thread: ThreadState;
  try {
    thread = await sdk.threads.get({
      threadId,
      signal: AbortSignal.timeout(ROLE_PROMPT_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, reason: "read-failed" };
  }
  if (isGone(thread)) return { ok: false, reason: "gone" };
  if (thread.runtime.displayStatus === "waiting-for-host") {
    return { ok: false, reason: "host-offline" };
  }
  // "start" begins a new turn; never steer into work that is still running.
  if (thread.status !== "idle" && thread.status !== "error") {
    return { ok: false, reason: "thread-busy" };
  }
  if (assign) {
    // Bound the save like every other step. Once it runs out of time this call
    // returns, so a late answer can never turn into a send.
    try {
      const saved = setThreadRole(rpc, threadId, role).then(() => "saved" as const);
      const expired = clock
        .expire(ROLE_PROMPT_TIMEOUT_MS)
        .then(() => "expired" as const);
      if ((await Promise.race([saved, expired])) === "expired") {
        return { ok: false, reason: "assign-timeout" };
      }
    } catch {
      return { ok: false, reason: "assign-failed" };
    }
  }
  // `threads.send` takes no abort signal. Bound the wait without resending:
  // a late answer may still have delivered the prompt.
  try {
    const sent = sdk.threads
      .send({
        threadId,
        mode: "start",
        input: [{ type: "text", text: ROLE_PROMPTS[role], mentions: [] }],
      })
      .then((result) => {
        if (result.delivery !== "queued") return "sent" as const;
        // Read loosely: the queued shape has changed between SDK releases.
        const wait = (
          result as { queuedMessage?: { waitingOn?: { kind?: string } | null } }
        ).queuedMessage?.waitingOn;
        return wait?.kind === "host-offline" ? ("host-offline" as const) : ("queued" as const);
      });
    const expired = clock
      .expire(ROLE_PROMPT_TIMEOUT_MS)
      .then(() => "unconfirmed" as const);
    return { ok: true, role, delivery: await Promise.race([sent, expired]) };
  } catch {
    return { ok: false, reason: "send-failed" };
  }
}

/**
 * Send the role's starting prompt into the thread as a new turn. With
 * `assign`, the role is saved first and nothing is sent if that fails. A
 * second call while one is running returns `busy` without side effects.
 */
export async function sendRolePrompt(
  sdk: PluginBrowserBbSdk,
  rpc: RolesRpc,
  threadId: string,
  role: AssignedThreadRole,
  options: { assign: boolean },
  clock: RolePromptClock = defaultClock,
): Promise<RolePromptOutcome> {
  if (pendingIds.has(threadId)) return { ok: false, reason: "busy" };
  setPending(threadId, true);
  try {
    return await send(sdk, rpc, threadId, role, options.assign, clock);
  } finally {
    setPending(threadId, false);
  }
}

const failureMessages: Record<Exclude<RolePromptFailure, "busy">, string> = {
  gone: "Тред архивирован или удалён. Промпт не отправлен.",
  "host-offline": "Машина недоступна. Промпт не отправлен, попробуйте позже.",
  "thread-busy": "Тред сейчас работает. Дождитесь окончания хода и повторите.",
  "role-saving": "Роль ещё сохраняется. Повторите, когда она сохранится.",
  "read-failed":
    "Не удалось проверить состояние треда. Проверьте подключение и повторите попытку.",
  "assign-failed": "Не удалось сохранить роль. Промпт не отправлен.",
  "assign-timeout":
    "Сохранение роли не подтвердилось вовремя. Промпт не отправлен, проверьте роль и повторите.",
  "send-failed": "Не удалось отправить промпт роли. Повторите попытку.",
};

export function reportRolePromptOutcome(outcome: RolePromptOutcome) {
  if (!outcome.ok) {
    if (outcome.reason !== "busy") toast.error(failureMessages[outcome.reason]);
    return;
  }
  const label = THREAD_ROLE_LABELS[outcome.role];
  switch (outcome.delivery) {
    case "sent":
      toast.success(`Промпт роли «${label}» отправлен.`);
      return;
    case "queued":
      toast.success(`Промпт роли «${label}» поставлен в очередь.`);
      return;
    case "host-offline":
      toast.warning(`Машина недоступна. Промпт роли «${label}» поставлен в очередь.`);
      return;
    case "unconfirmed":
      toast.warning(
        `Отправка промпта роли «${label}» не подтвердилась вовремя. Проверьте тред, прежде чем повторять.`,
      );
  }
}
