import {
  UI_LANGUAGE_KEY,
  readUiLanguage,
  subscribeUiLanguage,
  type UiLanguage,
} from './ui-language.ts';

// All user-facing texts for Federation in English and Russian. Keep this module
// free of React and heavy imports so the content script starts immediately.
// Texts for agents, tool outputs, CLI answers, logs, keys, codes and IDs stay
// untranslated next to their code.
const en = {
  bridgeState: {
    open: 'open',
    connecting: 'connecting',
    offline: 'offline',
  },
  machines: {
    remoteMachineName: (hostName: string, peerLabel: string, serverId: string) =>
      `🌐 ${hostName} · Remote BB: ${peerLabel} (${serverId})`,
    permissions: {
      full: 'Full Access',
      auto: 'Approve for me',
      'accept-edits': 'Accept Edits',
      unknown: 'Unknown',
    },
    panelLabel: 'Machines on remote BB servers',
    panelTitle: '🌐 Machines on remote BB servers',
    panelNote: 'These machines belong to their remote BB server. Manage them there; they are not enrolled in this BB.',
    groupHeading: (label: string, serverId: string) => `Remote BB: ${label} (${serverId})`,
    detail: (bridgeState: string, permission: string) =>
      `Remote bridge: ${bridgeState} · Permissions on remote server: ${permission}`,
  },
  approval: {
    stopPrompt: 'Stop the current active turn on this remote BB thread?',
    sendPrompt: 'Send a message to this remote BB thread?',
    unverifiedTarget: 'The remote target could not be verified.',
    submitFailed: 'BB could not submit your decision.',
    deny: 'Deny',
    cancel: 'Cancel',
    approveStop: 'Approve stop',
    approveSend: 'Approve send',
  },
  attachments: {
    rowLabel: 'Remote threads',
    attach: '+ Attach',
    close: 'Close',
    watching: 'watching',
    notWatching: 'not watching',
    server: 'Server',
    searchPlaceholder: 'Search remote threads',
    more: 'More',
    limitReached: 'Remote list limit reached; refine the search.',
    unavailable: (reason: string) => `Unavailable: ${reason}`,
    detachLabel: (name: string) => `Detach ${name}`,
    cannotOpen: 'Cannot open this remote thread. Check the federation connection and thread ownership.',
  },
  threadStatus: {
    idle: 'idle',
    active: 'active',
    running: 'running',
    starting: 'starting',
    stopping: 'stopping',
    pending: 'pending',
    queued: 'queued',
    waiting: 'waiting',
    completed: 'completed',
    interrupted: 'interrupted',
    archived: 'archived',
    draft: 'draft',
    error: 'error',
    failed: 'failed',
    unavailable: 'unavailable',
    unknown: 'unknown',
  },
  transportErrors: {
    imageUnreachable: 'Remote image transfer failed or was cancelled. It was not retried.',
    remoteUnreachable: (label: string, error: string) => `Remote server "${label}" is unreachable: ${error}`,
    idConflict: (id: string) => `Identifier ${id} exists on multiple servers.`,
    mixedOwner: 'One request mixes objects from different servers.',
    primaryOwnerUnavailable: 'Cannot establish thread ownership on the primary server.',
    invalidRemoteThread: 'Invalid remote thread identity.',
    ownerUnavailable: 'Thread ownership could not be established on the configured servers.',
    pluginNotFederated: (plugin: string, label: string) =>
      `Plugin "${plugin}" cannot act on "${label}" objects in this pilot.`,
    bodyUnsupported: 'Only JSON bodies are federated.',
    newMachineUnsupported: (label: string) => `Creating a machine on "${label}" is not part of the pilot.`,
    sectionUnsupported: (label: string) => `Local thread sections cannot hold "${label}" threads.`,
    filesUnsupported: (label: string) => `File access on "${label}" machines is not part of the pilot.`,
    imageInvalid: 'Invalid remote image address.',
    machineManagement: 'Manage this machine on its remote BB server.',
    systemUnsupported: (pathname: string, label: string) => `${pathname} is not federated for "${label}".`,
    readOnly: 'Remote writes are unavailable through the browser federation proxy.',
  },
  serverErrors: {
    invalidAttachmentStatus: 'Invalid attachment status',
    invalidCandidateServers: 'Invalid candidate servers',
    invalidCandidatePage: 'Invalid candidate page',
    bindingAlreadyRemoved: 'Binding was already removed',
    jsonRequired: 'JSON required',
    requestTooLarge: 'Request too large',
    invalidRequest: 'Invalid request',
    remoteScopeUnavailable: 'Remote scope unavailable',
    remoteScopeChanged: 'Remote scope changed',
    bindingUnavailable: 'Binding unavailable or owner invalid',
    invalidPage: 'Invalid page',
    candidatesUnavailable: 'Candidates unavailable',
    invalidFederationRequest: 'Invalid federation request',
    routeUnavailable: 'Route unavailable through the federation read proxy.',
    routeOrScopeUnavailable: 'Route or scope is unavailable through the federation read proxy.',
    remoteScopeDisabled: 'Remote scope is disabled.',
    invalidNavigationTarget: 'Invalid navigation target',
    outsideConfiguredProject: 'Request is outside the configured project.',
    bridgeOffline: 'Bridge machine offline',
    bridgeUnavailable: 'Bridge worker unavailable',
    sshUnavailable: 'SSH unavailable',
    remoteBbUnavailable: 'Remote BB unavailable',
    agentReadsDisabled: 'Agent reads are not enabled for this server.',
    projectMismatch: 'Project does not match the selected server.',
    connectionChangedDuringRead: 'Remote connection changed during the read.',
    threadOutsideProject: 'Thread is outside the selected remote project.',
    invalidScopedThreadList: 'Invalid scoped thread list.',
    pageExceedsLimit: 'Page exceeds the output limit; use a smaller limit.',
    invalidDescendingPage: 'Invalid descending event page.',
    invalidDescendingIdentity: 'Invalid descending event identity or sequence.',
    eventTooLarge: 'One event exceeds the output limit; open the original BB.',
    ownerUnverified: 'Current live local thread/project could not be verified.',
    localThreadStopping: 'The local thread is stopping.',
    readPermissionChanged: 'Remote read permission or project scope changed.',
    bindingConfigChanged: 'Binding configuration changed.',
    baselineUnavailable: 'Reliable attach baseline is unavailable.',
    cannotEstablishBaseline: 'Cannot establish a reliable baseline.',
    configChangedDuringAttach: 'Configuration changed during attach.',
    bindingNeedsBaseline: 'Existing binding needs a verified baseline.',
    bindingChangedBeforeDetach: 'Binding changed before detach.',
    imageOutsideProject: 'Image is outside the configured remote project.',
    imageConfigChanged: 'Remote configuration changed during image transfer.',
    imageReadScopeRequired: 'Remote read scope is required.',
    imageTransferFailed: 'Image transfer failed',
    imageUploadDisabled: 'Remote attachment upload is disabled under this policy.',
    invalidImageAddress: 'Invalid image address.',
    imageSizeLimit: 'Remote images must be between 1 byte and 4 MiB.',
    imageMimeUnsupported: 'Remote images support PNG, JPEG, GIF and WebP with matching content and MIME type.',
    federationUnavailable: (status: string) => `Federation unavailable (${status})`,
    primaryCollision: (id: string) => `Identifier collision on primary: ${id}`,
    remoteImageHttp: (status: string) => `Remote image returned HTTP ${status}.`,
  },
};

