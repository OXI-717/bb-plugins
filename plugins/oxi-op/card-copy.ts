// Texts of the approval cards. A person allows access by reading them, so both languages are built
// by one call from the same data, and names, commands and paths go through unchanged.
import type {UiLanguage} from './ui-language.js';

type Step = {
    same: {vault: string; item: string; otherVault: string; otherItem: string};
    move: {item: string; vault: string; toVault: string};
};
const ru = {
    noProjectName: 'Название проекта недоступно', noThreadTitle: 'Сессия без названия', noThreadName: 'Название сессии недоступно', noHostName: 'Название машины недоступно',
    noVaultName: 'Название сейфа не настроено', noItemName: 'Название записи не настроено', noFieldName: 'Поле не указано',
    projectAccess: 'Доступ проекта', agentKeys: ' — ключи агентов', keyIntake: ' — приём ключей', serviceVault: 'Служебный сейф', serviceNote: 'Служебная заметка', notUsed: 'Не используется',
    fullCommand: (command: string) => 'Команда целиком: ' + command,
    runsOn: (machine: string) => 'Выполнится на: ' + machine,
    authorizedOn: (machine: string) => 'Авторизация 1Password: ' + machine,

    storeRecordHeading: 'Сохранить запись', storePasswordHeading: 'Сохранить пароль',
    storeRecord: 'Создать запись и проверить все поля', storePassword: 'Создать запись и проверить сохранённый пароль',

    runHeading: 'Использовать секрет',
    runValueGoes: 'Значение передаётся только настроенной команде на указанной машине.',

    connectHeading: 'Подключить хранилище', connect: (project: string) => 'Подключить проект ' + project, connectLabel: (project: string) => project + ' — защищённое хранилище',
    connectPurpose: (project: string) => 'Создать отдельный сейф «' + project + '» и сохранить привязку проекта в Oxi Op. Существующий одноимённый сейф используется только при точном совпадении метки этого BB-проекта. Пароли не читаются, автоматический доступ не выдаётся.',
    connectManyHeading: 'Подключить хранилища проектов', connectMany: (count: number) => 'Подключить ' + count + ' проектов', connectManyVault: 'Отдельный сейф каждого проекта',
    connectExisting: (project: string) => project + ': подключить существующий сейф по точному ID',
    connectOwn: (project: string, vault: string, shared: boolean) => project + ': сейф «' + vault + '»' + (shared ? ' (общий)' : '') + ', создать или восстановить с меткой проекта',
    connectManyRules: 'Сохранить привязки по умолчанию. Пароли не читаются; автоматический доступ не выдаётся. Уже настроенные проекты пропускаются.',

    projects: (count: number) => count + ' проектов',
    automateHeading: 'Автоматический доступ агентов', reissueHeading: 'Перевыпуск доступа агентов',
    automate: 'Выпустить автоматический доступ агентов: ', reissue: 'Перевыпустить доступ агентов: ',
    automateVault: 'Отдельный сейф «<Проект> — Automation» у каждого проекта',
    automatePurpose: ({reissue, term, machines, checkedFrom}: {reissue: boolean; term?: string; machines: string; checkedFrom: string}) => [
        (reissue ? 'Перевыпустить для каждого проекта два доступа к сейфу ключей агентов, ' : 'Для каждого проекта: сейф только для ключей агентов и два доступа к нему, ') + (term ? 'срок ' + term + '.' : 'без срока действия.'),
        'Чтение (read_items) — агенты используют ключи без подтверждений на машинах: ' + machines + '.',
        'Чтение и запись (read_items, write_items) — приём новых ключей через закрытую форму.',
        'Без других сейфов, share_items и создания сейфов. Критические пароли в основном сейфе проекта по-прежнему требуют вашего подтверждения.',
        'Токены — только в зашифрованных настройках Oxi Op и резервной записи в основном сейфе проекта.',
        'Права проверяются с ' + checkedFrom + ' до включения.',
        ...(reissue ? ['Прежние доступы работают до замены и после неё остаются в 1Password: удалите их там вручную.'] : []),
    ].join('\n'),

    overviewHeading: 'Обзор сейфов 1Password', overview: 'Обзор служебных сейфов', overviewLabel: 'Обзор сейфов',
    overviewPurpose: 'Составить карту сейфов: какие маршруты их используют, названия и даты записей, пустые сейфы и повторы. Значения не читаются. Записи читаются только в служебных сейфах (из маршрутов, служебного реестра и с меткой Oxi Op); остальные сейфы — только название.',

    tidyHeading: (count: number) => 'Порядок в сейфах: ' + count + ' шагов', tidy: 'Навести порядок в сейфах', tidyLabel: 'Порядок в сейфах',
    quoted: (name: string) => '«' + name + '»',
    stepSame: (x: Step['same']) => 'Сравнить ' + x.vault + ' / ' + x.item + ' и ' + x.otherVault + ' / ' + x.otherItem + ' по значению (без показа); при различии — остановиться',
    stepMove: (x: Step['move']) => 'Перенести ' + x.item + ' из ' + x.vault + ' в ' + x.toVault,
    stepArchive: (item: string, vault: string) => 'Убрать в архив ' + item + ' в ' + vault + ' (можно восстановить)',
    stepNote: (item: string, vault: string, text: string) => 'Записать служебную заметку «' + item + '» в ' + vault + ' (прежняя уходит в архив):\n' + text,
    stepDeleteVault: (vault: string) => 'Удалить пустой сейф ' + vault + ' (только если пуст, включая архив)',
    tidyRules: 'Шаги идут по порядку и останавливаются на первой ошибке.',

    importHeading: (count: number) => 'Перенос в 1Password: ' + count + ' файлов', referenceHeading: (count: number) => 'Очистка после переноса: ' + count + ' файлов',
    importKeys: 'Перенести ключи в 1Password', referenceKeys: 'Заменить ключи ссылками', migrateLabel: 'Перенос ключей',
    filesOn: (machine: string) => 'Файлы на машине: ' + machine,
    vaultFiles: (vault: string) => 'Сейф «' + vault + '»:',
    wholeFile: ' (файл целиком)',
    importRules: (count: number) => 'Перенести ' + count + ' файлов в 1Password. Каждое значение после записи сверяется; файлы на диске не меняются.',
    referenceRules: (folder?: string) => 'Только для уже перенесённых и совпадающих значений: заменить их в файлах ссылками op:// и ' + (folder ? 'переместить файлы-ключи в папку ' + folder + ' (с прежними путями, доступ только владельцу). ' : 'не трогать файлы-ключи: папка для них не указана. ') + 'Ничего не удаляется; файл не трогается, если что-то не совпало.',

    commandHeading: 'Использовать пароль', command: 'Разовая команда с паролем', commandValue: 'Пароль получит только эта команда; в ответ агенту он не вернётся.',
    emergencyHeading: 'Аварийный доступ', emergency: 'Аварийный ручной доступ к ключам автоматизации', emergencyValue: 'Ключи получит только эта команда; в ответ агенту они не вернутся.',
    emergencySource: (vault: string, profile: string) => 'Аварийный ручной доступ через 1Password Desktop / Touch ID к сейфу автоматизации «' + vault + '» (профиль ' + profile + ').',
    reserveHeading: 'Аварийный резерв 1Password', reserve: 'Расход аварийного резерва обращений к 1Password',
    reserveNeed: (calls: number, left: number | null) => 'Обычные суточные обращения всех проектов к 1Password исчерпаны. Команде нужно обращений из аварийного резерва: до ' + calls + (left === null ? '' : ', осталось ' + left) + '.',
    reserveOnce: 'Разрешение действует на один запуск.',

    setupHeading: 'Настройка 1Password: ',
    inventory: 'Сверка служебных сейфов', inventoryPurpose: 'Прочитать только служебный реестр и сопоставить названия и ID указанных в нём сейфов. Содержимое проектных и личных записей не читается; права не меняются.',
    verify: 'Проверка записи и чтения в сейфе', verifyPurpose: 'Создать одну случайную тестовую запись, независимо сравнить её поля и удалить только эту запись.',
    check: 'Проверка доступа к сейфу', checkPurpose: 'Проверить доступ к настроенному сейфу без чтения его записей.',

    approvalTestHeading: (index: number) => 'Проверка подтверждения ' + index + ' из 2 — без секретов', approvalTest: (index: number) => 'Проверка подтверждения ' + index + ' из 2', approvalTestLabel: 'Диагностика подтверждения',
    approvalTestPurpose: 'Только проверка доставки и отправки карточки. 1Password не вызывается, команды не выполняются, секреты не читаются. После первого подтверждения появится вторая карточка.',
    healthHeading: 'Проверить служебный аккаунт', health: 'Проверка доступа', healthOnce: 'Проверить доступ к сейфу одним вызовом CLI', healthTwice: 'Проверить доступ и лимиты двумя вызовами CLI',
    displayTestHeading: 'Проверка отображения формы — без доступа к секретам', displayTest: 'Проверка отображения формы', displayTestLabel: 'Диагностика интерфейса',
    displayTestPurpose: 'Только проверка интерфейса BB. 1Password не вызывается, пароли не читаются. Нажимать разрешение не требуется.',
};
export type CardCopy = typeof ru;
const many = (count: number, one: string) => count + ' ' + one + (count === 1 ? '' : 's');
const en: CardCopy = {
    noProjectName: 'Project name unavailable', noThreadTitle: 'Untitled session', noThreadName: 'Session name unavailable', noHostName: 'Machine name unavailable',
    noVaultName: 'Vault name is not configured', noItemName: 'Item name is not configured', noFieldName: 'Field is not specified',
    projectAccess: 'Project access', agentKeys: ' — agent keys', keyIntake: ' — key intake', serviceVault: 'Service vault', serviceNote: 'Service note', notUsed: 'Not used',
    fullCommand: command => 'Full command: ' + command,
    runsOn: machine => 'Runs on: ' + machine,
    authorizedOn: machine => '1Password authorization: ' + machine,

    storeRecordHeading: 'Save item', storePasswordHeading: 'Save password',
    storeRecord: 'Create an item and verify all its fields', storePassword: 'Create an item and verify the saved password',

    runHeading: 'Use a secret',
    runValueGoes: 'The value is passed only to the configured command on the specified machine.',

    connectHeading: 'Connect a vault', connect: project => 'Connect project ' + project, connectLabel: project => project + ' — protected vault',
    connectPurpose: project => 'Create a separate vault “' + project + '” and save the project link in Oxi Op. An existing vault with the same name is used only if its tag matches this BB project exactly. No passwords are read and no automatic access is granted.',
    connectManyHeading: 'Connect project vaults', connectMany: count => 'Connect ' + many(count, 'project'), connectManyVault: 'A separate vault for each project',
    connectExisting: project => project + ': connect the existing vault by its exact ID',
    connectOwn: (project, vault, shared) => project + ': vault “' + vault + '”' + (shared ? ' (shared)' : '') + ', create or recover with the project tag',
    connectManyRules: 'Save the default links. No passwords are read; no automatic access is granted. Projects that are already set up are skipped.',

    projects: count => many(count, 'project'),
    automateHeading: 'Automatic agent access', reissueHeading: 'Reissue agent access',
    automate: 'Issue automatic agent access: ', reissue: 'Reissue agent access: ',
    automateVault: 'A separate “<Project> — Automation” vault for each project',
    automatePurpose: ({reissue, term, machines, checkedFrom}) => [
        (reissue ? 'Reissue two access accounts to the agent key vault for each project, ' : 'For each project: a vault for agent keys only and two access accounts to it, ') + (term ? 'valid for ' + term + '.' : 'with no expiry.'),
        'Read (read_items): agents use the keys without approval on these machines: ' + machines + '.',
        'Read and write (read_items, write_items): new keys are accepted through a private form.',
        'No other vaults, no share_items and no vault creation. Critical passwords in the main vault of the project still need your approval.',
        'Tokens are kept only in the encrypted Oxi Op settings and in a backup item in the main vault of the project.',
        'Permissions are checked from ' + checkedFrom + ' before access is turned on.',
        ...(reissue ? ['The previous access works until it is replaced and stays in 1Password afterwards: delete it there yourself.'] : []),
    ].join('\n'),

    overviewHeading: '1Password vault overview', overview: 'Service vault overview', overviewLabel: 'Vault overview',
    overviewPurpose: 'Build a map of the vaults: which routes use them, item titles and dates, empty vaults and repeated titles. Values are not read. Items are read only in service vaults (from routes, from the service registry and with the Oxi Op tag); for other vaults, only the name.',

    tidyHeading: count => 'Vault clean-up: ' + many(count, 'step'), tidy: 'Clean up the vaults', tidyLabel: 'Vault clean-up',
    quoted: name => '“' + name + '”',
    stepSame: x => 'Compare ' + x.vault + ' / ' + x.item + ' and ' + x.otherVault + ' / ' + x.otherItem + ' by value (not shown); stop if they differ',
    stepMove: x => 'Move ' + x.item + ' from ' + x.vault + ' to ' + x.toVault,
    stepArchive: (item, vault) => 'Archive ' + item + ' in ' + vault + ' (can be restored)',
    stepNote: (item, vault, text) => 'Write the service note “' + item + '” to ' + vault + ' (the previous one goes to the archive):\n' + text,
    stepDeleteVault: vault => 'Delete the empty vault ' + vault + ' (only if it is empty, including its archive)',
    tidyRules: 'The steps run in order and stop at the first error.',

    importHeading: count => 'Move to 1Password: ' + many(count, 'file'), referenceHeading: count => 'Clean-up after the move: ' + many(count, 'file'),
    importKeys: 'Move keys to 1Password', referenceKeys: 'Replace keys with references', migrateLabel: 'Key migration',
    filesOn: machine => 'Files on machine: ' + machine,
    vaultFiles: vault => 'Vault “' + vault + '”:',
    wholeFile: ' (whole file)',
    importRules: count => 'Move ' + many(count, 'file') + ' to 1Password. Every value is verified after it is written; files on disk are not changed.',
    referenceRules: folder => 'Only for values that are already moved and match: replace them in the files with op:// references and ' + (folder ? 'move the key files to the folder ' + folder + ' (keeping their paths, owner access only). ' : 'leave the key files alone: no folder is given for them. ') + 'Nothing is deleted; a file is left alone if anything does not match.',

    commandHeading: 'Use a password', command: 'One-time command with a password', commandValue: 'Only this command receives the password; it is not returned to the agent.',
    emergencyHeading: 'Emergency access', emergency: 'Emergency manual access to automation keys', emergencyValue: 'Only this command receives the keys; they are not returned to the agent.',
    emergencySource: (vault, profile) => 'Emergency manual access through 1Password Desktop / Touch ID to the automation vault “' + vault + '” (profile ' + profile + ').',
    reserveHeading: '1Password emergency reserve', reserve: 'Use of the emergency reserve of 1Password calls',
    reserveNeed: (calls, left) => 'All projects together have used up the ordinary daily 1Password calls. Calls this command needs from the emergency reserve: up to ' + calls + (left === null ? '' : ', ' + left + ' left') + '.',
    reserveOnce: 'The approval covers one run.',

    setupHeading: '1Password setup: ',
    inventory: 'Service vault reconciliation', inventoryPurpose: 'Read only the service registry and compare the names and IDs of the vaults listed in it. The contents of project and personal items are not read; permissions are not changed.',
    verify: 'Vault write and read check', verifyPurpose: 'Create one random test item, compare its fields independently and delete only that item.',
    check: 'Vault access check', checkPurpose: 'Check access to the configured vault without reading its items.',

    approvalTestHeading: index => 'Approval check ' + index + ' of 2 — no secrets', approvalTest: index => 'Approval check ' + index + ' of 2', approvalTestLabel: 'Approval diagnostics',
    approvalTestPurpose: 'Only checks that the card is delivered and sent. 1Password is not called, no commands run and no secrets are read. A second card appears after the first approval.',
    healthHeading: 'Check a service account', health: 'Access check', healthOnce: 'Check access to the vault with one CLI call', healthTwice: 'Check access and limits with two CLI calls',
    displayTestHeading: 'Form display check — no access to secrets', displayTest: 'Form display check', displayTestLabel: 'Interface diagnostics',
    displayTestPurpose: 'Only checks the BB interface. 1Password is not called and no passwords are read. You do not need to press the approval button.',
};
export const cardCopy: Record<UiLanguage, CardCopy> = {ru, en};

