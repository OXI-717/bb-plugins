import type {UiLanguage} from './ui-language.js';

const ru = {
    language: 'Язык',
    save: 'Сохранить', savePassword: 'Сохранить пароль', allowSecret: 'Разрешить использование секрета',
    sessionProject: 'Проект сессии', session: 'Сессия', access: 'Доступ', purpose: 'Цель',
    item: 'Запись', field: 'Поле', machine: 'Машина', vault: 'Сейф',
    details: 'Технические сведения', projectId: 'Проект ID', sessionId: 'Сессия ID', profile: 'Профиль', machineId: 'Машина ID', vaultId: 'Сейф ID',
    valuesHelp: 'Значения передаются через сервер BB на выбранную машину. В истории разговора они не сохраняются.',
    username: 'Учётная запись', noUsername: 'не указана', password: 'Пароль',
    passwordHelp: 'Пароль передаётся через сервер BB на выбранную машину и не включается в историю разговора.',
    scopeHelp: 'Разрешение действует на эту операцию плагина. Окно 1Password отдельно разрешает доступ CLI к аккаунту.',
    failed: 'Не удалось отправить. Повторите попытку.',
    sending: 'Отправка…', saveAndCheck: 'Сохранить и проверить', allowOperation: 'Разрешить эту операцию', cancel: 'Отмена',
};
// The compiler refuses a language with a missing or an extra text.
const en: Record<keyof typeof ru, string> = {
    language: 'Language',
    save: 'Save', savePassword: 'Save password', allowSecret: 'Allow use of a secret',
    sessionProject: 'Session project', session: 'Session', access: 'Access', purpose: 'Purpose',
    item: 'Item', field: 'Field', machine: 'Machine', vault: 'Vault',
    details: 'Technical details', projectId: 'Project ID', sessionId: 'Session ID', profile: 'Profile', machineId: 'Machine ID', vaultId: 'Vault ID',
    valuesHelp: 'Values are sent through the BB server to the selected machine. They are not kept in the conversation history.',
    username: 'Username', noUsername: 'not specified', password: 'Password',
    passwordHelp: 'The password is sent through the BB server to the selected machine and is not included in the conversation history.',
    scopeHelp: 'This approval covers this plugin operation only. The 1Password window separately approves CLI access to the account.',
    failed: 'Could not send. Try again.',
    sending: 'Sending…', saveAndCheck: 'Save and verify', allowOperation: 'Allow this operation', cancel: 'Cancel',
};
export const copy: Record<UiLanguage, typeof en> = {ru, en};
