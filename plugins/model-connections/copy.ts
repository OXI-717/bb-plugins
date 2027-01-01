import type { UiLanguage } from "./ui-language";

// All interface texts that exist in both languages. The server and catalog take
// their Russian strings from here too, so this file must stay free of React;
// the hooks are in use-copy.ts. Agent prompts and CLI responses do not depend
// on the interface language and stay next to their code.
export const DETAIL_CODES = [
  "needsCheck",
  "poolUnavailable",
  "poolTimeout",
  "routeDisabled",
  "noEnabledAccounts",
  "viaPool",
  "localAuth",
  "notInstalled",
  "loginRequired",
  "reloginRequired",
  "updateRequired",
  "connectionUnavailable",
  "externalCodexPool",
  "externalCodexPoolUnavailable",
  "threadRouteUnconfirmed",
  "onServer",
  "serverNoModels",
] as const;

export type DetailCode = (typeof DETAIL_CODES)[number];

const ru = {
  language: "Язык",
  panelLabel: "Выбор модели",
  lead: "Выберите подключение и модель",
  starOnGitHub: "Звезда на GitHub",
  refresh: "Обновить подключения",
  machine: "Машина",
  searchLabel: "Найти подключение",
  searchPlaceholder: "Найти подключение…",
  checking: "Проверяю подключения…",
  poolUnavailableNotice:
    "Пул сейчас недоступен. Его подключения не будут выданы за локальные.",
  poolTimeoutNotice:
    "Пул не успел ответить, поэтому его подключения пока закрыты. Обновите список.",
  groups: {
    local: "Локальные подключения",
    pool: "Pooler",
    here: "Прямо в этом чате",
    child: "Дочерним чатом",
  },
  loading: "Загрузка…",
  noMatchingConnections: "Нет подходящих подключений",
  hiddenAndUnavailable: "Скрытые и недоступные",
  currentEngine: "Текущий движок",
  show: "Показать",
  hide: "Скрыть",
  showInList: "Показать в списке",
  hideInChooser: "Скрыть только в этом выборщике",
  applyHint: "Изменение не прервёт текущий ответ.",
  otherEngineHint: "Другой движок продолжит работу в новом треде.",
  childChatHint:
    "Этот движок работает в дочернем чате на машине. Создайте его здесь или попросите harness.",
  serverHint:
    "Движок работает на сервере BB и не занимает машину. Рабочая среда в форме создания для него только подсказка.",
  speedModeHint:
    "Выбранный режим скорости можно использовать при создании нового треда.",
  saving: "Сохраняю…",
  applyNextTurn: "Применить со следующего хода",
  continueInNewThread: "Продолжить в новом треде",
  createThread: "Создать тред",
  backToConnections: "← К подключениям",
  newThread: "Новый тред",
  createFailed: "Запрос не завершился:",
  errors: {
    refreshFailed: "Не удалось обновить подключения. Попробуйте ещё раз.",
    visibilityFailed: "Не удалось сохранить видимость подключения.",
    applyFailed:
      "Не удалось применить выбор. Обновите подключения и проверьте модель.",
    requestStorageFailed:
      "Не удалось сохранить запрос. Проверьте хранилище браузера",
  },
  notices: {
    applied: "Модель выбрана. Она применится со следующего хода.",
  },
  details: {
    needsCheck: "Нужна проверка подключения",
    poolUnavailable: "Пул недоступен",
    poolTimeout: "Пул не успел ответить",
    routeDisabled: "Маршрут выключен",
    noEnabledAccounts: "Нет включённых аккаунтов",
    viaPool: "Через пул",
    localAuth: "Локальная авторизация",
    notInstalled: "Не установлен",
    loginRequired: "Требуется вход",
    reloginRequired: "Требуется повторный вход",
    updateRequired: "Требуется обновление",
    connectionUnavailable: "Подключение недоступно",
    externalCodexPool: "Внешний пул Codex",
    externalCodexPoolUnavailable: "Внешний пул Codex недоступен",
    threadRouteUnconfirmed: "Маршрут треда не подтверждён",
    onServer: "Работает на сервере BB, не на машине",
    serverNoModels: "На сервере BB нет доступных моделей. Проверьте вход в настройках BB",
  } satisfies Record<DetailCode, string>,
  server: {
    bbTimeout: "BB не ответил за 20 секунд. Повторите попытку",
    environmentUnavailable: "Рабочая среда треда недоступна",
    threadUnavailable: "Тред недоступен",
    chooseAvailableMachine: "Выберите доступную машину",
    threadMachineChanged: "Машина треда изменилась",
    otherEngineNewThread: "Другой движок запускается в новом треде",
    connectionChanged: "Подключение изменилось. Обновите список",
    poolTimeout: "Пул не успел ответить. Повторите попытку",
    threadTreeTooDeep:
      "BB не создаёт треды на такой глубине дерева. Продолжите из треда уровнем выше или создайте тред без исходного",
    connectionNotFound: "Подключение не найдено",
    requestChanged: "Запрос изменился. Проверьте уже созданные треды",
    launchAlreadyRequested:
      "Запуск уже запрошен. Проверьте список тредов перед повтором",
    differentConnectionSelected:
      "Выбрано другое подключение. Вернитесь к списку",
    chooseMachineEnvironment: "Выберите рабочую среду на конкретной машине",
    sourceThreadUnavailable:
      "Исходный тред недоступен или находится в другом проекте",
    confirmModelChoice: "Подтвердите выбор модели в форме создания",
    requestAlreadySending: "Этот запрос уже отправляется",
    unconfirmedLaunches:
      "Есть неподтверждённые запуски. Проверьте список тредов",
  },
};