/** Label of a route. Setup writes a Russian ending into the saved label; everything else is a person's own. */
export function accessLabel(copy: CardCopy, label: string) {
    for (const ending of ['agentKeys', 'keyIntake'] as const)
        if (label.endsWith(ru[ending])) return label.slice(0, -ru[ending].length) + copy[ending];
    return label;
}

/** Everything on a card that depends on the language. Nothing here takes part in the access check. */
export type CardTexts = {
    title: string; purpose: string; label: string; vaultLabel: string;
    projectName: string; threadName: string; hostLabel: string;
    secrets: {variable?: string; reference?: string; item: string; field: string}[];
};
// BB refuses a card above 64 KiB. The margin is for the request ID, which is added later.
const maxCardBytes = 64 * 1024 - 256;
/** The Russian texts stay where they were, so a window opened before an update still shows them. */
export function cardPayload<T extends object>(data: T, build: (copy: CardCopy) => CardTexts) {
    const payload = {...data, ...build(ru)};
    const bilingual = {...payload, en: build(en)};
    // A long note or file list may fit only once. The card must open anyway, in Russian as before.
    return Buffer.byteLength(JSON.stringify(bilingual)) > maxCardBytes ? payload : bilingual;
}

const maxHeading = 160;
/**
 * BB draws this line above the window and has one text for everybody. The action is always whole;
 * a long name is shortened here and shown in full inside the window.
 */
export function cardHeading(action: (copy: CardCopy) => string, name?: string) {
    const actions = action(ru) + ' / ' + action(en);
    if (name === undefined) return actions;
    const full = actions + ': ' + name;
    if (full.length <= maxHeading) return full;
    let short = '';
    for (const char of name) {
        if (actions.length + 2 + short.length + char.length + 1 > maxHeading) break;
        short += char;
    }
    return actions + ': ' + short.trimEnd() + '…';
}