export type Copy = typeof en;

const ru: Copy = {
  bridgeState: {
    open: 'подключён',
    connecting: 'подключается',
    offline: 'нет связи',
  },
  machines: {
    remoteMachineName: (hostName, peerLabel, serverId) =>
      `🌐 ${hostName} · Удалённый BB: ${peerLabel} (${serverId})`,
    permissions: {
      full: 'Полный доступ',
      auto: 'Подтверждать за меня',
      'accept-edits': 'Принимать правки',
      unknown: 'Неизвестно',
    },
    panelLabel: 'Машины на удалённых серверах BB',
    panelTitle: '🌐 Машины на удалённых серверах BB',
    panelNote: 'Эти машины относятся к удалённому серверу BB. Управляйте ими там — к этому BB они не подключены.',
    groupHeading: (label, serverId) => `Удалённый BB: ${label} (${serverId})`,
    detail: (bridgeState, permission) =>
      `Удалённый мост: ${bridgeState} · Права на удалённом сервере: ${permission}`,
  },
  approval: {
    stopPrompt: 'Остановить текущий ход в этом удалённом треде BB?',
    sendPrompt: 'Отправить сообщение в этот удалённый тред BB?',
    unverifiedTarget: 'Не удалось проверить удалённый тред.',
    submitFailed: 'BB не смог отправить ваше решение.',
    deny: 'Отклонить',
    cancel: 'Отмена',
    approveStop: 'Разрешить остановку',
    approveSend: 'Разрешить отправку',
  },
  attachments: {
    rowLabel: 'Удалённые треды',
    attach: '+ Привязать',
    close: 'Закрыть',
    watching: 'отслеживается',
    notWatching: 'не отслеживается',
    server: 'Сервер',
    searchPlaceholder: 'Поиск удалённых тредов',
    more: 'Ещё',
    limitReached: 'Достигнут предел списка. Уточните поиск.',
    unavailable: reason => `Недоступно: ${reason}`,
    detachLabel: name => `Отвязать ${name}`,
    cannotOpen: 'Не удалось открыть этот удалённый тред. Проверьте соединение федерации и принадлежность треда.',
  },
  threadStatus: {
    idle: 'ожидает',
    active: 'работает',
    running: 'работает',
    starting: 'запускается',
    stopping: 'останавливается',
    pending: 'в очереди',
    queued: 'в очереди',
    waiting: 'ожидает',
    completed: 'завершён',
    interrupted: 'прерван',
    archived: 'в архиве',
    draft: 'черновик',
    error: 'ошибка',
    failed: 'ошибка',
    unavailable: 'недоступен',
    unknown: 'неизвестно',
  },
  transportErrors: {
    imageUnreachable: 'Не удалось загрузить удалённое изображение или загрузка отменена. Повторная попытка не выполнялась.',
    remoteUnreachable: (label, error) => `Удалённый сервер «${label}» недоступен: ${error}`,
    idConflict: id => `Идентификатор ${id} есть на нескольких серверах.`,
    mixedOwner: 'В одном запросе смешаны объекты с разных серверов.',
    primaryOwnerUnavailable: 'Не удалось проверить принадлежность треда на основном сервере.',
    invalidRemoteThread: 'Неверные данные удалённого треда.',
    ownerUnavailable: 'Не удалось определить сервер этого треда среди настроенных.',
    pluginNotFederated: (plugin, label) => `Плагин «${plugin}» не работает с объектами «${label}».`,
    bodyUnsupported: 'Через федерацию передаются только JSON-запросы.',
    newMachineUnsupported: label => `Создание машины на «${label}» через федерацию недоступно.`,
    sectionUnsupported: label => `Локальные разделы не могут содержать треды «${label}».`,
    filesUnsupported: label => `Доступ к файлам на машинах «${label}» через федерацию недоступен.`,
    imageInvalid: 'Неверный адрес удалённого изображения.',
    machineManagement: 'Управляйте этой машиной на её удалённом сервере BB.',
    systemUnsupported: (pathname, label) => `Маршрут ${pathname} не поддерживается федерацией для «${label}».`,
    readOnly: 'Запись на удалённый сервер через браузерный прокси федерации недоступна.',
  },
  serverErrors: {
    invalidAttachmentStatus: 'Неверный ответ о привязанных тредах',
    invalidCandidateServers: 'Неверный список серверов',
    invalidCandidatePage: 'Неверный список тредов',
    bindingAlreadyRemoved: 'Привязка уже удалена',
    jsonRequired: 'Требуется запрос в формате JSON',
    requestTooLarge: 'Слишком большой запрос',
    invalidRequest: 'Неверный запрос',
    remoteScopeUnavailable: 'Удалённый проект недоступен',
    remoteScopeChanged: 'Настройки удалённого проекта изменились',
    bindingUnavailable: 'Привязка недоступна или неверный владелец треда',
    invalidPage: 'Неверные параметры списка',
    candidatesUnavailable: 'Не удалось загрузить список тредов',
    invalidFederationRequest: 'Неверный запрос федерации',
    routeUnavailable: 'Этот маршрут недоступен через прокси чтения федерации.',
    routeOrScopeUnavailable: 'Этот маршрут или доступ закрыт для прокси чтения федерации.',
    remoteScopeDisabled: 'Доступ к удалённому проекту отключён.',
    invalidNavigationTarget: 'Неверная цель перехода',
    outsideConfiguredProject: 'Запрос выходит за пределы настроенного проекта.',
    bridgeOffline: 'Машина-мост не в сети',
    bridgeUnavailable: 'Процесс моста недоступен',
    sshUnavailable: 'SSH недоступен',
    remoteBbUnavailable: 'Удалённый BB недоступен',
    agentReadsDisabled: 'Чтение для агентов на этом сервере не включено.',
    projectMismatch: 'Проект не совпадает с выбранным сервером.',
    connectionChangedDuringRead: 'Настройки соединения изменились во время чтения.',
    threadOutsideProject: 'Тред не относится к выбранному удалённому проекту.',
    invalidScopedThreadList: 'Неверный список тредов проекта.',
    pageExceedsLimit: 'Страница превышает ограничение размера. Уменьшите размер запроса.',
    invalidDescendingPage: 'Неверная страница событий.',
    invalidDescendingIdentity: 'Неверный порядок или идентификатор событий.',
    eventTooLarge: 'Одно событие превышает ограничение размера. Откройте исходный BB.',
    ownerUnverified: 'Не удалось проверить текущий локальный тред и проект.',
    localThreadStopping: 'Локальный тред останавливается.',
    readPermissionChanged: 'Права чтения или настройки удалённого проекта изменились.',
    bindingConfigChanged: 'Настройки привязки изменились.',
    baselineUnavailable: 'Не удалось получить надёжную точку отсчёта для привязки.',
    cannotEstablishBaseline: 'Не удалось определить точку отсчёта для привязки.',
    configChangedDuringAttach: 'Настройки изменились во время привязки.',
    bindingNeedsBaseline: 'Существующей привязке нужна проверенная точка отсчёта.',
    bindingChangedBeforeDetach: 'Привязка изменилась перед отключением.',
    imageOutsideProject: 'Изображение не относится к настроенному удалённому проекту.',
    imageConfigChanged: 'Настройки удалённого сервера изменились во время загрузки изображения.',
    imageReadScopeRequired: 'Нужно право чтения для удалённого сервера.',
    imageTransferFailed: 'Не удалось загрузить изображение',
    imageUploadDisabled: 'Загрузка вложений на удалённый сервер запрещена настройками.',
    invalidImageAddress: 'Неверный адрес изображения.',
    imageSizeLimit: 'Размер удалённого изображения должен быть от 1 байта до 4 МиБ.',
    imageMimeUnsupported: 'Поддерживаются только PNG, JPEG, GIF и WebP с совпадающим содержимым и типом MIME.',
    federationUnavailable: status => `Федерация недоступна (${status})`,
    primaryCollision: id => `Конфликт идентификатора с основным сервером: ${id}`,
    remoteImageHttp: status => `Удалённый сервер вернул HTTP ${status} для изображения.`,
  },
};

