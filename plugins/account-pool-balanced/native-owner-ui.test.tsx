// @vitest-environment jsdom
import {cleanup, configure, fireEvent, waitFor, within} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {loadPluginApp, renderSlot} from '@get-bb/plugin-sdk/testing/app';
import {NATIVE_LEASE_MS, NATIVE_OWNER_QUIET_MS} from './src/native-sessions.js';
import {answerThreads, startNativeOwnerPool, type FixtureThread, type NativeOwnerPool} from './src/native-owner-test-fixture.js';
import type {NativeExecutorCallers, NativePriorityReserve} from './src/native-management-wire.js';

// The shipped settings page against the shipped server: every click below goes
// through the registered RPC handlers as a BB client and changes the plugin's
// stored state on the SDK's fake host. Identities are synthetic.
const app = await loadPluginApp(() => import('./app'));
// The server behind the page is real: a cold start answers slower than a mock.
configure({asyncUtilTimeout: 5000});
vi.setConfig({testTimeout: 30_000});
const pools: NativeOwnerPool[] = [];
afterEach(async () => {
  cleanup();
  window.localStorage.clear();
  for (const pool of pools.splice(0)) await pool.dispose();
});

async function open() {
  const pool = await startNativeOwnerPool();
  pools.push(pool);
  const page = () => renderSlot(app.settingsSections[0]!, {}, {
    rpc: Object.fromEntries(Object.keys(pool.registrations).map(method => [method, (input: unknown) => pool.client(method, input) as never])),
    openUrl: () => true,
  });
  const snapshot = async () => JSON.parse((await pool.runCli(['native', 'status', '--json'])).stdout) as {
    executors: Array<{id: string; callerIds: string[]; catalogCallerIds: string[]}>;
    leases: Array<{id: string; state: string}>;
    managementAudit?: Array<Record<string, unknown>>;
    priorityReserve?: Record<string, {reservedSlots: number; priorityThreadIds: string[]}>;
  };
  return {pool, page, snapshot};
}
const calls = (slot: ReturnType<typeof renderSlot>, method: string) => slot.rpcCalls.filter(call => call.method === method);

describe('releasing one uncertain lease from the settings page', () => {
  it('shows the lease, asks for an explicit confirmation and frees exactly that lease on the server', async () => {
    const {pool, page, snapshot} = await open();
    const lease = await pool.admit();
    const other = await pool.admit({hostId: 'host-two', projectId: 'project-one', threadId: 'thread-two'}, 'executor-two');
    pool.advance(NATIVE_LEASE_MS + NATIVE_OWNER_QUIET_MS);
    const slot = page();
    for (const name of ['Example Google', 'Second Google']) {
      fireEvent.click(await slot.findByRole('button', {name: `Открыть ${name}`}));
      await slot.findByRole('button', {name: /^Освободить без подтверждения остановки: /});
    }
    fireEvent.click(slot.getByRole('button', {name: 'Открыть Example Google'}));
    const openers = await slot.findAllByRole('button', {name: /^Освободить без подтверждения остановки: /});
    // The card offers only the places of its own account.
    expect(openers).toHaveLength(1);
    // The ordinary host check stays where it was.
    expect(slot.getAllByRole('button', {name: 'Проверить процесс и освободить'})).toHaveLength(1);
    expect(slot.queryByText(/attest-stopped/)).toBeNull();
    fireEvent.click(slot.getByRole('button', {name: 'Освободить без подтверждения остановки: executor-one'}));
    const dialog = within(await slot.findByRole('dialog'));
    await dialog.findByText('Example Google (subscription-one)');
    expect(dialog.getByText(lease.leaseId)).toBeTruthy();
    expect(dialog.getByText('executor-one')).toBeTruthy();
    expect(dialog.getByText('One (host-one)')).toBeTruthy();
    expect(dialog.getByText('One (host-one) · проект project-one · тред thread-one')).toBeTruthy();
    expect(dialog.getByText('1 мин')).toBeTruthy();
    expect(dialog.getByText('у сеанса нет проверяемой привязки к процессу')).toBeTruthy();
    expect(dialog.getByText('У пула нет доказательства, что процесс остановлен.')).toBeTruthy();
    // Opening the dialog releases nothing.
    expect(calls(slot, 'native.releaseUncertain')).toEqual([]);
    expect((await snapshot()).leases).toHaveLength(2);
    fireEvent.click(dialog.getByRole('button', {name: 'Освободить это место'}));
    await slot.findByText('Место освобождено по вашему подтверждению, без доказательства остановки. Действие записано в журнал пула.');
    expect(slot.queryByRole('dialog')).toBeNull();
    expect(calls(slot, 'native.releaseUncertain')).toHaveLength(1);
    const after = await snapshot();
    expect(after.leases.map(item => item.id)).toEqual([other.leaseId]);
    expect(after.managementAudit).toMatchObject([{action: 'lease-emergency-release', leaseId: lease.leaseId, origin: 'bb-client', reason: 'no-binding'}]);
    await waitFor(() => expect(slot.queryByRole('button', {name: 'Освободить без подтверждения остановки: executor-one'})).toBeNull());
    fireEvent.click(slot.getByRole('button', {name: 'Открыть Second Google'}));
    expect(await slot.findByRole('button', {name: 'Освободить без подтверждения остановки: executor-two'})).toBeTruthy();
  });

  it('offers no confirmation for a session that is still in contact and leaves it alone', async () => {
    const {pool, page, snapshot} = await open();
    const lease = await pool.admit();
    pool.advance(NATIVE_LEASE_MS);
    expect((await lease.poll()).status).toBe(409);
    const slot = page();
    fireEvent.click(await slot.findByRole('button', {name: 'Открыть Example Google'}));
    fireEvent.click(await slot.findByRole('button', {name: 'Освободить без подтверждения остановки: executor-one'}));
    const dialog = within(await slot.findByRole('dialog'));
    await dialog.findByText(/Освободить это место сейчас нельзя: сеанс только что обращался к пулу\./);
    expect(dialog.queryByRole('button', {name: 'Освободить это место'})).toBeNull();
    fireEvent.click(dialog.getAllByRole('button', {name: 'Закрыть'}).at(-1)!);
    await waitFor(() => expect(slot.queryByRole('dialog')).toBeNull());
    expect(calls(slot, 'native.releaseUncertain')).toEqual([]);
    expect((await snapshot()).leases).toMatchObject([{id: lease.leaseId, state: 'uncertain'}]);
  });

  it('reports a refusal when the session comes back after the dialog opened', async () => {
    const {pool, page, snapshot} = await open();
    const lease = await pool.admit();
    pool.advance(NATIVE_LEASE_MS + NATIVE_OWNER_QUIET_MS);
    const slot = page();
    fireEvent.click(await slot.findByRole('button', {name: 'Открыть Example Google'}));
    fireEvent.click(await slot.findByRole('button', {name: 'Освободить без подтверждения остановки: executor-one'}));
    const dialog = within(await slot.findByRole('dialog'));
    const confirm = await dialog.findByRole('button', {name: 'Освободить это место'});
    expect((await lease.poll()).status).toBe(409);
    fireEvent.click(confirm);
    await dialog.findByText('Есть признак работающего процесса. Место остаётся занятым. Признак: сеанс только что обращался к пулу.');
    // The refreshed data withdraws the confirmation button.
    await waitFor(() => expect(dialog.queryByRole('button', {name: 'Освободить это место'})).toBeNull());
    expect((await snapshot()).leases).toMatchObject([{id: lease.leaseId, state: 'uncertain'}]);
    expect((await snapshot()).managementAudit).toBeUndefined();
  });

  it('says so when the lease was released elsewhere before the confirmation', async () => {
    const {pool, page, snapshot} = await open();
    const lease = await pool.admit();
    pool.advance(NATIVE_LEASE_MS + NATIVE_OWNER_QUIET_MS);
    const slot = page();
    fireEvent.click(await slot.findByRole('button', {name: 'Открыть Example Google'}));
    fireEvent.click(await slot.findByRole('button', {name: 'Освободить без подтверждения остановки: executor-one'}));
    const dialog = within(await slot.findByRole('dialog'));
    const confirm = await dialog.findByRole('button', {name: 'Освободить это место'});
    expect((await pool.runCli(['native', 'attest-stopped', lease.leaseId, '--confirmed'])).exitCode).toBe(0);
    fireEvent.click(confirm);
    await dialog.findByText('Это место уже свободно: его освободили раньше. Ничего не изменено.');
    expect((await snapshot()).managementAudit).toBeUndefined();
  });
});

