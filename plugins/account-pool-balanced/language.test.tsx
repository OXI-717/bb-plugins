// @vitest-environment jsdom
import {readdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import React from 'react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react';

const rpcMock = vi.hoisted(() => ({
  call: vi.fn(async (method: string): Promise<unknown> => {
    if (method === 'codexResets.status') {
      return {
        state: 'fresh',
        data: {
          latestReset: {resetType: 'regular', announcedAt: '2026-12-24T10:00:00Z'},
          scheduledReset: {resetType: 'banked', scheduledFor: '2026-12-26T14:00:00Z'},
        },
      };
    }
    if (method === 'egress.status') {
      return {
        bindings: {'acc-1': {id: 'exit-1', version: 1}},
        displayNames: {},
        retired: [],
        profiles: [
          {id: 'exit-1', version: 1, label: 'Managed exit node-a', transport: 'http-connect', endpoint: 'http://proxy.example:8080', hostIds: ['host_a']},
          {id: 'exit-1', version: 2, label: 'Managed exit node-a', transport: 'http-connect', endpoint: 'http://proxy.example:8080', hostIds: ['host_a']},
        ],
      };
    }
    return null;
  }),
}));

vi.mock('@get-bb/plugin-sdk/app', () => ({
  useRpc: () => rpcMock,
}));

import {copy} from './copy';
import {LanguageSwitch} from './language-switch';
import {serverText} from './server-text';
import {UI_LANGUAGE_KEY, saveUiLanguage} from './ui-language';
import {AccountDraftForm} from './account-draft-form';
import {AccountSpecifics} from './account-specifics';
import {AccountEmailForm} from './account-email-form';
import {accountErrorText, exitNames, knownAccountError, machineNames, quotaFailureText} from './account-labels';
import {AccountListRow, QuotaEmpty, ResetCreditBadge} from './account-list-row';
import {CodexResetMonitorStatus} from './codex-reset-monitor-status';
import {PoolSelectedAccounts, PoolTechnicalDetails, PoolUpdatePanel} from './pool-update-panel';
import {TeamKeysNotice} from './team-keys-notice';
import {resetCreditStatus, resetCreditSummary} from './reset-credit-status';
import {PoolOverviewStrip, type PoolOverviewKpis} from './pool-overview-strip';
import {AccountEgressForm, EgressControl} from './account-egress-form';
import {AccountPolicyForm} from './account-policy-form';
import {AccountModelRulesForm} from './account-model-rules-form';
import {AccountProjectsForm} from './account-projects-form';
import {ProviderWeeklyForm, WeeklyBudgetForm, weeklyModeLabel} from './weekly-budget-form';
import {RemoteCodexForm} from './remote-codex-form';
import {RemoteSubscriptionPanel, RemoteSubscriptionSummary} from './remote-subscription-form';
import {admissionText, closedChatsText, knownUpdateError, nativeSummary, nativeThreadView, type NativeAccount} from './native-account-view';
import {NativeLaunchAddress} from './native-launch-address';
import {NativeThreadMove} from './native-thread-move';
import {NativePriorityReserveForm} from './native-priority-reserve-form';
import {NativeCallersForm} from './native-callers-form';
import {accountMachines, nativeCardParts} from './native-account-settings';
import {NativeLeaseRelease, NativeStuckPlaces, leaseAge} from './native-lease-release';
import {EMPTY_FAMILY_WEEKLY, type AccountSummary} from './src/contracts.js';
import {NATIVE_UNAVAILABLE_TEXT} from './src/native-quota-wire.js';

const russian = /[А-Яа-яЁё]/;
const NOW = Date.parse('2026-12-25T12:00:00Z');
const browser = (language: string) => Object.defineProperty(navigator, 'language', {configurable: true, value: language});
const settle = async () => {
  for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); });
};

