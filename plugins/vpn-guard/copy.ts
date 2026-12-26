import type {AutomationRefusal} from './automation-contract.js';
import type {UiLanguage} from './ui-language.js';
export type Language = UiLanguage;
export const copy = {
  ru: {
    blockHost:'Заблокировать',unblockHost:'Снять блок',hostBlocked:'Ручной блок этой машины',hostNotBlocked:'Ручного блока нет',globalBlocked:'Общий ручной блок',hostBlockHelp:'Блокировка у машины действует только на её защищённые сессии. Другие машины продолжают работать. Подключение VPN не снимает ручной блок.',
    statusUnavailable:'Статус недоступен',changes:'Снятие и ослабление защиты',changesHelp:'Здесь до 100 последних записей. Журнал показывает изменения, но сам ничего не останавливает.',noChanges:'Записей пока нет.',changedBy:'Кто',events:'Журнал событий',noEvents:'Событий пока нет.',checking:'Проверяется',coordinating:'Применяется',coordinatingHelp:'Контроллер выполняет запрос. Проверка защиты продолжает работать.',retryAfter:'Следующая попытка не раньше',
    noNativeRecovery:'Нет пауз от Guard',
    nativeScope:'Действует на всех машинах: только встроенные Codex и Claude.',nativeDetails:'Область и ограничения отключения',
    verifiedPolicy:'Обязательная проверка VPN',
    cachedStatus:'Последние данные не подтверждены. Обновите состояние перед изменениями.',stateUnavailable:'Состояние защиты ещё не подтверждено.',
    nativeState:'Плагины BB',machineSettings:'Настройки машин',noMachines:'Машины для защиты не выбраны.',controlHelp:'Как работает блокировка',enforceHelp:'Потеря или неизвестный VPN → блок агентов.',observeHelp:'Наблюдение: блокировка по VPN выключена.',controllerOptional:'Контроллер не подключён. Это необязательная интеграция; управление автоматизациями здесь недоступно.',policyOnly:'Guard автоматически включает свои плагины после подтверждения VPN на всех выбранных машинах и снятия ручного блока.',restorePlugins:'Восстановить плагины',restoreBlocked:'Сначала снимите ручной блок и дождитесь подтверждённого VPN на выбранных машинах.',
    restoreInventory:'Сохранённые расписания',guardHold:'Пауза от VPN Guard',manualHold:'Ручная пауза',emergencyHold:'Аварийная остановка',overview:'Общее состояние',pool:'Пул',automations:'Автоматизации',recovery:'Восстановление',linked:'Подключено',notLinked:'Не подключено',partial:'Блокировка или действие выполнены не полностью',paused:'На паузе',available:'Доступны',pendingRecovery:'Ожидает возобновления',pausedSchedules:'Расписаний на паузе',activeRun:'Активный или непроверенный запуск',pauseAutomations:'Приостановить',resumeAutomations:'Возобновить',restoreAutomationsHelp:'После восстановления VPN расписания контроллера возобновляются автоматически, в том числе изменённые. Ручная пауза и аварийный стоп сохраняются. Уже выполняющиеся скрипты могут продолжаться.',legacyPause:'Есть отдельный замок автоматизаций или аварийный STOP.',controllerSetup:'Подключение контроллера',controllerPath:'Исполняемый файл контроллера на сервере BB',connectController:'Подключить',disconnectController:'Отключить',direct:'Прямое подключение',verifiedIpv4:'IPv4 подтверждён',unverifiedVpn:'Трафик не подтверждён',

    serverScopeWarning:'Машина сервера не выбрана или не определена: ручной блок Guard не защищает сетевые вызовы пула на ней.',poolHelp:'В Pooler включите «Подчиняться VPN Guard»: тогда ручной блок закроет также сетевые вызовы пула. Без этой связи Guard управляет только тредами BB.',title:'OXI VPN Guard', description:'Защищает все движки на выбранных машинах. Исключения — только Kimi и GLM (Z.ai).',
    language:'Язык', machines:'Машины', machinesHelp:'Выберите машины для защиты, включая сервер пула. Статус VPN читается на каждой из них отдельно.',
    connected:'VPN подключён',disconnected:'VPN отключён',unknown:'VPN неизвестен',outside:'Вне защиты',unavailable:'Недоступна',
    control:'Управление',observe:'Наблюдение',enforce:'Защита по VPN',refresh:'Обновить статус',refreshing:'Обновляем…',statusReceived:'Данные получены',
    modeHelp:'Наблюдение не блокирует работу. Защита по VPN удерживает новые сообщения и останавливает защищённые треды при потере VPN.',
    block:'Заблокировать все выбранные',unblock:'Снять общий блок',blocked:'Ручной блок включён',notBlocked:'Ручной блок выключен',
    blockHelp:'Ручной блок действует даже при подключённом VPN и в режиме наблюдения. Он сохраняется после перезапуска. Снятие блока возвращает выбранный режим; остановленные задачи не запускаются повторно.',
    stopped:'Ранее остановлено Guard',stoppedHelp:'Это история до 100 тредов, которые Guard ранее останавливал, а не число заблокированных сейчас. Они могли уже продолжить работу или завершиться. Guard не продолжает остановленные треды автоматически. «Продолжить» отправляет обычное сообщение в тред после проверки VPN. Если после остановки в треде уже были изменения, откройте его и продолжите вручную.',resumeThread:'Продолжить',resumeRequested:'Запуск запрошен',resumeThreadError:'Не удалось продолжить. Откройте тред: он мог уже измениться, либо VPN ещё не подтверждён.',noStopHistory:'Записей об остановках пока нет.',loadingThreadTitles:'Загружаем названия тредов…',untitledThread:'Без названия',threadUnavailable:'Тред недоступен',native:'Блокировка встроенных плагинов',
    nativeHelp:'Отключает встроенные плагины Codex и Claude на ВСЕХ машинах при ручном блоке или потере VPN в режиме защиты. Cursor и Devin не отключаются этим способом. Уже открытые соединения могут продолжать работать.',
    suspend:'Приостанавливать встроенные Codex и Claude без VPN',owned:'Отключены Guard',ambiguous:'Нужна ручная проверка',none:'Нет',
    restoreHelp:'Плагины, отключённые до Guard, не включаются. Повторное ручное отключение уже приостановленного плагина BB не различает.',
    restore:'Восстановить',ack:'Подтвердить',limits:'Границы защиты',
    limitText:'«Отправить сейчас» обходит очередь. Уже выполняющиеся скрипты, сетевые запросы и bridge-процессы не гарантированно останавливаются. Это управление BB, а не сетевой firewall. Обнаружение потери VPN занимает до 5 секунд плюс время проверки машины и остановки.',
    starOnGitHub:'Звезда на GitHub',errorDetails:'Технические подробности',error:'Не удалось выполнить действие',loading:'Загрузка',mode:'Режим',
  },
  en: {
    blockHost:'Block',unblockHost:'Unblock',hostBlocked:'This machine is manually blocked',hostNotBlocked:'No manual block',globalBlocked:'Global manual block',hostBlockHelp:'A machine block affects only its protected sessions. Other machines keep working. VPN recovery does not release a manual block.',
    statusUnavailable:'Status unavailable',changes:'Released or weakened protection',changesHelp:'Up to 100 latest entries. The log shows changes and does not stop anything itself.',noChanges:'No entries yet.',changedBy:'By',events:'Event history',noEvents:'No events yet.',checking:'Checking',coordinating:'Applying',coordinatingHelp:'A controller request is in progress. Protection checks continue independently.',retryAfter:'Next retry no earlier than',
    noNativeRecovery:'None paused by Guard',
    nativeScope:'Applies to all machines: native Codex and Claude only.',nativeDetails:'Suspension scope and limits',
    verifiedPolicy:'VPN verification required',
    cachedStatus:'Cached state is unverified. Refresh status before making changes.',stateUnavailable:'Protection state is not confirmed yet.',
    nativeState:'Native plugins',machineSettings:'Machine settings',noMachines:'No protected machines selected.',controlHelp:'How blocking works',enforceHelp:'Lost or unknown VPN evidence blocks protected agents.',observeHelp:'Observe only. Automatic VPN blocking is off.',controllerOptional:'Controller not connected. This integration is optional; automation controls are unavailable here.',policyOnly:'Guard automatically resumes its plugins once VPN is confirmed on all selected machines and the manual block is released.',restorePlugins:'Restore plugins',restoreBlocked:'Release the manual block and wait for confirmed VPN on selected machines.',
    restoreInventory:'Saved schedules',guardHold:'VPN Guard hold',manualHold:'Manual pause',emergencyHold:'Emergency stop',overview:'Overall status',pool:'Pool',automations:'Automations',recovery:'Recovery',linked:'Linked',notLinked:'Not linked',partial:'Protection or action incomplete',paused:'Paused',available:'Available',pendingRecovery:'Waiting to resume',pausedSchedules:'Paused schedules',activeRun:'Active or unverified run',pauseAutomations:'Pause',resumeAutomations:'Resume',restoreAutomationsHelp:'Controller-owned schedules resume automatically when VPN recovers, including edited schedules. Manual pause and emergency stop remain active. Running scripts may continue.',legacyPause:'A separate automation lock or emergency STOP remains.',controllerSetup:'Controller setup',controllerPath:'Controller executable on BB server host',connectController:'Connect',disconnectController:'Disconnect',direct:'Direct connection',verifiedIpv4:'IPv4 verified',unverifiedVpn:'Traffic unverified',

    serverScopeWarning:'The server machine is not selected or unknown: Guard manual block does not cover pool network calls there.',poolHelp:'Enable Follow VPN Guard in Pooler to also gate its provider-network calls. Without linkage, Guard controls BB threads only.',title:'OXI VPN Guard',description:'Protects all engines on selected machines. Only Kimi and GLM (Z.ai) are exempt.',
    language:'Language',machines:'Machines',machinesHelp:'Select protected machines, including the pool server. Each machine supplies its own VPN status.',
    connected:'VPN connected',disconnected:'VPN disconnected',unknown:'VPN unknown',outside:'Outside scope',unavailable:'Unavailable',
    control:'Controls',observe:'Observe',enforce:'Enforce VPN',refresh:'Refresh status',refreshing:'Refreshing…',statusReceived:'Data received',
    modeHelp:'Observe does not block work. Enforce VPN holds new messages and stops protected threads when VPN is unavailable.',
    block:'Block all selected',unblock:'Release global block',blocked:'Manual block is on',notBlocked:'Manual block is off',
    blockHelp:'Manual block applies even with connected VPN and in Observe mode. It survives restart. Unblock returns to the selected mode; stopped tasks are not replayed.',
    stopped:'Previously stopped by Guard',stoppedHelp:'This records up to 100 distinct threads, not a count of threads currently blocked. They may have resumed or finished. Guard does not automatically continue stopped threads. Continue sends a normal message after checking VPN. Threads changed since their stop must be continued from the thread itself.',resumeThread:'Continue',resumeRequested:'Start requested',resumeThreadError:'Could not continue. Open the thread: it may have changed or VPN is not verified yet.',noStopHistory:'No recorded stops yet.',loadingThreadTitles:'Loading thread titles…',untitledThread:'Untitled thread',threadUnavailable:'Thread unavailable',native:'Additional global suspension',
    nativeHelp:'Disables native Codex and Claude plugins on ALL machines during manual block or VPN loss in Enforce mode. Cursor and Devin are not disabled this way. Existing connections may continue.',
    suspend:'Pause native Codex and Claude without VPN',owned:'Disabled by Guard',ambiguous:'Needs manual review',none:'None',
    restoreHelp:'Plugins disabled before Guard are not enabled. BB cannot detect a redundant manual disable while a plugin is already paused by Guard.',
    restore:'Restore',ack:'Confirm',limits:'Protection limits',
    limitText:'Send-now bypasses admission. Running scripts, network requests and bridge processes are not guaranteed stopped. This controls BB, not a network firewall. VPN-loss detection takes up to 5 seconds plus host-check and stop latency.',
    starOnGitHub:'Star on GitHub',errorDetails:'Technical details',error:'Action failed',loading:'Loading',mode:'Mode',
  },
} as const;

