import type {QuotaFailure} from './src/contracts.js';

const httpStatus = (error: string) => /\bHTTP (\d{3})\b/.exec(error)?.[1];
const withStatus = (error: string) => { const status = httpStatus(error); return status ? ` (HTTP ${status})` : ''; };

/** The Russian text for an error that the pool itself wrote, or null for any other text. */
export function knownAccountError(error: string): string | null {
  if (error.startsWith('Assigned account egress unavailable'))
    return 'Назначенный выход аккаунта недоступен. Запрос не отправлен другим маршрутом и не повторён. Проверьте выходной профиль в разделе «Доступ и маршрут».';
  if (error.startsWith('[OAUTH_REAUTH_REQUIRED]')) return `Нужен повторный вход в аккаунт${withStatus(error)}.`;
  if (error === 'OpenAI returned HTTP 401 after OAuth refresh.') return 'OpenAI не принял аккаунт и после обновления входа (HTTP 401). Войдите в него заново.';
  if (error.startsWith('[API_KEY_EXPIRED]')) return 'Срок ключа истёк. Создайте новый ключ в кабинете провайдера и замените его в пуле.';
  if (error.startsWith('[API_KEY_REJECTED]')) return 'Провайдер отклонил ключ. Проверьте или замените его в пуле.';
  return null;
}

/** Other stored texts come from providers and the system. They can name accounts and files, so the page does not repeat them. */
export function accountErrorText(error: string): string {
  return knownAccountError(error) ??
    `Последний запрос аккаунта завершился ошибкой${withStatus(error)}. Технический текст показывает оператору команда «bb pool account list --json».`;
}

const QUOTA_FAILURES: Record<QuotaFailure['reason'], string> = {
  'guard-unanswered': 'VPN Guard не ответил',
  'guard-refused': 'VPN Guard не разрешил соединение',
  'vpn-required': 'нет подтверждённого VPN',
  'egress-unavailable': 'назначенный выход недоступен',
  credential: 'не удалось прочитать ключ аккаунта',
  timeout: 'провайдер не ответил вовремя',
  network: 'соединение с провайдером не удалось',
  http: 'провайдер отказал',
  'invalid-response': 'ответ провайдера не удалось разобрать',
};
/** Why the quota of an account is not known, as the end of «Ошибка сбора квот: …». */
export const quotaFailureText = ({reason, httpStatus}: QuotaFailure) =>
  QUOTA_FAILURES[reason] + (httpStatus === undefined ? '' : ` (HTTP ${httpStatus})`);

type Profile = {id: string; version: number; label: string};
/** Provisioning scripts name an exit with this English phrase and the name of its node. */
const PREPARED = /^managed exit\b[\s:·–—-]*/iu;
/** A hexadecimal or BB identifier instead of a name. */
const IDENTIFIER = /^(?:(?=[a-f-]*\d)[\da-f]{8,}(?:-[\da-f]+)*|(?:host|env|proj|thr)_[\da-z]+)$/iu;

/** What to call each profile version. The operator's name wins, equal generated names are numbered in the order of the profiles. */
export function exitNames(profiles: readonly Profile[], given: Readonly<Record<string, string>> = {}): Map<string, string> {
  const names = new Map<string, string>(), ids = new Map<string, Set<string>>();
  for (const {id, version, label} of profiles) {
    const key = `${id}:${version}`, node = label.replace(PREPARED, '').trim();
    if (given[key] || node === label.trim()) { names.set(key, given[key] ?? label); continue; }
    const name = !node || node === id || IDENTIFIER.test(node) ? 'Управляемый выход' : `Управляемый выход ${node}`;
    const same = ids.get(name) ?? new Set<string>();
    ids.set(name, same.add(id));
    const place = [...same].indexOf(id) + 1;
    names.set(key, place > 1 ? `${name} · ${place}` : name);
  }
  return names;
}

/** Machines by name. A machine without one is counted: its identifier would tell the owner nothing. */
export function machineNames(hostIds: readonly string[], hosts: ReadonlyArray<{hostId: string; hostName: string | null}>): string {
  const names = hostIds.flatMap(id => hosts.find(host => host.hostId === id)?.hostName ?? []);
  const unnamed = hostIds.length - names.length;
  return [...names, ...(unnamed ? [`${unnamed} без известного имени`] : [])].join(', ');
}
