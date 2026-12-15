// @vitest-environment jsdom
import {cleanup, configure, fireEvent, waitFor, within} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {loadPluginApp, renderSlot} from '@get-bb/plugin-sdk/testing/app';
import {NATIVE_LEASE_MS, NATIVE_OWNER_QUIET_MS} from './src/native-sessions.js';
import {startNativeOwnerPool, type NativeOwnerPool} from './src/native-owner-test-fixture.js';
import type {NativeExecutorCallers} from './src/native-management-wire.js';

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
  const snapshot = async () => JSON.parse((await pool.operator(['native', 'status', '--json'])).stdout) as {
    executors: Array<{id: string; callerIds: string[]; catalogCallerIds: string[]}>;
    leases: Array<{id: string; state: string}>;
    managementAudit?: Array<Record<string, unknown>>;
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
    const openers = await slot.findAllByRole('button', {name: /^Освободить без подтверждения остановки: /});
    expect(openers).toHaveLength(2);
    // The ordinary host check stays where it was.
    expect(slot.getAllByRole('button', {name: 'Проверить процесс и освободить'})).toHaveLength(2);
    expect(slot.queryByText(/attest-stopped/)).toBeNull();
    fireEvent.click(slot.getByRole('button', {name: 'Освободить без подтверждения остановки: executor-one'}));
    const dialog = within(await slot.findByRole('dialog'));
    await dialog.findByText('Example Google (subscription-one)');
    expect(dialog.getByText(lease.leaseId)).toBeTruthy();
    expect(dialog.getByText('executor-one')).toBeTruthy();
    expect(dialog.getByText('One (host-one)')).toBeTruthy();
    expect(dialog.getByText('One (host-one) · проект project-one · тред thread-one')).toBeTruthy();
    expect(dialog.getByText('1 мин')).toBeTruthy();
    expect(dialog.getByText('у допуска нет проверяемой привязки к процессу')).toBeTruthy();
    expect(dialog.getByText('У пула нет доказательства, что процесс остановлен.')).toBeTruthy();
    // Opening the dialog releases nothing.
    expect(calls(slot, 'native.releaseUncertain')).toEqual([]);
    expect((await snapshot()).leases).toHaveLength(2);
    fireEvent.click(dialog.getByRole('button', {name: 'Освободить этот допуск'}));
    await slot.findByText('Допуск освобождён по вашему подтверждению, без доказательства остановки. Действие записано в журнал пула.');
    expect(slot.queryByRole('dialog')).toBeNull();
    expect(calls(slot, 'native.releaseUncertain')).toHaveLength(1);
    const after = await snapshot();
    expect(after.leases.map(item => item.id)).toEqual([other.leaseId]);
    expect(after.managementAudit).toMatchObject([{action: 'lease-emergency-release', leaseId: lease.leaseId, origin: 'bb-client', reason: 'no-binding'}]);
    await waitFor(() => expect(slot.queryByRole('button', {name: 'Освободить без подтверждения остановки: executor-one'})).toBeNull());
    expect(slot.getByRole('button', {name: 'Освободить без подтверждения остановки: executor-two'})).toBeTruthy();
  });

  it('offers no confirmation for a session that is still in contact and leaves it alone', async () => {
    const {pool, page, snapshot} = await open();
    const lease = await pool.admit();
    pool.advance(NATIVE_LEASE_MS);
    expect((await lease.poll()).status).toBe(409);
    const slot = page();
    fireEvent.click(await slot.findByRole('button', {name: 'Освободить без подтверждения остановки: executor-one'}));
    const dialog = within(await slot.findByRole('dialog'));
    await dialog.findByText(/Освободить этот допуск сейчас нельзя: сеанс только что обращался к пулу по этому допуску\./);
    expect(dialog.queryByRole('button', {name: 'Освободить этот допуск'})).toBeNull();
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
    fireEvent.click(await slot.findByRole('button', {name: 'Освободить без подтверждения остановки: executor-one'}));
    const dialog = within(await slot.findByRole('dialog'));
    const confirm = await dialog.findByRole('button', {name: 'Освободить этот допуск'});
    expect((await lease.poll()).status).toBe(409);
    fireEvent.click(confirm);
    await dialog.findByText('Есть признак работающего процесса. Допуск сохранён. Признак: сеанс только что обращался к пулу по этому допуску.');
    // The refreshed data withdraws the confirmation button.
    await waitFor(() => expect(dialog.queryByRole('button', {name: 'Освободить этот допуск'})).toBeNull());
    expect((await snapshot()).leases).toMatchObject([{id: lease.leaseId, state: 'uncertain'}]);
    expect((await snapshot()).managementAudit).toBeUndefined();
  });

  it('says so when the lease was released elsewhere before the confirmation', async () => {
    const {pool, page, snapshot} = await open();
    const lease = await pool.admit();
    pool.advance(NATIVE_LEASE_MS + NATIVE_OWNER_QUIET_MS);
    const slot = page();
    fireEvent.click(await slot.findByRole('button', {name: 'Освободить без подтверждения остановки: executor-one'}));
    const dialog = within(await slot.findByRole('dialog'));
    const confirm = await dialog.findByRole('button', {name: 'Освободить этот допуск'});
    expect((await pool.operator(['native', 'attest-stopped', lease.leaseId, '--confirmed'])).exitCode).toBe(0);
    fireEvent.click(confirm);
    await dialog.findByText('Этого допуска уже нет: он освобождён раньше. Ничего не изменено.');
    expect((await snapshot()).managementAudit).toBeUndefined();
  });
});

describe('editing who may start work on one executor', () => {
  async function editor(target: Awaited<ReturnType<typeof open>>) {
    const slot = target.page();
    fireEvent.click(await slot.findByRole('button', {name: 'Открыть Example Google'}));
    fireEvent.click((await slot.findAllByRole('button', {name: 'Кто может запускать'}))[0]!);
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
    await form.findByText('Настройки исполнителя изменились в другой сессии. Ничего не сохранено. Загрузите актуальные списки и повторите правку.');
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
    await form.findByText('У исполнителя есть сеансы: активных 1, в очереди 0, без подтверждения остановки 0. Списки можно изменить, когда они завершатся.');
    expect((form.getByRole('group', {name: 'Запуск задач'}) as HTMLFieldSetElement).disabled).toBe(true);
    expect((form.getByRole('button', {name: 'Сохранить списки'}) as HTMLButtonElement).disabled).toBe(true);
    expect(calls(slot, 'native.updateCallers')).toEqual([]);
  });
});