const controllerProblems:Record<Language,Record<AutomationRefusal['code']|'timeout'|'unavailable',string>>={
  ru:{
    timeout:'Контроллер не успел закончить за отведённое время. Следующая попытка начнётся автоматически.',
    unavailable:'Контроллер не дал понятного ответа. Следующая попытка начнётся автоматически.',
    snapshot_changed:'Расписания изменились во время восстановления. Следующая попытка возьмёт свежий список.',
    hold_active:'Действует другая пауза или блокировка. Снимите её, чтобы возобновить расписания.',
    recovery_incomplete:'Возобновлены ещё не все расписания. Следующая попытка начнётся автоматически.',
    identity_unconfirmed:'Контроллер не подтвердил, что управляет этим сервером BB. Проверьте его подключение.',
    busy:'Контроллер занят другой командой. Следующая попытка начнётся автоматически.',
    preflight_blocked:'Проверка сети на машине контроллера не пройдена. Проверьте там VPN.',
    journal_invalid:'Журнал пауз на машине контроллера повреждён. Нужна ручная проверка.',
    other:'Контроллер отказался выполнить действие. Проверьте его состояние на его машине.',
  },
  en:{
    timeout:'The controller did not finish in time. The next attempt starts automatically.',
    unavailable:'The controller gave no usable answer. The next attempt starts automatically.',
    snapshot_changed:'Schedules changed during recovery. The next attempt uses a fresh list.',
    hold_active:'Another pause or lock is active. Release it to resume the schedules.',
    recovery_incomplete:'Some schedules are not resumed yet. The next attempt starts automatically.',
    identity_unconfirmed:'The controller could not confirm that it manages this BB server. Check its connection.',
    busy:'The controller is busy with another command. The next attempt starts automatically.',
    preflight_blocked:'The network check on the controller machine failed. Check the VPN there.',
    journal_invalid:'The pause journal on the controller machine is damaged and needs a manual review.',
    other:'The controller refused the action. Check its state on its machine.',
  },
};
function controllerProblem(message:string,language:Language):string|undefined {
  const problems:Partial<Record<string,string>>=controllerProblems[language];
  if(message.includes('Automation controller timed out'))return problems.timeout;
  if(message.includes('Automation controller unavailable'))return problems.unavailable;
  const refusal=/Automation controller refused .*\bcode=([a-z_]+)/.exec(message);
  return refusal?problems[refusal[1]!]:undefined;
}
export function readableError(message:string,language:Language):string {
  const problem=controllerProblem(message,language);
  if(problem)return problem;
  const fallback=language==='ru'?'Не удалось выполнить действие. Проверьте подробности ошибки.':'Action failed. Check the error details.';
  if(language==='en') return fallback;
  const translations:[string,string][]=[
    ['Select the BB server host before connecting automation protection','Выберите машину сервера BB перед подключением автоматизаций.'],
    ['An absolute automation controller path is required','Укажите абсолютный путь к контроллеру автоматизаций.'],
    ['Automation recovery snapshot unavailable; retry required','Список расписаний пока недоступен. Восстановление будет повторено.'],
    ['Automation controller is not configured','Контроллер автоматизаций не подключён.'],
    ['Release protection blocks and verify VPN before resuming','Снимите защитные блоки и проверьте VPN перед возобновлением.'],
    ['Automation action incomplete; inspect controller status','Действие выполнено не полностью. Проверьте состояние контроллера.'],
    ['Select at least one machine before enforcement.','Сначала выберите хотя бы одну машину.'],
    ['A newly selected machine is not enrolled.','Выбранная машина не подключена к BB.'],
    ['Release the manual block before restoring native plugins.','Сначала снимите ручной блок, затем восстанавливайте плагины.'],
    ['Selected machines must be connected before restoring native plugins.','Для восстановления плагинов VPN должен быть подключён на всех выбранных машинах.'],
    ['Global native plugin suspension needs explicit acknowledgment.','Подтвердите глобальное отключение встроенных плагинов.'],
  ];
  return translations.find(([source])=>message.includes(source))?.[1]??fallback;
}
