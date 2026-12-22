// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AccountPolicyForm } from './account-policy-form';
import { accountPolicySchema, type AccountSummary } from './src/contracts.js';
afterEach(cleanup);
const account = { provider: 'codex', fiveHourUtilization: null, limitWindows: [], role: 'primary', policy: accountPolicySchema.parse({ enabled: true, weeklyKeep:50 }) } as unknown as AccountSummary;
it('inherits both windows when enabling and saves only the edited override', async () => {
  const save = vi.fn().mockResolvedValue(undefined);
  const fresh = { ...account, provider: 'codex', role: 'reserve', policy: undefined } as AccountSummary;
  render(<AccountPolicyForm account={fresh} thresholds={{ fiveHour: .75, weekly: .875 }} drainHours={36} save={save} />);
  const fiveHour = screen.getByRole('spinbutton', { name: /Фиксированный потолок 5 ч/ }) as HTMLInputElement;
  const weekly = screen.getByRole('spinbutton', { name: /Фиксированный потолок 7 д/ }) as HTMLInputElement;
  expect(fiveHour.placeholder).toBe('75');
  expect(weekly.placeholder).toBe('87.5');
  expect(fiveHour.value).toBe('');
  expect(weekly.value).toBe('');
  expect(fiveHour.disabled || fiveHour.closest('fieldset')?.disabled).toBe(true);
  expect((screen.getByRole('spinbutton', { name: /Подключать резерв/ }) as HTMLInputElement).value).toBe('36');
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText('Индивидуальные настройки'));
  await screen.findByText('Настройки сохранены');
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true, fiveHourKeep: null, weeklyKeep: null, reserveDrainHours: 36 }));
  fireEvent.change(fiveHour, { target: { value: '80' } });
  await screen.findByText('Настройки сохранены');
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true, fiveHourKeep: 20, weeklyKeep: null }));
  expect(screen.getByText(/Переопределён фиксированный потолок 80%/)).toBeTruthy();
  expect(screen.getByText(/Унаследован фиксированный потолок 87.5%/)).toBeTruthy();
});
it('restores saved disabled settings when enabled again', async () => {
  const save = vi.fn().mockResolvedValue(undefined);
  const saved = { ...account, policy: accountPolicySchema.parse({ enabled: false, weeklyKeep: 50 }) };
  render(<AccountPolicyForm account={saved} thresholds={{ fiveHour: .98, weekly: .98 }} drainHours={24} save={save} />);
  expect(screen.getByDisplayValue('50')).toBeTruthy();
  fireEvent.click(screen.getByLabelText('Индивидуальные настройки'));
  await waitFor(() => expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true, weeklyKeep: 50 })));
});
it('saves disabled override without losing personal values', async () => {
  const save = vi.fn().mockResolvedValue(undefined);
  render(<AccountPolicyForm account={account} thresholds={{ fiveHour: .98, weekly: .98 }} drainHours={24} save={save} />);
  fireEvent.click(screen.getByLabelText('Индивидуальные настройки'));

  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ enabled:false, weeklyKeep:50 })));
  await screen.findByText('Настройки сохранены');
});
it('retains draft and displays failure instead of claiming save succeeded', async () => {
  const save = vi.fn().mockRejectedValue(new Error('offline'));
  render(<AccountPolicyForm account={account} thresholds={{ fiveHour: .98, weekly: .98 }} drainHours={24} save={save} />);
  fireEvent.change(screen.getByDisplayValue('50'), { target: { value: '60' } });
  await screen.findByRole('alert');
  expect(screen.queryByText('Настройки сохранены')).toBeNull();
  expect(screen.getByDisplayValue('60')).toBeTruthy();
});