/** All visible or accessible strings in a rendered subtree, minus explicitly allowed user data. */
const words = (root: Element, allowed: readonly string[] = []) => [...root.querySelectorAll('*')]
  .filter(element => element.tagName !== 'STYLE' && element.tagName !== 'SCRIPT')
  .flatMap(element => [
    element.getAttribute('aria-label'),
    element.getAttribute('title'),
    element.getAttribute('placeholder'),
    ...[...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent),
  ]).filter((text): text is string => !!text).map(text => allowed.reduce((rest, item) => rest.replaceAll(item, ''), text));

const sampleAccount: AccountSummary = {
  id: 'acc-1',
  provider: 'claude',
  kind: 'oauth',
  label: 'Primary One',
  email: 'account@example.com',
  accountUuid: null,
  subscriptionType: null,
  rateLimitTier: null,
  createdAt: NOW - 86_400_000,
  lastUsedAt: NOW - 3_600_000,
  lastUsedHostId: 'host_a',
  lastUsedHostName: 'Example host',
  enabled: true,
  autopilotAllowed: true,
  priority: 1,
  role: 'reserve',
  projects: {onlySelected: true, rules: [{projectId: 'proj_a', role: 'primary'}, {projectId: 'proj_missing', role: 'reserve'}]},
  policy: {enabled: true, fiveHourKeep: 15, weeklyKeep: 20, reserveDrainHours: 6, schedule: {timeZone: 'UTC', intervals: [{days: [1, 3], start: '09:00', end: '18:00'}]}},
  modelRules: [{pattern: 'claude-sonnet-4*', mode: 'pin', fallback: true}, {pattern: 'openai/gpt-5*', mode: 'deny'}],
  weeklyBudget: {
    rule: {mode: 'scheduled', ceiling: 50, steps: [{hoursBeforeReset: 48, ceiling: 65}, {hoursBeforeReset: 24, ceiling: 80}]},
    override: null,
  },
  weeklySpending: {
    mode: 'scheduled',
    ceiling: 0.65,
    utilization: 0.5,
    resetAt: NOW + 72 * 3_600_000,
    nextChangeAt: NOW + 24 * 3_600_000,
  },
  cap: null,
  capLimit: null,
  capReached: true,
  drainOnce: true,
  drainOpensAt: null,
  fiveHourUtilization: 0.4,
  fiveHourResetAt: NOW + 3_600_000,
  fiveHourStatus: 'ok',
  sevenDayUtilization: 0.5,
  sevenDayResetAt: NOW + 86_400_000,
  sevenDayStatus: 'ok',
  representativeClaim: null,
  familyWeekly: EMPTY_FAMILY_WEEKLY,
  limitWindows: [],
  observedAt: NOW,
  heldUntil: null,
  error: null,
  successfulRequests: 10,
  resetCredits: {availableCount: 2, observedAt: NOW, credits: [{title: null, remaining: 2, expiresAt: NOW + 3 * 86_400_000}]},
  teamKeys: {unaffected: 2, withReserve: 1, limited: 1},
  inFlight: 1,
  queuedRequests: 0,
  concurrencyLimit: 2,
  status: 'ready',
  eligible: true,
};

const sampleNative: NativeAccount = {
  accountId: 'nat-1',
  label: 'Native One',
  executors: [
    {id: 'exec-1', hostId: 'host_a', enabled: true, autopilotAllowed: true},
    {id: 'exec-2', hostId: 'host_b', enabled: false, autopilotAllowed: false},
  ],
  projects: {onlySelected: false, rules: []},
  projectsRevision: 'rev-1',
  mixedProjects: true,
  active: 0,
  queued: 0,
  uncertain: 1,
  maxConcurrentSessions: 3,
  reservedSlots: 1,
  quotaStatus: {observedAt: NOW, stale: false, error: 'collection-failed', reason: 'launcher-missing'},
  admission: {state: 'slots-full', opensAt: NOW + 3_600_000},
};

