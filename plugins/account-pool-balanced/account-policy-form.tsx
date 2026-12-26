import { useEffect, useRef, useState } from 'react';
import { accountPolicySchema, type AccountPolicy, type AccountSummary } from './src/contracts.js';
import { policySummary, type QuotaThresholds } from './src/account-policy.js';
import { copy, type Copy } from './copy';
import { serverText } from './server-text';
import { Button } from './ui/components/ui/button';
import { useCopy } from './use-copy';

const RU_DAYS = copy.ru.common.weekdaysShort;
function translatedPolicySummary(t: Copy, text: string): string {
  const translated = serverText(t, text);
  if (t === copy.ru) return translated;
  return translated.replace(/(?<![А-Яа-яЁё])(Вс|Пн|Вт|Ср|Чт|Пт|Сб)(?![А-Яа-яЁё])/g, day => {
    const index = RU_DAYS.indexOf(day);
    return index >= 0 ? t.common.weekdaysShort[index]! : day;
  });
}

export function AccountPolicyForm({ account, thresholds, drainHours, save, onUnsavedChange }: {
  account: AccountSummary; thresholds: Pick<QuotaThresholds, "fiveHour" | "weekly">; drainHours: number;
  save: (policy: AccountPolicy) => Promise<void>;
  onUnsavedChange?: (unsaved: boolean) => void;
}) {
  const t = useCopy();
  const isBillingCycle = account.provider === 'cursor';
  const percent = (value: number) => Number(value.toFixed(10));
  const initialPolicy = () => account.policy ?? accountPolicySchema.parse({
    enabled: false, reserveDrainHours: drainHours,
  });
  const [draft, setDraft] = useState<AccountPolicy>(initialPolicy);
  const [pending, setPending] = useState(false);
  const [customIntervals, setCustomIntervals] = useState<number[]>([]);
  const [error, setError] = useState<'validationError' | 'saveError' | null>(null);
  const [saved, setSaved] = useState(false);
  const [dirty, setDirty] = useState(false);
  const saveRef = useRef(save);
  saveRef.current = save;
  const unsavedRef = useRef(onUnsavedChange);
  unsavedRef.current = onUnsavedChange;
  useEffect(() => {
    if (!dirty || pending || error) return;
    const timer = setTimeout(async () => {
      const parsed = accountPolicySchema.safeParse(draft);
      if (!parsed.success) { setError('validationError'); return; }
      setPending(true);
      try { await saveRef.current(parsed.data); setDirty(false); setSaved(true); unsavedRef.current?.(false); }
      catch { setError('saveError'); }
      finally { setPending(false); }
    }, 500);
    return () => clearTimeout(timer);
  }, [draft, dirty, pending, error]);
  const change = (patch: Partial<AccountPolicy>) => { setDraft(p => ({ ...p, ...patch })); setSaved(false); setDirty(true); setError(null); onUnsavedChange?.(true); };
  const numberField = (field: 'fiveHourKeep' | 'weeklyKeep' | 'reserveDrainHours', label: string, fallback: number) => {
    const reserve = field === 'reserveDrainHours';
    const stored = draft[field];
    const value = stored === null || reserve ? stored : percent(100 - stored);
    const inherited = !draft.enabled || value === null;
    const source = inherited ? t.policy.inherited : t.policy.overridden;
    return (
      <label className="pool-settings-field pool-settings-inline pool-settings-number">
        <span>{label}</span>
        <input className="pool-settings-control" type="number" min={reserve ? 1 : 0} max={reserve ? 168 : 100}
          placeholder={String(fallback)} value={value ?? ''}
          onChange={event => {
            const raw = event.target.value;
            const display = Number(raw);
            change({ [field]: raw === '' ? null : reserve ? display : percent(100 - display) });
          }} />
        <span className="pool-settings-help">{reserve
          ? (inherited ? t.policy.sharedValue(fallback) : t.policy.personalValue(value))
          : t.policy.fixedCeilingHelp(source, inherited ? fallback : value)}{t.policy.emptyInherits}</span>
      </label>
    );
  };
  return <section className="pool-settings-section">
    <label className="pool-settings-toggle"><input type="checkbox" checked={draft.enabled} disabled={pending} onChange={e => change({ enabled: e.target.checked })} />{t.policy.customSettings}</label>
    <p className="pool-settings-help">{draft.enabled ? translatedPolicySummary(t, policySummary(draft, account.weeklyBudget !== undefined || !!account.weeklySpending?.inherited, account.provider)) : t.policy.sharedRulesHelp}</p>
    <fieldset disabled={!draft.enabled || pending} className="pool-settings-fields">
      {numberField('fiveHourKeep', t.policy.fiveHourCeiling, percent(thresholds.fiveHour * 100))}
      {numberField('weeklyKeep', isBillingCycle ? t.policy.cycleCeiling : t.policy.weeklyCeiling, percent(thresholds.weekly * 100))}
      {(account.weeklyBudget || account.weeklySpending?.inherited) && <p className="pool-settings-help">{isBillingCycle
        ? t.policy.cyclePriorityHelp
        : t.policy.weeklyPriorityHelp}</p>}
      {account.role === 'reserve' && numberField('reserveDrainHours', t.policy.reserveDrainHours, drainHours)}
      <label className="pool-settings-toggle"><input type="checkbox" checked={draft.schedule !== null} onChange={e => change({ schedule: e.target.checked ? { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, intervals: [{ days: [1,2,3,4,5], start: '09:00', end: '18:00' }] } : null })} />{t.policy.personalSchedule}</label>
      {draft.schedule && <div className="pool-settings-fields pool-settings-schedule-fields">
        <label className="pool-settings-field pool-settings-inline">{t.policy.timeZone} <input aria-label={t.policy.timeZone} className="pool-settings-control" value={draft.schedule.timeZone} onChange={e => change({ schedule: { ...draft.schedule!, timeZone: e.target.value } })} /></label>
        {draft.schedule.intervals.map((interval, index) => {
          const update = (patch: Partial<typeof interval>) => change({ schedule: { ...draft.schedule!, intervals: draft.schedule!.intervals.map((v,i) => i === index ? { ...v, ...patch } : v) } });
          const weekdays = interval.days.length === 5 && [1,2,3,4,5].every(day => interval.days.includes(day));
          const daily = interval.days.length === 7;
          const custom = customIntervals.includes(index) || (!weekdays && !daily);
          return <div key={index} className="pool-settings-schedule">
            <div className="pool-settings-interval">
              <select className="pool-settings-control" aria-label={t.policy.intervalDaysAria(index + 1)} value={custom ? 'custom' : daily ? 'daily' : 'weekdays'} onChange={e => {
                if (e.target.value === 'custom') setCustomIntervals(values => [...values.filter(v => v !== index), index]);
                else { setCustomIntervals(values => values.filter(v => v !== index)); update({ days: e.target.value === 'daily' ? [0,1,2,3,4,5,6] : [1,2,3,4,5] }); }
              }}><option value="daily">{t.policy.daily}</option><option value="weekdays">{t.policy.weekdays}</option><option value="custom">{t.policy.customDays}</option></select>
              <input aria-label={t.policy.intervalStartAria(index + 1)} className="pool-settings-control" type="time" value={interval.start} onChange={e => update({ start: e.target.value })} />
              <span aria-hidden="true" className="pool-settings-time-separator">—</span>
              <input aria-label={t.policy.intervalEndAria(index + 1)} className="pool-settings-control" type="time" value={interval.end} onChange={e => update({ end: e.target.value })} />
              <Button className="pool-settings-remove" aria-label={t.policy.removeIntervalAria(index + 1)} size="sm" variant="ghost" onClick={() => { setCustomIntervals([]); change({ schedule: { ...draft.schedule!, intervals: draft.schedule!.intervals.filter((_,i) => i !== index) } }); }}><span aria-hidden="true">×</span></Button>
            </div>
            {custom && <div className="pool-settings-days">{t.common.weekdaysShort.map((name,day) => <label key={day} className="pool-settings-toggle"><input type="checkbox" checked={interval.days.includes(day)} onChange={e => update({ days: e.target.checked ? [...interval.days,day] : interval.days.filter(d => d !== day) })} />{name}</label>)}</div>}
          </div>;
        })}
        <Button size="sm" variant="outline" onClick={() => change({ schedule: { ...draft.schedule!, intervals: [...draft.schedule!.intervals, { days: [1,2,3,4,5], start: '09:00', end: '18:00' }] } })}>{t.policy.addInterval}</Button>
        <p className="pool-settings-help">{t.policy.scheduleHelp}</p>
      </div>}
    </fieldset>
    {account.drainOnce && <p className="text-sm">{t.policy.drainOnceNotice}</p>}
    <p className="pool-settings-help">{t.policy.autoSaveHelp}</p>
    {error ? <><p role="alert" className="pool-settings-error">{t.policy[error]}</p><Button size="sm" onClick={() => setError(null)}>{t.policy.retrySave}</Button></> :
      <p role="status" className="pool-settings-status">{pending ? t.common.saving : dirty ? t.policy.waitingToSave : saved ? t.policy.settingsSaved : t.policy.allChangesSaved}</p>}

    {dirty && <><p className="text-sm">{t.policy.closeAfterSave}</p><Button size="sm" variant="ghost" disabled={pending} onClick={() => {
      setDraft(initialPolicy());
      setDirty(false); setError(null); setSaved(false); onUnsavedChange?.(false);
    }}>{t.policy.cancelChanges}</Button></>}
  </section>;
}