describe('editing who may start work on one executor', () => {
  async function editor(target: Awaited<ReturnType<typeof open>>) {
    const slot = target.page();
    fireEvent.click(await slot.findByRole('button', {name: 'Открыть Example Google'}));
    fireEvent.click((await slot.findAllByRole('button', {name: 'Показать список'}))[0]!);
    const form = within(await slot.findByRole('region', {name: 'Кто может запускать: executor-one'}));
    await form.findByRole('list', {name: 'Запуск задач'});
    return {slot, form};
  }
  const add = (form: ReturnType<typeof within>, list: string, value: string) => {
    fireEvent.change(form.getByLabelText(`Новая запись: ${list}`), {target: {value}});
    fireEvent.click(within(form.getByRole('group', {name: list})).getByRole('button', {name: 'Добавить'}));
  };

  it('shows the added and removed entries and stores exactly them', async () => {
    const target = await open();
    const before = await target.snapshot();
    const {form} = await editor(target);
    expect(within(form.getByRole('list', {name: 'Запуск задач'})).getByText('host-one')).toBeTruthy();
    expect((form.getByRole('button', {name: 'Сохранить списки'}) as HTMLButtonElement).disabled).toBe(true);
    add(form, 'Запуск задач', 'host three');
    await form.findByText('Допустимы латинские буквы, цифры, дефис и подчёркивание, не больше 80 знаков.');
    add(form, 'Запуск задач', 'host-one');
    await form.findByText('Такая запись уже есть в этом списке.');
    add(form, 'Запуск задач', 'host-three');
    fireEvent.click(form.getByRole('button', {name: 'Убрать host-one: Каталог моделей'}));
    const pending = within(form.getByRole('status', {name: 'Несохранённые изменения'}));
    expect(pending.getByText('Запуск задач · добавлено: host-three')).toBeTruthy();
    expect(pending.getByText('Каталог моделей · удалено: host-one')).toBeTruthy();
    // Nothing reaches the server before the explicit save.
    expect((await target.snapshot()).executors).toEqual(before.executors);
    fireEvent.click(form.getByRole('button', {name: 'Сохранить списки'}));
    await form.findByText('Сохранено. Запуск задач: добавлено host-three; Каталог моделей: удалено host-one. Действует для новых сеансов.');
    const after = await target.snapshot();
    expect(after.executors[0]).toEqual({...before.executors[0], callerIds: ['host-one', 'host-three'], catalogCallerIds: []});
    expect(after.executors[1]).toEqual(before.executors[1]);
    expect(after.managementAudit).toMatchObject([{action: 'executor-callers-update', executorId: 'executor-one',
      added: {callerIds: ['host-three'], catalogCallerIds: []}, removed: {callerIds: [], catalogCallerIds: ['host-one']}}]);
    expect(form.queryByRole('status', {name: 'Несохранённые изменения'})).toBeNull();
    // The new caller is admitted, as the stored list says.
    expect((await target.pool.admit({hostId: 'host-three', projectId: 'project-one', threadId: 'thread-three'})).state).toBe('active');
  });

  it('refuses to save over lists another session has replaced', async () => {
    const target = await open();
    const {form} = await editor(target);
    add(form, 'Запуск задач', 'host-three');
    const current = await target.pool.client('native.executorCallers', {accountId: 'subscription-one', executorId: 'executor-one'}) as NativeExecutorCallers;
    expect(await target.pool.client('native.updateCallers', {accountId: 'subscription-one', executorId: 'executor-one',
      expectedRevision: current.revision, callerIds: ['host-one', 'host-four'], catalogCallerIds: ['host-one']})).toMatchObject({state: 'saved'});
    fireEvent.click(form.getByRole('button', {name: 'Сохранить списки'}));
    await form.findByText('Настройки машины изменились в другой сессии. Ничего не сохранено. Загрузите актуальные списки и повторите правку.');
    expect((await target.snapshot()).executors[0]!.callerIds).toEqual(['host-one', 'host-four']);
    fireEvent.click(form.getByRole('button', {name: 'Загрузить актуальные списки'}));
    const reloaded = await form.findByRole('list', {name: 'Запуск задач'});
    expect(within(reloaded).getByText('host-four')).toBeTruthy();
    expect(form.queryByText('host-three')).toBeNull();
  });

  it('does not let the last task caller be removed', async () => {
    const target = await open();
    const {slot, form} = await editor(target);
    fireEvent.click(form.getByRole('button', {name: 'Убрать host-one: Запуск задач'}));
    await form.findByText('В списке запуска задач должна остаться хотя бы одна запись.');
    expect((form.getByRole('button', {name: 'Сохранить списки'}) as HTMLButtonElement).disabled).toBe(true);
    expect(calls(slot, 'native.updateCallers')).toEqual([]);
    fireEvent.click(form.getByRole('button', {name: 'Отменить правки'}));
    expect(within(form.getByRole('list', {name: 'Запуск задач'})).getByText('host-one')).toBeTruthy();
  });

  it('explains that a busy executor cannot be edited and sends nothing', async () => {
    const target = await open();
    await target.pool.admit();
    const {slot, form} = await editor(target);
    await form.findByText('На этой машине есть сеансы: активных 1, в очереди 0, без подтверждения остановки 0. Списки можно изменить, когда они завершатся.');
    expect((form.getByRole('group', {name: 'Запуск задач'}) as HTMLFieldSetElement).disabled).toBe(true);
    expect((form.getByRole('button', {name: 'Сохранить списки'}) as HTMLButtonElement).disabled).toBe(true);
    expect(calls(slot, 'native.updateCallers')).toEqual([]);
  });
});

