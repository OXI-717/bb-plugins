import {expect, it} from 'vitest';
import {copy} from './copy';
import {accountErrorText, exitNames, knownAccountError, machineNames} from './account-labels';
import {EgressUnavailable} from './src/account-egress.js';
import {ApiKeyRejectedError} from './src/api-key-errors.js';
import {OAuthRefreshRejectedError} from './src/provider-adapter.js';

// The texts come from the classes that write them, so a changed wording fails here.
it.each<[string, string, RegExp]>([
  ['an unavailable exit', new EgressUnavailable().message, /^Назначенный выход аккаунта недоступен\. Запрос не отправлен другим маршрутом и не повторён\./],
  ['a rejected sign-in', new OAuthRefreshRejectedError(400, 'invalid_grant').accountMessage, /^Нужен повторный вход в аккаунт \(HTTP 400\)\.$/],
  ['a rejection after a refresh', 'OpenAI returned HTTP 401 after OAuth refresh.', /^OpenAI не принял аккаунт и после обновления входа \(HTTP 401\)/],
  ['an expired key', new ApiKeyRejectedError(true).accountMessage, /^Срок ключа истёк\./],
  ['a rejected key', new ApiKeyRejectedError(false).accountMessage, /^Провайдер отклонил ключ\./],
])('explains %s in Russian', (_case, stored, shown) => {
  expect(knownAccountError(stored)).toMatch(shown);
  expect(accountErrorText(stored)).toBe(knownAccountError(stored));
});

it('does not repeat an unknown text, which may name an account or a file', () => {
  const stored = 'Example returned HTTP 403. Organization org-fixture-1 is disabled, see /srv/fixture/accounts/one.json';
  expect(knownAccountError(stored)).toBeNull();
  expect(accountErrorText(stored)).toBe('Последний запрос аккаунта завершился ошибкой (HTTP 403). Технический текст показывает оператору команда «bb pool account list --json».');
  expect(accountErrorText('getaddrinfo ENOTFOUND fixture.example')).toMatch(/^Последний запрос аккаунта завершился ошибкой\. /);
});

it('names exits in Russian, keeps the operator\'s names and tells equal ones apart', () => {
  const profile = (id: string, label: string, version = 1) => ({id, version, label});
  const names = exitNames([
    profile('one', 'Managed exit north-1'), profile('one', 'Managed exit north-1', 2), profile('two', 'managed exit: north-1'),
    profile('three', 'Managed exit 3f0a91bc-0001'), profile('four', 'Managed exit'), profile('five', 'Managed exit five'),
    profile('six', 'Managed exit host_ab12cd34'), profile('seven', 'Managed exit south'), profile('eight', 'Team exit'),
    profile('nine', 'Прокси proxy.example'), profile('ten', 'Managed exits of the team'),
  ], {'seven:1': 'Южный выход', 'eight:2': 'Another version'});
  expect(Object.fromEntries(names)).toEqual({
    'one:1': 'Управляемый выход north-1', 'one:2': 'Управляемый выход north-1', 'two:1': 'Управляемый выход north-1 · 2',
    // An identifier says nothing to the owner, a number at least separates the rows.
    'three:1': 'Управляемый выход', 'four:1': 'Управляемый выход · 2', 'five:1': 'Управляемый выход · 3', 'six:1': 'Управляемый выход · 4',
    'seven:1': 'Южный выход', 'eight:1': 'Team exit', 'nine:1': 'Прокси proxy.example', 'ten:1': 'Managed exits of the team',
  });
});

it('names the proxy of one account in the language of the page, but keeps a name given by hand', () => {
  const profiles = [{id: 'proxy-1', version: 1, label: 'Прокси proxy.example'}, {id: 'proxy-2', version: 1, label: 'Прокси proxy.example'}, {id: 'office', version: 1, label: 'Прокси офис'}];
  expect([...exitNames(profiles, {'proxy-2:1': 'Прокси дома'}, copy.en).values()]).toEqual(['Proxy proxy.example', 'Прокси дома', 'Прокси офис']);
  expect([...exitNames(profiles, {}, copy.ru).values()]).toEqual(['Прокси proxy.example', 'Прокси proxy.example', 'Прокси офис']);
});

it('names machines and counts those without a known name', () => {
  const hosts = [{hostId: 'host-one', hostName: 'One'}, {hostId: 'host-two', hostName: null}];
  expect(machineNames(['host-one'], hosts)).toBe('One');
  expect(machineNames(['host-one', 'host-two', 'host-gone'], hosts)).toBe('One, 2 без известного имени');
  expect(machineNames(['host-gone'], [])).toBe('1 без известного имени');
});