export type Copy = typeof ru;

const en: Copy = {
  language: "Language",
  panelLabel: "Model chooser",
  lead: "Choose a connection and model",
  starOnGitHub: "Star on GitHub",
  refresh: "Refresh connections",
  machine: "Machine",
  searchLabel: "Find connection",
  searchPlaceholder: "Find connection…",
  checking: "Checking connections…",
  poolUnavailableNotice:
    "The pool is currently unavailable. Its connections will not be shown as local.",
  poolTimeoutNotice:
    "The pool did not respond in time, so its connections are closed for now. Refresh the list.",
  groups: {
    local: "Local connections",
    pool: "Pooler",
    here: "In this chat",
    child: "As a child chat",
  },
  loading: "Loading…",
  noMatchingConnections: "No matching connections",
  hiddenAndUnavailable: "Hidden and unavailable",
  currentEngine: "Current engine",
  show: "Show",
  hide: "Hide",
  showInList: "Show in the list",
  hideInChooser: "Hide in this chooser only",
  applyHint: "This change will not interrupt the current response.",
  otherEngineHint: "A different engine will continue the work in a new thread.",
  childChatHint:
    "This engine works in a child chat on a machine. Create it here or ask the harness.",
  serverHint:
    "This engine runs on the BB server and does not occupy a machine. For it, the environment in the creation form is only a hint.",
  speedModeHint:
    "The selected speed mode can be used when creating a new thread.",
  saving: "Saving…",
  applyNextTurn: "Apply from the next turn",
  continueInNewThread: "Continue in a new thread",
  createThread: "Create thread",
  backToConnections: "← Back to connections",
  newThread: "New thread",
  createFailed: "The request did not complete:",
  errors: {
    refreshFailed: "Could not refresh connections. Please try again.",
    visibilityFailed: "Could not save connection visibility.",
    applyFailed:
      "Could not apply the selection. Refresh connections and check the model.",
    requestStorageFailed:
      "Could not save the request. Check browser storage",
  },
  notices: {
    applied: "Model selected. It will apply from the next turn.",
  },
  details: {
    needsCheck: "Connection check needed",
    poolUnavailable: "Pool unavailable",
    poolTimeout: "Pool did not respond in time",
    routeDisabled: "Route disabled",
    noEnabledAccounts: "No enabled accounts",
    viaPool: "Via pool",
    localAuth: "Local authentication",
    notInstalled: "Not installed",
    loginRequired: "Sign-in required",
    reloginRequired: "Sign in again",
    updateRequired: "Update required",
    connectionUnavailable: "Connection unavailable",
    externalCodexPool: "External Codex pool",
    externalCodexPoolUnavailable: "External Codex pool unavailable",
    threadRouteUnconfirmed: "Thread route unconfirmed",
    onServer: "Runs on the BB server, not on a machine",
    serverNoModels: "No models available on the BB server. Check the sign-in in BB settings",
  },
  server: {
    bbTimeout: "BB did not respond within 20 seconds. Please try again",
    environmentUnavailable: "Thread environment is unavailable",
    threadUnavailable: "Thread is unavailable",
    chooseAvailableMachine: "Choose an available machine",
    threadMachineChanged: "The thread machine changed",
    otherEngineNewThread: "A different engine starts in a new thread",
    connectionChanged: "Connection changed. Refresh the list",
    poolTimeout: "The pool did not respond in time. Please try again",
    threadTreeTooDeep:
      "BB does not create threads this deep in the tree. Continue from a thread one level up or create one without a source thread",
    connectionNotFound: "Connection not found",
    requestChanged: "The request changed. Check already created threads",
    launchAlreadyRequested:
      "Launch already requested. Check the thread list before retrying",
    differentConnectionSelected:
      "A different connection is selected. Return to the list",
    chooseMachineEnvironment: "Choose an environment on a specific machine",
    sourceThreadUnavailable:
      "The source thread is unavailable or in another project",
    confirmModelChoice: "Confirm the model selection in the creation form",
    requestAlreadySending: "This request is already being sent",
    unconfirmedLaunches:
      "There are unconfirmed launches. Check the thread list",
  },
};

export const copy: Record<UiLanguage, Copy> = { ru, en };