describe('keeping sessions free for priority threads', () => {
  type Target = Awaited<ReturnType<typeof open>>;
  const setCapacity = async (target: Target, maxConcurrentSessions: number) => {
    const {selectionRevision} = await target.pool.client('native.accounts', null) as {selectionRevision: string};
    await target.pool.client('native.updateAccount', {accountId: 'subscription-one', maxConcurrentSessions, expectedRevision: selectionRevision});
  };
  const setReserve = async (target: Target, reservedSlots: number, priorityThreadIds: string[]) => {
    const current = await target.pool.client('native.priorityReserve', {accountId: 'subscription-one'}) as NativePriorityReserve;
    expect(await target.pool.client('native.updatePriorityReserve', {accountId: 'subscription-one', expectedRevision: current.revision,
      reservedSlots, priorityThreadIds})).toMatchObject({state: 'saved'});
  };
  // Titles come from BB, identifiers stay on the wire.
  const priority = (count: number): FixtureThread[] => Array.from({length: count}, (_, index) =>
    ({id: `thread-priority-${index + 1}`, title: `Priority ${index + 1}`, updatedAt: count - index}));
  async function editor(target: Target, threads: FixtureThread[] = priority(2), conductors: string[] | null = null) {
    answerThreads(target.pool.host.harness.sdk, threads, conductors);
    const slot = target.page();
    fireEvent.click(await slot.findByRole('button', {name: 'Открыть Example Google'}));
    fireEvent.click(await slot.findByRole('button', {name: 'Настроить'}));
    const form = within(await slot.findByRole('region', {name: 'Приоритетные треды'}));
    await form.findByLabelText('Сколько сеансов держать свободными');
    await waitFor(() => expect(form.queryByText('Загружаю список тредов…')).toBeNull());
    return {slot, form};
  }
  type Form = ReturnType<typeof within>;
  const slots = (form: Form) => form.getByLabelText('Сколько сеансов держать свободными') as HTMLSelectElement;
  const choose = (form: Form, value: number) => fireEvent.change(slots(form), {target: {value: String(value)}});
  const tick = (form: Form, title: string) => form.getByRole('checkbox', {name: new RegExp(`^${title}`)}) as HTMLInputElement;
  const toggle = (form: Form, title: string) => fireEvent.click(tick(form, title));
  const chosen = (form: Form) => (form.queryAllByRole('checkbox') as HTMLInputElement[]).filter(box => box.checked)
    .map(box => box.closest('label')!.querySelector('span')!.firstChild!.textContent);
  const saveButton = (form: Form) => form.getByRole('button', {name: 'Сохранить'}) as HTMLButtonElement;

  it('stores the number and the list while sessions run and shows what is left for the others', async () => {
    const target = await open();
    await setCapacity(target, 24);
    const lease = await target.pool.admit();
    const {slot, form} = await editor(target);
    expect(slots(form).value).toBe('0');
    expect([...slots(form).options].map(option => option.value)).toEqual(Array.from({length: 24}, (_, value) => String(value)));
    expect(saveButton(form).disabled).toBe(true);
    choose(form, 6);
    // Reserving for nobody would only waste sessions.
    await form.findByText('Чтобы держать сеансы свободными, выберите хотя бы один тред.');
    expect(saveButton(form).disabled).toBe(true);
    toggle(form, 'Priority 1');
    toggle(form, 'Priority 2');
    expect(form.getByText('Выбрано тредов: 2 из 32')).toBeTruthy();
    expect(form.queryByText('Чтобы держать сеансы свободными, выберите хотя бы один тред.')).toBeNull();
    expect(form.getByText('Остальным доступно не больше 18 из 24.')).toBeTruthy();
    // A thread gets one session per account: two threads never fill six.
    const idle = 'Сеансов больше, чем выбранных тредов, которые могут их занять (2). У треда один сеанс на аккаунт, поэтому лишние будут простаивать.';
    expect(form.getByText(idle)).toBeTruthy();
    choose(form, 2);
    expect(form.queryByText(idle)).toBeNull();
    choose(form, 6);
    const pending = within(form.getByRole('status', {name: 'Несохранённые изменения'}));
    expect(pending.getByText('Держать свободными: было 0, станет 6')).toBeTruthy();
    expect(pending.getByText('Добавлено: Priority 1; Priority 2')).toBeTruthy();
    // Nothing reaches the server before the explicit save.
    expect((await target.snapshot()).priorityReserve).toBeUndefined();
    fireEvent.click(saveButton(form));
    await form.findByText('Сохранено. Держим свободными: 6, остальным доступно 18 из 24. Действует сразу, и для очереди тоже. Работающие сеансы продолжаются.');
    const after = await target.snapshot();
    expect(after.priorityReserve).toEqual({'subscription-one': {reservedSlots: 6, priorityThreadIds: ['thread-priority-1', 'thread-priority-2']}});
    expect(after.leases).toMatchObject([{id: lease.leaseId, state: 'active'}]);
    expect(after.managementAudit).toMatchObject([{action: 'priority-reserve-update', origin: 'bb-client', reservedSlots: {from: 0, to: 6}}]);
    // The page itself now explains why sessions stay free.
    await slot.findByText('Держим свободными: 6 из 24');
    expect(saveButton(form).disabled).toBe(true);
  });

  it('can only put threads first in the queue, and removes them again', async () => {
    const target = await open();
    const {slot, form} = await editor(target);
    // One session cannot be shared out, but the order of the queue still can be set.
    expect([...slots(form).options].map(option => option.value)).toEqual(['0']);
    expect(form.getByText('У аккаунта один сеанс, держать нечего. Треды из списка только идут первыми в очереди.')).toBeTruthy();
    toggle(form, 'Priority 1');
    fireEvent.click(saveButton(form));
    await form.findByText('Сохранено. Сеансы не держим, треды из списка идут первыми в очереди. Действует сразу, и для очереди тоже. Работающие сеансы продолжаются.');
    expect((await target.snapshot()).priorityReserve).toEqual({'subscription-one': {reservedSlots: 0, priorityThreadIds: ['thread-priority-1']}});
    expect(slot.queryByText(/^Держим свободными/)).toBeNull();
    toggle(form, 'Priority 1');
    expect(form.getByText('Удалено: Priority 1')).toBeTruthy();
    fireEvent.click(saveButton(form));
    await form.findByText('Сохранено. Приоритетных тредов нет, все сеансы общие. Действует сразу, и для очереди тоже. Работающие сеансы продолжаются.');
    expect((await target.snapshot()).priorityReserve).toBeUndefined();
  });

  it('takes 32 threads and no more', async () => {
    const target = await open();
    await setCapacity(target, 2);
    await setReserve(target, 1, Array.from({length: 31}, (_, index) => `thread-priority-${index + 1}`));
    const {form} = await editor(target, priority(33));
    expect(tick(form, 'Priority 33').disabled).toBe(false);
    toggle(form, 'Priority 32');
    expect(form.getByText('Это предел. Чтобы выбрать другой тред, снимите одну из отметок.')).toBeTruthy();
    expect(tick(form, 'Priority 33').disabled).toBe(true);
    // A chosen one can still be given up for another.
    expect(tick(form, 'Priority 32').disabled).toBe(false);
    fireEvent.click(saveButton(form));
    await form.findByText(/^Сохранено\./);
    expect((await target.snapshot()).priorityReserve!['subscription-one']!.priorityThreadIds).toHaveLength(32);
  });

  it('refuses to save over settings another session has replaced', async () => {
    const target = await open();
    await setCapacity(target, 8);
    const {form} = await editor(target);
    choose(form, 2);
    toggle(form, 'Priority 1');
    await setReserve(target, 1, ['thread-priority-2']);
    fireEvent.click(saveButton(form));
    await form.findByText('Предел сеансов или список тредов изменились в другой сессии. Ничего не сохранено. Загрузите актуальные настройки и повторите правку.');
    expect((await target.snapshot()).priorityReserve).toEqual({'subscription-one': {reservedSlots: 1, priorityThreadIds: ['thread-priority-2']}});
    fireEvent.click(form.getByRole('button', {name: 'Загрузить актуальные настройки'}));
    await waitFor(() => expect(chosen(form)).toEqual(['Priority 2']));
    expect(slots(form).value).toBe('1');
  });

  it('keeps an unsaved edit when the capacity is changed on the same page', async () => {
    const target = await open();
    await setCapacity(target, 4);
    const {slot, form} = await editor(target);
    choose(form, 3);
    toggle(form, 'Priority 1');
    fireEvent.change(slot.getByLabelText('Одновременная работа'), {target: {value: '24'}});
    await waitFor(() => expect(slots(form).options).toHaveLength(24));
    expect(slots(form).value).toBe('3');
    expect(chosen(form)).toEqual(['Priority 1']);
    choose(form, 6);
    fireEvent.click(saveButton(form));
    await form.findByText(/^Сохранено\. Держим свободными: 6, остальным доступно 18 из 24\./);
    // The capacity cannot be lowered into the reserve, and the page says what to do first.
    fireEvent.change(slot.getByLabelText('Одновременная работа'), {target: {value: '6'}});
    await within(slot.getByRole('region', {name: 'Example Google'})).findByText('Предел должен быть больше числа сеансов, которые держим для приоритетных тредов. Сначала уменьшите это число.');
    expect((await target.pool.client('native.accounts', null) as {accounts: Array<{maxConcurrentSessions: number}>}).accounts[0]!.maxConcurrentSessions).toBe(24);
  });

  it('does not take a capacity change during the first load for an edit', async () => {
    const target = await open();
    await setCapacity(target, 4);
    await setReserve(target, 2, ['thread-priority-1']);
    const original = target.pool.registrations['native.priorityReserve']!;
    let requests = 0;
    let answer = () => {};
    const held = new Promise<void>(resolve => { answer = resolve; });
    target.pool.registrations['native.priorityReserve'] = async (...args) => { requests++; await held; return original(...args); };
    answerThreads(target.pool.host.harness.sdk, priority(1));
    const slot = target.page();
    fireEvent.click(await slot.findByRole('button', {name: 'Открыть Example Google'}));
    fireEvent.click(await slot.findByRole('button', {name: 'Настроить'}));
    await slot.findByText('Загружаю настройки…');
    fireEvent.change(slot.getByLabelText('Одновременная работа'), {target: {value: '8'}});
    // Answer only after the form has asked again for the new capacity.
    await waitFor(() => expect(requests).toBe(2));
    answer();
    const form = within(await slot.findByRole('region', {name: 'Приоритетные треды'}));
    await waitFor(() => expect(chosen(form)).toEqual(['Priority 1']));
    expect(slots(form).value).toBe('2');
    expect(form.queryByRole('status', {name: 'Несохранённые изменения'})).toBeNull();
  });

  it('drops the edit on request, reports an unknown outcome and an unknown account', async () => {
    const target = await open();
    await setCapacity(target, 4);
    const {form} = await editor(target);
    choose(form, 2);
    toggle(form, 'Priority 1');
    fireEvent.click(form.getByRole('button', {name: 'Отменить правки'}));
    expect(slots(form).value).toBe('0');
    expect(chosen(form)).toEqual([]);
    const original = target.pool.registrations['native.updatePriorityReserve']!;
    target.pool.registrations['native.updatePriorityReserve'] = () => { throw Error('connection lost'); };
    toggle(form, 'Priority 1');
    fireEvent.click(saveButton(form));
    await form.findByText('Сервер не выполнил сохранение или его результат неизвестен. Загрузите актуальные настройки и проверьте их.');
    // The edit stays, so nothing has to be chosen again.
    expect(chosen(form)).toEqual(['Priority 1']);
    target.pool.registrations['native.updatePriorityReserve'] = original;
    target.pool.registrations['native.priorityReserve'] = () => null;
    fireEvent.click(form.getByRole('button', {name: 'Загрузить актуальные настройки'}));
    await form.findByText('Аккаунт не найден. Обновите страницу.');
  });

  it('tells threads apart by name, project, machine and time and shows no identifier', async () => {
    const target = await open();
    await setCapacity(target, 4);
    const created = Date.UTC(2026, 0, 2, 9, 30);
    const {slot, form} = await editor(target, [
      {id: 'thread-same-1', title: 'Release', createdAt: created, updatedAt: 5},
      {id: 'thread-same-2', title: 'Release', createdAt: created, projectId: 'project-two', updatedAt: 4},
      {id: 'thread-same-3', title: 'Release', createdAt: created, updatedAt: 3},
      {id: 'thread-nameless', title: null, createdAt: created, projectId: 'project-gone', hostId: 'host-gone', updatedAt: 2},
      {id: 'thread-hidden', title: 'Hidden helper', visibility: 'hidden'}, {id: 'thread-archived', title: 'Old plan', archivedAt: 1},
    ]);
    const when = 'создан 02.01.2026, 12:30 МСК';
    expect(form.getAllByRole('checkbox').map(box => (box as HTMLInputElement).labels![0]!.textContent)).toEqual([
      `ReleaseExample project · One · ${when} · 1`,
      `ReleaseSecond project · One · ${when}Проект не подключён к аккаунту, сеанс не займёт.`,
      `ReleaseExample project · One · ${when} · 2`,
      `Тред без названия${when}Проект не подключён к аккаунту, сеанс не займёт.`,
    ]);
    fireEvent.click(form.getAllByRole('checkbox')[2]!);
    expect(form.getByText(`Добавлено: Release (Example project · One · ${when} · 2)`)).toBeTruthy();
    expect(slot.container.textContent).not.toMatch(/thread-|project-gone|host-gone/);
    fireEvent.click(saveButton(form));
    await form.findByText(/^Сохранено\./);
    expect((await target.snapshot()).priorityReserve!['subscription-one']!.priorityThreadIds).toEqual(['thread-same-3']);
    // The saved one moves to the top and keeps the number it was chosen by.
    const [first] = form.getAllByRole('checkbox') as HTMLInputElement[];
    expect(first!.checked).toBe(true);
    expect(first!.labels![0]!.textContent).toBe(`ReleaseExample project · One · ${when} · 2`);
    expect(chosen(form)).toEqual(['Release']);
  });

  it('chooses every live conductor on top of the current choice, from the roles alone', async () => {
    const target = await open();
    await setCapacity(target, 24);
    await setReserve(target, 1, ['thread-priority-2']);
    const {form} = await editor(target, [...priority(2), {id: 'thread-claude', title: 'Main', providerId: 'claude-code'},
      {id: 'thread-marked', title: 'Ordinary name'}, {id: 'thread-named', title: 'Дирижёр по названию'}, {id: 'thread-old', title: 'Old', archivedAt: 1}],
    ['thread-priority-2', 'thread-marked', 'thread-claude', 'thread-old', 'thread-deleted']);
    expect(form.getByText('Дирижёров среди доступных тредов: 3.')).toBeTruthy();
    fireEvent.click(form.getByRole('button', {name: 'Выбрать всех дирижёров'}));
    expect(chosen(form).sort()).toEqual(['Main', 'Ordinary name', 'Priority 2']);
    expect(form.getByText('Все дирижёры уже выбраны.')).toBeTruthy();
    expect((form.getByRole('button', {name: 'Выбрать всех дирижёров'}) as HTMLButtonElement).disabled).toBe(true);
    // The one on another provider never takes a session here, so three slots would stay partly idle.
    expect(form.getByText('Работает не на Antigravity, сеанс этого аккаунта не займёт.')).toBeTruthy();
    choose(form, 3);
    expect(form.getByText(/^Сеансов больше, чем выбранных тредов, которые могут их занять \(2\)\./)).toBeTruthy();
    choose(form, 2);
    expect(form.queryByText(/^Сеансов больше/)).toBeNull();
    fireEvent.click(saveButton(form));
    await form.findByText(/^Сохранено\./);
    expect((await target.snapshot()).priorityReserve!['subscription-one']!.priorityThreadIds.sort()).toEqual(['thread-claude', 'thread-marked', 'thread-priority-2']);
  });

  it('adds no conductor when not all of them fit, and none by guess when the roles are unknown', async () => {
    const target = await open();
    await setReserve(target, 0, Array.from({length: 30}, (_, index) => `thread-priority-${index + 1}`));
    const extra = ['one', 'two', 'three'].map(name => ({id: `thread-${name}`, title: `Conductor ${name}`}));
    const {form} = await editor(target, [...priority(30), ...extra], extra.map(thread => thread.id));
    const all = form.getByRole('button', {name: 'Выбрать всех дирижёров'}) as HTMLButtonElement;
    fireEvent.click(all);
    expect(form.getByRole('alert').textContent).toBe('Дирижёров 3, вместе с выбранными получится 33. Больше 32 тредов нельзя, поэтому ничего не добавлено.');
    expect(chosen(form)).toHaveLength(30);
    expect(saveButton(form).disabled).toBe(true);
    toggle(form, 'Priority 1 ?Example');
    expect(form.queryByRole('alert')).toBeNull();
    fireEvent.click(all);
    expect(chosen(form)).toHaveLength(32);
    answerThreads(target.pool.host.harness.sdk, [...priority(30), ...extra], []);
    fireEvent.click(form.getByRole('button', {name: 'Загрузить актуальные настройки'}));
    await form.findByText('Среди доступных тредов дирижёров нет.');
    answerThreads(target.pool.host.harness.sdk, [...priority(30), ...extra], null);
    fireEvent.click(form.getByRole('button', {name: 'Загрузить актуальные настройки'}));
    await form.findByText('Роли тредов сейчас недоступны. Отметьте нужные треды в списке.');
    expect((form.getByRole('button', {name: 'Выбрать всех дирижёров'}) as HTMLButtonElement).disabled).toBe(true);
    toggle(form, 'Conductor one');
    expect(chosen(form)).toHaveLength(31);
  });

  it('keeps chosen threads that BB no longer lists until the owner drops them', async () => {
    const target = await open();
    await setCapacity(target, 8);
    await setReserve(target, 2, ['thread-old', 'thread-gone', 'thread-lost', 'thread-priority-1']);
    const {form} = await editor(target, [...priority(2), {id: 'thread-old', title: 'Old plan', archivedAt: 1}]);
    expect(chosen(form)).toEqual(['Old plan', 'Тред без названия', 'Тред без названия', 'Priority 1']);
    expect(form.getAllByText(/^не найден в BB/).map(node => node.textContent)).toEqual(['не найден в BB · 1', 'не найден в BB · 2']);
    expect(form.getByText(/ · в архиве BB$/)).toBeTruthy();
    const note = 'Недоступные треды остаются выбранными, пока вы не снимете отметку.';
    expect(form.getByText(note)).toBeTruthy();
    expect(saveButton(form).disabled).toBe(true);
    // Only one of the four can take a session now.
    expect(form.getByText(/^Сеансов больше, чем выбранных тредов, которые могут их занять \(1\)\./)).toBeTruthy();
    toggle(form, 'Priority 2');
    fireEvent.click(saveButton(form));
    await form.findByText(/^Сохранено\./);
    expect((await target.snapshot()).priorityReserve!['subscription-one']!.priorityThreadIds).toEqual(['thread-old', 'thread-gone', 'thread-lost', 'thread-priority-1', 'thread-priority-2']);
    for (const box of form.getAllByRole('checkbox').slice(0, 3)) fireEvent.click(box);
    expect(form.getByText(/^Удалено: Old plan; Тред без названия \(не найден в BB · 1\); Тред без названия \(не найден в BB · 2\)$/)).toBeTruthy();
    expect(form.queryByText(note)).toBeNull();
    fireEvent.click(saveButton(form));
    await waitFor(async () => expect((await target.snapshot()).priorityReserve!['subscription-one']!.priorityThreadIds).toEqual(['thread-priority-1', 'thread-priority-2']));
  });

  it('keeps a thread that left the list after it was chosen', async () => {
    const target = await open();
    await setCapacity(target, 4);
    const {slot, form} = await editor(target);
    toggle(form, 'Priority 1');
    // A new capacity reads the list again, and by then BB has archived the thread.
    answerThreads(target.pool.host.harness.sdk, [{id: 'thread-priority-1', title: 'Priority 1', archivedAt: 1}, ...priority(2).slice(1)]);
    fireEvent.change(slot.getByLabelText('Одновременная работа'), {target: {value: '8'}});
    await form.findByText('не удалось проверить');
    expect(chosen(form)).toEqual(['Тред без названия']);
    toggle(form, 'Тред без названия');
    expect(form.getByText('Выбрано тредов: 0 из 32')).toBeTruthy();
    expect(form.queryByText('не удалось проверить')).toBeNull();
  });

  it('keeps the saved choice when BB gives no list, and still changes the number', async () => {
    const target = await open();
    await setCapacity(target, 8);
    await setReserve(target, 1, ['thread-priority-1', 'thread-priority-2']);
    const sdk = target.pool.host.harness.sdk;
    answerThreads(sdk, priority(2));
    sdk.stub('threads.list', async () => { throw Error('down'); });
    const slot = target.page();
    fireEvent.click(await slot.findByRole('button', {name: 'Открыть Example Google'}));
    fireEvent.click(await slot.findByRole('button', {name: 'Настроить'}));
    const form = within(await slot.findByRole('region', {name: 'Приоритетные треды'}));
    await form.findByText('Не удалось получить список тредов. Выбранные треды не изменены.');
    expect(form.getByText('Выбрано тредов: 2 из 32')).toBeTruthy();
    choose(form, 2);
    fireEvent.click(saveButton(form));
    await form.findByText(/^Сохранено\. Держим свободными: 2/);
    expect((await target.snapshot()).priorityReserve!['subscription-one']).toEqual({reservedSlots: 2, priorityThreadIds: ['thread-priority-1', 'thread-priority-2']});
    choose(form, 1);
    answerThreads(sdk, priority(2));
    fireEvent.click(form.getByRole('button', {name: 'Загрузить список ещё раз'}));
    await waitFor(() => expect(chosen(form)).toEqual(['Priority 1', 'Priority 2']));
    // Only the names were read again: the unsaved number is still there.
    expect(slots(form).value).toBe('1');
  });

  it('finds any thread by its name, project or machine when the list is long', async () => {
    const target = await open();
    await setReserve(target, 0, ['thread-priority-60']);
    const {form} = await editor(target, [...priority(60), {id: 'thread-far', title: 'Дальний план', projectId: 'project-two', hostId: 'host-two'}]);
    // The saved one is on the page even though it is old.
    expect(form.getAllByRole('checkbox')).toHaveLength(51);
    expect(chosen(form)).toEqual(['Priority 60']);
    expect(form.getByText('Показано 50 из 60 невыбранных тредов. Остальные найдёт поиск по названию, проекту или машине.')).toBeTruthy();
    const search = (value: string) => fireEvent.change(form.getByRole('searchbox', {name: 'Найти тред'}), {target: {value}});
    for (const query of [' дальний ПЛАН', 'second project', '· two']) {
      search(query);
      expect(form.getAllByRole('checkbox')).toHaveLength(1);
      expect(tick(form, 'Дальний план')).toBeTruthy();
    }
    toggle(form, 'Дальний план');
    search('нет такого');
    expect(form.getByText('По этому запросу тредов нет.')).toBeTruthy();
    // A search hides rows, never the choice.
    expect(form.getByText('Выбрано тредов: 2 из 32')).toBeTruthy();
    search('');
    expect(chosen(form)).toEqual(['Priority 60', 'Дальний план']);
  });
});