const sampleOverview: PoolOverviewKpis = {
  readyAccounts: 2,
  enabledAccounts: 3,
  totalAccounts: 4,
  readyProviders: 1,
  configuredProviders: 2,
  inFlight: 1,
  queued: 2,
  attentionProviders: ['Claude', 'Codex'],
};

const hosts = [{hostId: 'host_a', hostName: 'Example host'}, {hostId: 'host_b', hostName: null}];

beforeEach(() => {
  vi.useFakeTimers({toFake: ['Date'], now: NOW});
  rpcMock.call.mockClear();
  localStorage.clear();
  delete (globalThis as {oxiUnsavedUiLanguage?: string}).oxiUnsavedUiLanguage;
  browser('ru-RU');
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
  delete (globalThis as {oxiUnsavedUiLanguage?: string}).oxiUnsavedUiLanguage;
  browser('ru-RU');
  vi.restoreAllMocks();
});

describe('LanguageSwitch and shared language storage', () => {
  it('switches immediately, persists, syncs across plugins/tabs, and handles storage denial', () => {
    const {unmount} = render(<>
      <LanguageSwitch />
      <PoolUpdatePanel />
    </>);
    const ruBtn = () => screen.getByRole('button', {name: /^RU$/});
    const enBtn = () => screen.getByRole('button', {name: /^EN$/});
    expect(ruBtn().getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('Обновление Pooler')).toBeTruthy();

    fireEvent.click(enBtn());
    expect(enBtn().getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('Pooler update')).toBeTruthy();
    expect(localStorage.getItem(UI_LANGUAGE_KEY)).toBe('en');

    act(() => saveUiLanguage('ru'));
    expect(screen.getByText('Обновление Pooler')).toBeTruthy();

    localStorage.setItem(UI_LANGUAGE_KEY, 'en');
    act(() => { window.dispatchEvent(new StorageEvent('storage', {key: UI_LANGUAGE_KEY})); });
    expect(screen.getByText('Pooler update')).toBeTruthy();

    unmount();
    render(<PoolUpdatePanel />);
    expect(screen.getByText('Pooler update')).toBeTruthy();

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
    act(() => saveUiLanguage('ru'));
    expect(screen.getByText('Обновление Pooler')).toBeTruthy();
  });
});