it('coalesces edits, does not save on mount, and retries failed changes', async () => {
  const save = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
  render(<AccountPolicyForm account={account} thresholds={{ fiveHour: .98, weekly: .98 }} drainHours={24} save={save} />);
  expect(save).not.toHaveBeenCalled();
  expect(screen.queryByText('Сохранить настройки')).toBeNull();
  fireEvent.change(screen.getByDisplayValue('50'), { target: { value: '60' } });
  fireEvent.change(screen.getByDisplayValue('60'), { target: { value: '70' } });
  await screen.findByRole('alert');
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ weeklyKeep: 30 }));
  fireEvent.click(screen.getByText('Повторить сохранение'));
  await screen.findByText('Настройки сохранены');
  expect(save).toHaveBeenCalledTimes(2);
});

it('keeps dismissal guarded until save succeeds or edits are explicitly discarded', async () => {
  const save = vi.fn().mockRejectedValue(new Error('offline'));
  const guard = vi.fn();
  render(<AccountPolicyForm account={account} thresholds={{ fiveHour: .98, weekly: .98 }} drainHours={24} save={save} onUnsavedChange={guard} />);
  fireEvent.change(screen.getByDisplayValue('50'), { target: { value: '20' } });
  expect(guard).toHaveBeenLastCalledWith(true);
  await screen.findByRole('alert');
  expect(guard).toHaveBeenLastCalledWith(true);
  fireEvent.click(screen.getByText('Отменить изменения'));
  expect(guard).toHaveBeenLastCalledWith(false);
  expect(screen.getByDisplayValue('50')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('does not claim that draining alone lifts project restrictions', () => {
  render(<AccountPolicyForm account={account} thresholds={{ fiveHour: .98, weekly: .98 }} drainHours={24} save={async () => {}} />);
  expect(screen.queryByText(/расписание и ограничения по проектам/)).toBeNull();
  expect(screen.getByText(/временно отменяет общий и индивидуальный запас квоты и расписание\./).textContent)
    .toMatch(/Ограничения по проектам сохраняются, пока отдельно не включён временный допуск во все проекты/);
});

it('autosaves schedule time edits without losing timezone or selected days', async () => {
  const save = vi.fn().mockResolvedValue(undefined);
  const scheduled = { ...account, policy: accountPolicySchema.parse({ enabled: true, weeklyKeep: 50,
    schedule: { timeZone: 'Europe/Berlin', intervals: [{ days: [1,2,3,4,5], start: '09:00', end: '18:00' }] } }) };
  render(<AccountPolicyForm account={scheduled} thresholds={{ fiveHour: .98, weekly: .98 }} drainHours={24} save={save} />);
  fireEvent.change(screen.getByLabelText('Начало интервала 1'), { target: { value: '10:30' } });
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ schedule: {
    timeZone: 'Europe/Berlin', intervals: [{ days: [1,2,3,4,5], start: '10:30', end: '18:00' }],
  } })));
});

it('shows weekday preset and expands custom days without changing the saved schedule', async () => {
  const save = vi.fn().mockResolvedValue(undefined);
  const scheduled = { ...account, policy: accountPolicySchema.parse({ enabled: true, weeklyKeep: 50,
    schedule: { timeZone: 'Europe/Berlin', intervals: [{ days: [1,2,3,4,5], start: '09:00', end: '18:00' }] } }) };
  render(<AccountPolicyForm account={scheduled} thresholds={{ fiveHour: .98, weekly: .98 }} drainHours={24} save={save} />);
  expect((screen.getByLabelText('Дни интервала 1') as HTMLSelectElement).value).toBe('weekdays');
  expect(screen.queryByLabelText('Пн')).toBeNull();
  fireEvent.change(screen.getByLabelText('Дни интервала 1'), { target: { value: 'custom' } });
  expect((screen.getByLabelText('Пн') as HTMLInputElement).checked).toBe(true);
  expect(save).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Дни интервала 1'), { target: { value: 'daily' } });
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ schedule: {
    timeZone: 'Europe/Berlin', intervals: [{ days: [0,1,2,3,4,5,6], start: '09:00', end: '18:00' }],
  } })));
});