describe('switching off an account with an open chat', () => {
  it('says in the card how many chats are left, from the state of the server', async () => {
    const {pool, page} = await open();
    await pool.admit();
    const slot = page();
    fireEvent.click(await slot.findByRole('button', {name: 'Открыть Example Google'}));
    const card = within(await slot.findByRole('region', {name: 'Example Google'}));
    expect(card.queryByText(/^Ещё открыто чатов/)).toBeNull();
    fireEvent.pointerDown(card.getByRole('button', {name: 'Другие действия аккаунта'}));
    fireEvent.click(await slot.findByRole('menuitem', {name: 'Выключить'}));
    // The question opens while the page still reads the accounts again. Until then its buttons are off.
    const only = await slot.findByRole('button', {name: 'Только выключить'});
    await waitFor(() => expect(only).toHaveProperty('disabled', false));
    fireEvent.click(only);
    const {closedChats} = await waitFor(async () => {
      const {accounts} = await pool.client('native.accounts', null) as {accounts: Array<{accountId: string; summary: {enabled: boolean; closedChats?: {open: number; lasting: number}}}>};
      const {summary} = accounts.find(account => account.accountId === 'subscription-one')!;
      expect(summary.enabled).toBe(false);
      return summary;
    });
    expect(closedChats?.open).toBe(1);
    await card.findByText(closedChats!.lasting ? 'Ещё открыто чатов: 1, сам не остановится, закройте его вручную.' : 'Ещё открыто чатов: 1. Остановится после ответа.');
  });
});

