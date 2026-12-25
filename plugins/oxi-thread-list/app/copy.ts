import { useSyncExternalStore } from "react";
import {
  readUiLanguage,
  subscribeUiLanguage,
  type UiLanguage,
} from "../ui-language.js";

/**
 * Texts this plugin adds to the list. The names that come with BB's own list
 * ("Organize", "Move to section") are English there and stay so here. Messages
 * to an agent (role prompts, the recovery request) are not interface text.
 */
const ru = {
  language: "Язык",
  roles: {
    title: "Роль треда",
    button: "Роль",
    names: { none: "Обычная", orchestrator: "Оркестратор", conductor: "Дирижёр" },
    saveFailed: "Не удалось сохранить роль треда. Повторите попытку.",
    loading: "Загружаем роль треда…",
    chooseHint: "Роль треда: Обычная. Нажмите, чтобы выбрать роль.",
    changeHint: (role: string) => `Роль треда: ${role}. Нажмите, чтобы изменить роль или отправить её промпт.`,
    assignAndSend: {
      orchestrator: "Назначить Оркестратором и отправить промпт",
      conductor: "Назначить Дирижёром и отправить промпт",
    },
    sending: "Отправляем промпт…",
    saving: "Сохраняем роль…",
    send: "Отправить промпт роли",
    sendDetail: (role: string) => `Начнёт новый ход с промптом роли «${role}»`,
    sent: (role: string) => `Промпт роли «${role}» отправлен.`,
    queued: (role: string) => `Промпт роли «${role}» поставлен в очередь.`,
    queuedOffline: (role: string) => `Машина недоступна. Промпт роли «${role}» поставлен в очередь.`,
    unconfirmed: (role: string) =>
      `Отправка промпта роли «${role}» не подтвердилась вовремя. Проверьте тред, прежде чем повторять.`,
    failures: {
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
    },
  },
  machines: {
    insideProjects: "Машины внутри проектов",
    inThisProject: "Машины в этом проекте",
    inherit: "Как в общих настройках",
    group: "Группировать по машинам",
    plain: "Без групп машин",
    none: "Без машины",
    unknown: "Неизвестная машина",
    expand: (machine: string) => `Развернуть машину ${machine}`,
    collapse: (machine: string) => `Свернуть машину ${machine}`,
    kinds: { local: "Локальный компьютер", primary: "Основной сервер", other: "Другая машина" },
  },
  health: {
    error: "Ошибка",
    "manual-stop": "Остановлена вручную",
    children: "Есть упавшие или остановленные дочерние сессии",
  },
  continue: {
    label: "Продолжить",
    offline: "Машина недоступна. Попробуйте позже.",
    queuedOffline: "Машина недоступна. Продолжение поставлено в очередь.",
    failed: "Не удалось продолжить тред. Проверьте подключение и повторите попытку.",
  },
  admission: {
    label: "Проверить допуск исполнителя",
    detail: "Pooler может освободить допуск после проверки остановки.",
    title: "Допуск исполнителя",
    close: "Закрыть",
    results: {
      checking: "Проверяем допуск в Pooler…",
      changed: "Данные треда изменились. Откройте меню заново.",
      absent: "Pooler не нашёл допуска этого треда. Состояние процесса неизвестно.",
      active: "По данным Pooler допуск активен. Отзывчивость процесса не проверялась.",
      ambiguous: "Pooler не смог однозначно определить допуск этого треда.",
      noId: "Состояние допуска неизвестно. Pooler не вернул идентификатор для проверки.",
      absentAfterCheck: "При повторной проверке допуск не найден. Состояние процесса неизвестно.",
      kept: "Проверка не подтвердила освобождение выбранного допуска.",
      released: "Pooler проверил и освободил допуск этого треда.",
      failed: "Не удалось получить результат проверки. Состояние допуска неизвестно.",
    },
  },
  restart: {
    label: "Перезапустить сессию",
    detail: "Остановить процесс и очистить контекст",
    detailBusy: "Перезапуск уже выполняется…",
    question: "Перезапустить сессию?",
    effect: "Зависший процесс будет остановлен и выгружен, а контекст модели очищен на этом же треде.",
    kept: "Дочерние треды, история переписки и привязки сохранятся. Тред останется готовым к новому сообщению.",
    recover: "Сразу попросить восстановить контекст",
    recoverDetail: "Отправит короткое сообщение в этот тред и запустит новый ход модели.",
    cancel: "Отмена",
    busy: "Перезапускаем…",
    done: "Сессия перезапущена, контекст очищен.",
    recoverySent: "Сессия перезапущена, контекст очищен. Модель попросили восстановить контекст.",
    recoveryFailed:
      "Сессия перезапущена, контекст очищен. Сообщение для восстановления отправить не удалось.",
    recoveryUnconfirmed:
      "Сессия перезапущена, контекст очищен. Отправка сообщения для восстановления не подтвердилась вовремя, проверьте тред.",
    failures: {
      gone: "Тред архивирован или удалён. Перезапуск отменён.",
      "host-offline": "Машина недоступна. Попробуйте позже.",
      "read-failed": "Не удалось проверить состояние треда. Проверьте подключение и повторите попытку.",
      "stop-failed": "Не удалось остановить сессию. Контекст не очищен.",
      "stop-timeout": "Сессия не остановилась вовремя. Контекст не очищен, повторите попытку позже.",
      "clear-failed": "Сессия остановлена, но очистить контекст не удалось. Повторите попытку.",
    },
  },
};