describe('every migrated component in RU and EN', () => {
  const cases: Array<[string, () => React.ReactElement, string, string]> = [
    ['PoolOverviewStrip', () => <PoolOverviewStrip overview={sampleOverview} loading={false} offline onFocusAttention={() => {}} />, 'Обзор пула', 'Pool overview'],
    ['PoolOverviewStrip failure', () => <PoolOverviewStrip overview={sampleOverview} loading failed />, 'Статус пула недоступен', 'Pool status unavailable'],
    ['AccountDraftForm', () => <AccountDraftForm email="" label="" onEmail={() => {}} onLabel={() => {}} />, 'Имя нового аккаунта', 'New account name'],
    ['AccountSpecifics', () => <AccountSpecifics provider="Antigravity" open items={[{title: 'Access', content: <p>OK</p>}]} />, 'Особенности Antigravity', 'Antigravity specifics'],
    ['AccountEmailForm', () => <AccountEmailForm email="account@example.com" save={async () => {}} onUnsavedChange={() => {}} />, 'Сохранить email', 'Save email'],
    ['AccountListRow + QuotaEmpty', () => {
      const badge = resetCreditStatus(sampleAccount, NOW);
      return <AccountListRow name="Primary One" enabled badges={null} resetBadge={badge}
        status={<QuotaEmpty state="error" failure={{reason: 'timeout', httpStatus: 504}} />}
        metrics={badge ? <ResetCreditBadge badge={badge} /> : null}
        actions={null} onOpen={() => {}} expanded={false} />;
    }, 'Ошибка сбора квот', 'Quota check failed'],
    ['CodexResetMonitorStatus', () => <CodexResetMonitorStatus />, 'Публичные сбросы Codex', 'Public Codex resets'],
    ['PoolUpdatePanel + Selected + Technical', () => <>
      <PoolUpdatePanel />
      <PoolSelectedAccounts accounts={[{provider: 'Claude', account: 'Primary One'}]} />
      <PoolTechnicalDetails>https://pool.example</PoolTechnicalDetails>
    </>, 'Выбранные аккаунты', 'Selected accounts'],
    ['TeamKeysNotice', () => <TeamKeysNotice account={sampleAccount} threshold={{switchThreshold: 0.9, fiveHourSwitchThreshold: 0.9, weeklySwitchThreshold: 0.9}} />, 'Сработал внутренний порог Pooler', "Pooler's internal threshold is reached"],
    ['AccountEgressForm', () => <AccountEgressForm accountId="acc-1" provider="claude" hosts={hosts} />, 'Выходной профиль', 'Exit profile'],
    ['EgressControl unavailable', () => <EgressControl accountId="acc-1" provider="agy" unavailable={NATIVE_UNAVAILABLE_TEXT.proxy} state={null} pending={false} error="" save={() => {}} />, 'Прокси работает только для аккаунта', 'Proxy works only for an account'],
    ['AccountPolicyForm', () => <AccountPolicyForm account={sampleAccount} thresholds={{fiveHour: 0.9, weekly: 0.9}} drainHours={12} save={async () => {}} />, 'Индивидуальные настройки', 'Custom settings'],
    ['AccountModelRulesForm', () => <AccountModelRulesForm account={sampleAccount} save={async () => {}} />, 'Правила моделей', 'Model rules'],
    ['AccountProjectsForm', () => <AccountProjectsForm account={sampleAccount} loadProjects={async () => [{id: 'proj_a', name: 'Project Alpha'}]} save={async () => {}} />, 'Проекты', 'Projects'],
    ['WeeklyBudgetForm + ProviderWeeklyForm', () => <>
      <WeeklyBudgetForm account={sampleAccount} cap="50%" noQuota save={async () => {}} deadline={() => '12:00'} />
      <ProviderWeeklyForm title="Claude" rule={sampleAccount.weeklyBudget?.rule} save={async () => {}} />
    </>, 'Недельное правило', 'Weekly rule'],
    ['RemoteCodexForm', () => <RemoteCodexForm state={{configured: true, pin: {url: 'https://pool.example', projectId: 'proj_a', hostId: 'host_a'}}} save={async () => null} />, 'Внешний пул Codex', 'External Codex pool'],
    ['RemoteCodexForm blocked', () => <RemoteCodexForm state={{configured: false, pin: null}} save={async () => null} />, 'Внешний Codex заблокирован', 'External Codex is blocked'],
    ['RemoteSubscriptionPanel + Summary', () => {
      const status = {state: 'unavailable' as const, url: 'https://pool.example', checkedAt: NOW, providers: [{id: 'codex' as const, available: true, models: ['gpt-5']}]};
      return <>
        <RemoteSubscriptionPanel state={status} occupied={false} expanded={false} time={() => '12:00'} set={async () => status} refresh={async () => status} clear={async () => status} settled={async () => {}} />
        <RemoteSubscriptionSummary state={status} />
      </>;
    }, 'Подписка на внешний пул', 'External pool subscription'],
    ['NativeLaunchAddress', () => <NativeLaunchAddress accountId="nat-1" saves={0} load={async () => ({supported: true, ref: {id: 'exit-1', version: 1}, port: 9123, listening: true, lastConnectedAt: NOW})} />, 'Адрес для запуска', 'Launch address'],
    ['NativeThreadMove', () => <NativeThreadMove threadId="thr_1" phase="active" choices={{
      currentAccountId: 'nat-1',
      accounts: [
        {accountId: 'nat-1', label: 'Native One', role: 'primary', admission: {state: 'open', opensAt: null}, keepsHistory: true},
        {accountId: 'nat-2', role: 'reserve', admission: {state: 'exhausted', opensAt: NOW + 3_600_000}, blocked: 'launcher'},
      ],
    }} move={async () => ({currentAccountId: 'nat-1', accounts: []})} moved={() => {}} />, 'Аккаунт треда', 'Thread account'],
    ['NativeThreadMove of a closed account', () => <NativeThreadMove threadId="thr_1" phase="ended" choices={{currentAccountId: 'nat-1', closed: 'off', refusedTurn: true,
      accounts: [{accountId: 'nat-2', label: 'Native Two', role: 'reserve', admission: {state: 'open', opensAt: null}}]}}
      move={async () => ({currentAccountId: 'nat-2', accounts: []})} moved={() => {}} />, 'Перенести на Native Two', 'Move to Native Two'],
    ['NativeStuckPlaces', () => <NativeStuckPlaces leases={[{leaseId: 'lease-1', executorId: 'exec-1', kind: 'task', ageMs: 120_000, reason: 'stop-unconfirmed'}]} machine={() => 'example-host'} checking={null} check={() => {}} release={() => {}} />, 'Машина example-host, занято мест: 1', 'Machine example-host, held slots: 1'],
  ];

  it.each(cases)('renders Russian and English without Cyrillic leaks: %s', async (_, renderEl, ruText, enText) => {
    browser('ru-RU');
    const ruView = render(renderEl());
    await settle();
    expect(words(ruView.container).join(' ')).toContain(ruText);
    cleanup();

    browser('de-DE');
    const enView = render(renderEl());
    await settle();
    const enWords = words(enView.container);
    expect(enWords.join(' ')).toContain(enText);
    expect(enWords.filter(text => russian.test(text))).toEqual([]);
  });

  it('renders interactive native forms (reserve, callers, card parts, lease release) cleanly in EN and RU', async () => {
    const reserveAccess = {
      load: vi.fn(async () => ({accountId: 'nat-1', revision: 'r1', maxConcurrentSessions: 3, reservedSlots: 1, priorityThreadIds: ['thr_1']})),
      threads: vi.fn(async () => ({conductors: ['thr_1'], threads: [{id: 'thr_1', title: 'Main thread', project: 'Alpha', machine: 'Example host', createdAt: NOW, state: 'listed' as const, blocked: null}]})),
      save: vi.fn(async () => ({state: 'saved' as const, reserve: {accountId: 'nat-1', revision: 'r2', maxConcurrentSessions: 3, reservedSlots: 1, priorityThreadIds: ['thr_1']}, added: [], removed: []})),
      saved: vi.fn(),
    };
    const callersAccess = {
      hosts,
      load: vi.fn(async () => ({accountId: 'nat-1', executorId: 'exec-1', hostId: 'host_a', revision: 'r1', callerIds: ['host_a'], catalogCallerIds: [], leases: {active: 0, queued: 0, uncertain: 0}})),
      save: vi.fn(async () => ({state: 'saved' as const, callers: {accountId: 'nat-1', executorId: 'exec-1', hostId: 'host_a', revision: 'r2', callerIds: ['host_a'], catalogCallerIds: [], leases: {active: 0, queued: 0, uncertain: 0}}, added: {callerIds: [], catalogCallerIds: []}, removed: {callerIds: [], catalogCallerIds: []}})),
      saved: vi.fn(),
    };

    const renderNativeForms = () => {
      const parts = nativeCardParts({
        account: sampleNative,
        pending: false,
        hosts,
        update: () => {},
        stuck: <p>stuck</p>,
        loadProjects: async () => [{id: 'proj_a', name: 'Project Alpha'}],
        probe: async () => ({accountId: 'nat-1', executorId: 'exec-1', hostId: 'host_a', projectId: 'proj_a', observedAt: NOW, model: 'gemini', status: 'model-responded', verified: true, catalog: ['gemini']}),
        callers: callersAccess,
        launchAddress: async () => ({supported: true, ref: {id: 'exit-1', version: 1}, port: 9123, listening: false, lastConnectedAt: null}),
        exitSaves: 0,
        reserve: reserveAccess,
        chats: {
          load: async () => ({chats: [{id: 'thr_1', accountId: 'nat-1', title: 'Chat', project: 'Project Alpha', state: 'failed', queued: 2, closed: true,
            choices: [{accountId: 'nat-2', label: 'Native Two', role: 'primary', admission: {state: 'open', opensAt: null, closedBy: null}}]}]}),
          move: async () => null,
        },
        chatsChanged: '',
      });
      return <>
        {parts.waitingChats}
        {parts.capacity}
        <AccountSpecifics provider="Antigravity" open items={parts.specifics ?? []} />
      </>;
    };
    const renderLeaseDialog = () => (
      <NativeLeaseRelease leaseId="lease-1" hosts={hosts}
        load={async () => ({
          leaseId: 'lease-1', accountId: 'nat-1', accountLabel: 'Native One', executorId: 'exec-1',
          executorHostId: 'host_a', revision: 'r1', kind: 'task', phase: 'uncertain', ageMs: 45_000,
          reason: 'host-unavailable', caller: {hostId: 'host_a', projectId: 'proj_a', threadId: 'thr_1', purpose: 'autopilot'},
        })}
        release={async () => ({state: 'released', mode: 'emergency'})}
        released={() => {}}
        close={() => {}} />
    );

    browser('de-DE');
    render(renderNativeForms());
    await settle();
    fireEvent.click(screen.getByRole('button', {name: 'Configure'}));
    fireEvent.click(screen.getAllByRole('button', {name: 'Show list'})[0]!);
    await settle();
    expect(words(document.body).filter(text => russian.test(text))).toEqual([]);
    expect(document.body.textContent).toContain('Priority threads');
    cleanup();

    render(renderLeaseDialog());
    await settle();
    expect(words(document.body).filter(text => russian.test(text))).toEqual([]);
    expect(document.body.textContent).toContain('Release slot without stop confirmation');
    cleanup();

    browser('ru-RU');
    render(renderNativeForms());
    await settle();
    fireEvent.click(screen.getByRole('button', {name: 'Настроить'}));
    fireEvent.click(screen.getAllByRole('button', {name: 'Показать список'})[0]!);
    await settle();
    expect(document.body.textContent).toContain('Приоритетные треды');
    cleanup();

    render(renderLeaseDialog());
    await settle();
    expect(document.body.textContent).toContain('Освободить место без подтверждения остановки');
  });

  it('translates helper functions cleanly to EN without Cyrillic leaks', () => {
    browser('de-DE');
    const strings = [
      knownAccountError('Assigned account egress unavailable'),
      knownAccountError('[OAUTH_REAUTH_REQUIRED] HTTP 401'),
      accountErrorText('unexpected HTTP 500'),
      quotaFailureText({reason: 'guard-refused', httpStatus: 403}),
      ...exitNames([{id: 'e1', version: 1, label: 'Managed exit node-a'}]).values(),
      machineNames(['host_a', 'host_b'], hosts),
      resetCreditStatus(sampleAccount, NOW)?.label,
      resetCreditSummary([resetCreditStatus(sampleAccount, NOW)])?.label,
      weeklyModeLabel(sampleAccount),
      nativeSummary(sampleNative).notice,
      nativeSummary(sampleNative).quotaReason,
      // Without a name of its own the account comes with the Russian one of the server.
      nativeSummary({...sampleNative, label: undefined, summary: {...nativeSummary(sampleNative), label: copy.ru.common.googleAccount} as never}).label,
      closedChatsText({open: 2, lasting: 1}),
      admissionText({state: 'reserve-only', opensAt: NOW + 3_600_000}, NOW),
      knownUpdateError(new Error('native-executor-busy')),
      nativeThreadView({
        phase: 'queued', waitReason: 'account-capacity', since: NOW - 60_000, pinned: true,
        account: {label: 'Native One', role: 'primary', used: 2, capacity: 2, admission: {state: 'slots-full', opensAt: null}},
      }).details,
      accountMachines(sampleNative, hosts),
      leaseAge(90_000),
    ].filter((s): s is string => typeof s === 'string');
    expect(strings.length).toBeGreaterThan(10);
    expect(strings.filter(text => russian.test(text))).toEqual([]);
  });
});