export const copy: Record<UiLanguage, Copy> = {ru, en};

const VPN_GUARD_KEY = 'vpn-guard-language';

type WindowLike = {
  oxiUnsavedUiLanguage?: UiLanguage;
  localStorage?: {getItem(key: string): string | null};
  navigator?: {language?: string};
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
};

/** Read UI language for `win`, delegating to the shared helper in the browser window. */
export function readLanguage(win?: WindowLike): UiLanguage {
  if (!win || (typeof window !== 'undefined' && win === (window as unknown as WindowLike))) {
    return readUiLanguage();
  }
  const unsaved = win.oxiUnsavedUiLanguage;
  if (unsaved === 'ru' || unsaved === 'en') return unsaved;
  try {
    for (const key of [UI_LANGUAGE_KEY, VPN_GUARD_KEY]) {
      const saved = win.localStorage?.getItem(key);
      if (saved === 'ru' || saved === 'en') return saved;
    }
  } catch { /* no access to storage: follow the browser */ }
  return /^ru(-|$)/i.test(win.navigator?.language ?? '') ? 'ru' : 'en';
}

/** Subscribe to UI language changes on `win`, delegating to the shared helper in the browser window. */
export function subscribeLanguage(win: WindowLike | undefined, changed: () => void): () => void {
  if (!win || (typeof window !== 'undefined' && win === (window as unknown as WindowLike))) {
    return subscribeUiLanguage(changed);
  }
  win.addEventListener?.(UI_LANGUAGE_KEY, changed);
  win.addEventListener?.('storage', changed);
  return () => {
    win.removeEventListener?.(UI_LANGUAGE_KEY, changed);
    win.removeEventListener?.('storage', changed);
  };
}