export type Copy = typeof ru;

const en: Copy = {
  language: "Language",
  roles: {
    title: "Thread role",
    button: "Role",
    names: { none: "Regular", orchestrator: "Orchestrator", conductor: "Conductor" },
    saveFailed: "Could not save the thread role. Try again.",
    loading: "Loading the thread role…",
    chooseHint: "Thread role: Regular. Click to choose a role.",
    changeHint: (role) => `Thread role: ${role}. Click to change the role or send its prompt.`,
    assignAndSend: {
      orchestrator: "Make it an Orchestrator and send the prompt",
      conductor: "Make it a Conductor and send the prompt",
    },
    sending: "Sending the prompt…",
    saving: "Saving the role…",
    send: "Send the role prompt",
    sendDetail: (role) => `Starts a new turn with the ${role} prompt`,
    sent: (role) => `The ${role} prompt was sent.`,
    queued: (role) => `The ${role} prompt was queued.`,
    queuedOffline: (role) => `The machine is offline. The ${role} prompt was queued.`,
    unconfirmed: (role) =>
      `Sending the ${role} prompt was not confirmed in time. Check the thread before you try again.`,
    failures: {
      gone: "The thread is archived or deleted. The prompt was not sent.",
      "host-offline": "The machine is offline. The prompt was not sent, try again later.",
      "thread-busy": "The thread is working now. Wait for the turn to end and try again.",
      "role-saving": "The role is still being saved. Try again when it is saved.",
      "read-failed": "Could not check the state of the thread. Check the connection and try again.",
      "assign-failed": "Could not save the role. The prompt was not sent.",
      "assign-timeout":
        "Saving the role was not confirmed in time. The prompt was not sent, check the role and try again.",
      "send-failed": "Could not send the role prompt. Try again.",
    },
  },
  machines: {
    insideProjects: "Machines inside projects",
    inThisProject: "Machines in this project",
    inherit: "Same as the general setting",
    group: "Group by machine",
    plain: "No machine groups",
    none: "No machine",
    unknown: "Unknown machine",
    expand: (machine) => `Expand machine ${machine}`,
    collapse: (machine) => `Collapse machine ${machine}`,
    kinds: { local: "Local computer", primary: "Main server", other: "Other machine" },
  },
  health: {
    error: "Error",
    "manual-stop": "Stopped manually",
    children: "Has failed or stopped child sessions",
  },
  continue: {
    label: "Continue",
    offline: "The machine is offline. Try again later.",
    queuedOffline: "The machine is offline. The request to continue was queued.",
    failed: "Could not continue the thread. Check the connection and try again.",
  },
  admission: {
    label: "Check executor admission",
    detail: "Pooler may release the admission after it checks that the process has stopped.",
    title: "Executor admission",
    close: "Close",
    results: {
      checking: "Checking the admission in Pooler…",
      changed: "The thread has changed. Open the menu again.",
      absent: "Pooler found no admission for this thread. The state of the process is unknown.",
      active: "Pooler reports an active admission. Whether the process responds was not checked.",
      ambiguous: "Pooler could not tell which admission belongs to this thread.",
      noId: "The state of the admission is unknown. Pooler returned no ID to check.",
      absentAfterCheck: "The second check found no admission. The state of the process is unknown.",
      kept: "The check did not confirm that the selected admission was released.",
      released: "Pooler checked and released the admission of this thread.",
      failed: "Could not get the result of the check. The state of the admission is unknown.",
    },
  },
  restart: {
    label: "Restart session",
    detail: "Stop the process and clear the context",
    detailBusy: "The restart is already running…",
    question: "Restart the session?",
    effect: "The stuck process will be stopped and unloaded, and the model context cleared in the same thread.",
    kept: "Child threads, the conversation history and links stay. The thread remains ready for a new message.",
    recover: "Ask to restore the context right away",
    recoverDetail: "Sends a short message to this thread and starts a new model turn.",
    cancel: "Cancel",
    busy: "Restarting…",
    done: "The session was restarted and the context cleared.",
    recoverySent: "The session was restarted and the context cleared. The model was asked to restore the context.",
    recoveryFailed:
      "The session was restarted and the context cleared. The recovery message could not be sent.",
    recoveryUnconfirmed:
      "The session was restarted and the context cleared. Sending the recovery message was not confirmed in time, check the thread.",
    failures: {
      gone: "The thread is archived or deleted. The restart was cancelled.",
      "host-offline": "The machine is offline. Try again later.",
      "read-failed": "Could not check the state of the thread. Check the connection and try again.",
      "stop-failed": "Could not stop the session. The context was not cleared.",
      "stop-timeout": "The session did not stop in time. The context was not cleared, try again later.",
      "clear-failed": "The session was stopped, but the context could not be cleared. Try again.",
    },
  },
};

export const copy: Record<UiLanguage, Copy> = { ru, en };

/** The language of the interface; the component follows a change made anywhere. */
export function useUiLanguage(): UiLanguage {
  return useSyncExternalStore(subscribeUiLanguage, readUiLanguage, readUiLanguage);
}

export const useCopy = (): Copy => copy[useUiLanguage()];

/** For messages shown once, outside of a component. */
export const currentCopy = (): Copy => copy[readUiLanguage()];