describe('language switching keeps unsaved input, user names, and avoids extra RPCs', () => {
  it('keeps unsaved email input, Cyrillic user data, and makes no new RPC calls on language switch', async () => {
    render(<>
      <AccountEmailForm email="" save={async () => {}} onUnsavedChange={() => {}} />
      <AccountEgressForm accountId="acc-1" provider="claude" hosts={[{hostId: 'host_a', hostName: 'Мой сервер'}]} />
    </>);
    await settle();
    const callsBefore = rpcMock.call.mock.calls.length;
    const emailInput = screen.getByRole('textbox', {name: 'Email аккаунта'}) as HTMLInputElement;
    fireEvent.change(emailInput, {target: {value: 'invalid-email'}});
    fireEvent.click(screen.getByRole('button', {name: 'Сохранить email'}));
    expect(screen.getByRole('alert').textContent).toBe('Укажите корректный email.');

    act(() => saveUiLanguage('en'));
    expect((screen.getByRole('textbox', {name: 'Account email'}) as HTMLInputElement).value).toBe('invalid-email');
    expect(screen.getByRole('alert').textContent).toBe('Enter a valid email.');
    expect(document.body.textContent).toContain('Мой сервер');
    expect(rpcMock.call.mock.calls.length).toBe(callsBefore);
  });
});