export function bridgeStateText(t: Copy, state: string): string {
  const states = t.bridgeState as Record<string, string>;
  return Object.hasOwn(states, state) ? states[state] : state;
}

export function threadStatusText(t: Copy, status: string | null | undefined): string {
  if (!status) return t.threadStatus.unknown;
  const statuses = t.threadStatus as Record<string, string>;
  return Object.hasOwn(statuses, status) ? statuses[status] : status;
}

let exactServerTranslations: Map<string, string> | null = null;
function serverErrorMap(): Map<string, string> {
  if (exactServerTranslations) return exactServerTranslations;
  const map = new Map<string, string>();
  map.set(copy.en.attachments.cannotOpen, copy.ru.attachments.cannotOpen);
  for (const [key, value] of Object.entries(copy.en.serverErrors)) {
    if (typeof value !== 'string') continue;
    const translated = copy.ru.serverErrors[key as keyof Copy['serverErrors']];
    if (typeof translated === 'string') map.set(value, translated);
  }
  exactServerTranslations = map;
  return map;
}

/** Translate known English server/client error texts for the active language; keep unknown details intact. */
export function translateServerText(t: Copy, message: string): string {
  if (t === copy.en) return message;
  const exact = serverErrorMap().get(message);
  if (exact !== undefined) return exact;
  let match = /^Federation unavailable \(([^)]+)\)$/.exec(message);
  if (match) return t.serverErrors.federationUnavailable(match[1]);
  match = /^Identifier collision on primary: (.+)$/.exec(message);
  if (match) return t.serverErrors.primaryCollision(match[1]);
  match = /^Remote image returned HTTP (\d+)\.$/.exec(message);
  if (match) return t.serverErrors.remoteImageHttp(match[1]);
  return message;
}