describe('adding a Google account and choosing its exit', () => {
  it('adds a switched-off account and saves the exit chosen in its settings', async () => {
    const {pool, page, snapshot} = await open();
    const configure = async (version: number) => {
      const configured = await pool.runCli(['egress', 'configure', JSON.stringify({id: 'exit-one', version, label: 'Example exit', node: 'exit-one',
        hostIds: ['host-one'], transport: 'ssh-connect', endpoint: 'http://127.0.0.1:19081', dns: 'remote', ipv4: true, ipv6: false,
        failure: 'closed', expectedExit: ['192.0.2.1'], assurance: 'proxy-enforced'})]);
      expect(configured.stderr ?? '').toBe('');
    };
    await configure(1);
    const slot = page();
    const google = within((await slot.findByText('Example Google')).closest('[id="pool-provider-agy"]') as HTMLElement);
    fireEvent.pointerDown(google.getByRole('button', {name: 'Добавить аккаунт'}));
    fireEvent.click(await slot.findByText('Добавить без входа…'));
    const dialog = within(await slot.findByRole('dialog'));
    fireEvent.change(dialog.getByRole('textbox', {name: 'Почта нового аккаунта'}), {target: {value: 'third@example.com'}});
    fireEvent.change(dialog.getByRole('textbox', {name: 'Имя нового аккаунта'}), {target: {value: 'Example Google'}});
    fireEvent.click(dialog.getByRole('button', {name: 'Создать и настроить'}));
    await dialog.findByText('Аккаунт с таким именем уже есть.');
    fireEvent.change(dialog.getByRole('textbox', {name: 'Имя нового аккаунта'}), {target: {value: 'third@example.com'}});
    // The button stays off until the refused request has fully ended.
    await waitFor(() => expect(dialog.getByRole('button', {name: 'Создать и настроить'}).hasAttribute('disabled')).toBe(false));
    fireEvent.click(dialog.getByRole('button', {name: 'Создать и настроить'}));
    const card = within(await slot.findByRole('region', {name: 'third@example.com'}));
    const picker = await card.findByRole('combobox', {name: 'Выходной профиль'});
    expect(slot.queryByRole('dialog')).toBeNull();
    const added = (await snapshot()).executors.at(-1);
    expect(added).toMatchObject({label: 'third@example.com', hostId: 'host-one', enabled: false, autopilotAllowed: false, projects: {onlySelected: false}});
    await waitFor(() => expect(picker.hasAttribute('disabled')).toBe(false));
    fireEvent.change(picker, {target: {value: 'exit-one'}});
    await slot.findByText(/Адрес для запуска: 127\.0\.0\.1:\d+/);
    expect(calls(slot, 'egress.bind')).toHaveLength(1);
    // The form follows the address on its own once it is open.
    await slot.findByText(/Соединений после запуска пула ещё не было/);
    expect(slot.queryByRole('button', {name: 'Применить актуальную конфигурацию'})).toBeNull();
    // A newer version of the assigned exit is applied with one button, as for other accounts.
    await configure(2);
    const label = 'Открыть third@example.com';
    fireEvent.click(slot.getByRole('button', {name: label}));
    fireEvent.click(await slot.findByRole('button', {name: label}));
    fireEvent.click(await slot.findByRole('button', {name: 'Применить актуальную конфигурацию'}));
    await waitFor(() => expect(slot.queryByRole('button', {name: 'Применить актуальную конфигурацию'})).toBeNull());
    expect(calls(slot, 'egress.bind').at(-1)?.input).toMatchObject({ref: {id: 'exit-one', version: 2}});
  });

  it('explains why an account on another machine has no exit choice', async () => {
    const {page} = await open();
    const slot = page();
    fireEvent.click(await slot.findByRole('button', {name: 'Открыть Second Google'}));
    await slot.findByText('Выбор выхода работает для аккаунтов, которые запускаются на сервере Pooler.');
    // The route is shown as text, not as a control that never works.
    const exit = within(slot.getByRole('region', {name: 'Выходной профиль'}));
    await exit.findByText('Текущий маршрут Pooler');
    expect(exit.queryByRole('combobox')).toBeNull();
  });
});