describe('serverText dictionary', () => {
  const filled = (value: unknown): string => typeof value === 'function'
    ? value(...Array.from({length: value.length}, (_, i) => `val-${i}`))
    : value as string;

  it.each(Object.keys(copy.ru.server))('translates server.%s cleanly to English', key => {
    const ruText = filled((copy.ru.server as Record<string, unknown>)[key]);
    const enText = filled((copy.en.server as Record<string, unknown>)[key]);
    expect(enText).not.toMatch(russian);
    expect(serverText(copy.en, `Prefix: ${ruText}`)).toBe(`Prefix: ${enText}`);
    expect(serverText(copy.ru, ruText)).toBe(ruText);
  });

  it.each(Object.keys(copy.en.serverEnglish))('translates serverEnglish.%s cleanly to Russian', key => {
    const ruText = filled((copy.ru.serverEnglish as Record<string, unknown>)[key]);
    const enText = filled((copy.en.serverEnglish as Record<string, unknown>)[key]);
    expect(ruText).toMatch(russian);
    expect(serverText(copy.ru, enText)).toBe(ruText);
    expect(serverText(copy.en, enText)).toBe(enText);
  });

  it('keeps the texts that the server really writes', () => {
    const sources = readdirSync(join(import.meta.dirname, 'src')).filter(name => /(?<!\.test)\.ts$/.test(name))
      .map(name => readFileSync(join(import.meta.dirname, 'src', name), 'utf8')).join('\n');
    const parts = (text: unknown) => typeof text === 'function'
      ? (text(...Array.from({length: text.length}, () => '\u0001')) as string).split(/\u0001|: /).filter(part => /[A-Za-zА-Яа-яЁё]{2}/.test(part))
      : (text as string).split(': ');
    const known = [...Object.values(copy.ru.server), ...Object.values(copy.en.serverEnglish)].flatMap(parts);
    expect(known.filter(text => !sources.includes(text))).toEqual([]);
  });

  it('takes one language from an answer that holds both', () => {
    const answer = 'Codex — этот аккаунт уже добавлен в пул / This Codex account is already in the pool.';
    expect(serverText(copy.ru, answer)).toBe('Codex — этот аккаунт уже добавлен в пул.');
    expect(serverText(copy.en, answer)).toBe('This Codex account is already in the pool.');
  });
});
