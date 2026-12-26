import { useState } from "react";
import { weeklyRuleSchema, type AccountSummary, type WeeklyBudgetChange, type WeeklyRule } from "./src/contracts";
import { copy, type Copy } from "./copy";
import { serverText } from "./server-text";
import { readUiLanguage } from "./ui-language";
import { Button } from "./ui/components/ui/button";
import { useCopy } from "./use-copy";

export function weeklyModeLabel(account: AccountSummary, t?: Copy) {
  const wb = (t ?? copy[readUiLanguage()]).weeklyBudget;
  return (account.weeklySpending?.inherited ? wb.inheritedPrefix : "") + wb.modes[account.weeklySpending?.mode ?? (account.drainOnce ? "drain" : "pool")];
}

function ruleSteps(rule: WeeklyRule | undefined) {
  return rule?.mode === "scheduled"
    ? rule.steps.map(step => ({ hours: String(step.hoursBeforeReset), ceiling: String(step.ceiling) }))
    : [{ hours: "48", ceiling: "65" }, { hours: "24", ceiling: "80" }];
}

type BudgetError = { kind: "saveError" | "saveSharedError" | "stepsValidationError" } | { kind: "server"; text: string } | null;

export function WeeklyBudgetForm({ account, cap, noQuota, save, deadline }: {
  account: AccountSummary;
  /** The smooth weekly ceiling, while no weekly rule replaces it. */
  cap?: string | null;
  noQuota?: boolean;
  save: (input: WeeklyBudgetChange["change"], expected: WeeklyBudgetChange["expected"]) => Promise<void>;
  deadline: (timestamp: number) => string;
}) {
  const t = useCopy();
  const wb = t.weeklyBudget;
  const original = account.weeklyBudget?.rule;
  const current = account.weeklySpending;
  const [editing, setEditing] = useState(false);
  const [manual, setManual] = useState(false);
  const [manualCeiling, setManualCeiling] = useState("");
  const [expiry, setExpiry] = useState<"next-step" | "reset">("reset");
  const [expected, setExpected] = useState(account.weeklyBudget ?? null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<BudgetError>(null);
  const resetAt = current?.resetAt ?? null;
  const isBillingPeriod = account.provider === "cursor";
  const title = isBillingPeriod ? wb.cycleTitle : wb.weeklyTitle;
  const hasNextStep = resetAt !== null && original?.mode === "scheduled" &&
    original.steps.some(step => resetAt - step.hoursBeforeReset * 3_600_000 > Date.now());

  async function submit(change: WeeklyBudgetChange["change"], close: () => void) {
    setPending(true);
    setError(null);
    try {
      await save(change, change.kind === "clear-override" ? account.weeklyBudget ?? null : expected);
      close();
    } catch (cause) {
      setError(cause instanceof Error ? { kind: "server", text: cause.message } : { kind: "saveError" });
    } finally {
      setPending(false);
    }
  }

  function startEditing() {
    setExpected(account.weeklyBudget ?? null);
    setError(null);
    setManual(false);
    setEditing(value => !value);
  }

  return (
    <section className="pool-settings-section" aria-label={title}>
      <h4 className="pool-settings-heading">{title}</h4>
      <p className="text-sm">
        {weeklyModeLabel(account, t)}
        {current ? wb.ceilingSuffix(Number((current.ceiling * 100).toFixed(cap ? 0 : 1))) : ""}
        {current?.mode === "override" && current.nextChangeAt !== null
          ? wb.validUntilSuffix(deadline(current.nextChangeAt))
          : ""}
      </p>
      {cap && <p className="pool-settings-help">{wb.smoothCap(cap)}</p>}
      {noQuota && <p className="pool-settings-help">{wb.noQuota}</p>}
      {current?.mode === "scheduled" && current.nextChangeAt !== null && current.nextChangeAt !== current.resetAt &&
        <p className="pool-settings-help">{wb.nextStep(deadline(current.nextChangeAt))}</p>}
      {original?.mode === "scheduled" && (
        <ul className="space-y-1 text-xs text-muted-foreground">
          <li>{isBillingPeriod ? wb.startOfCycle : wb.startOfWeek}{wb.upToPercent(original.ceiling)}</li>
          {original.steps.map(step => <li key={step.hoursBeforeReset}>{wb.stepLine(step.hoursBeforeReset, step.ceiling)}</li>)}
        </ul>
      )}
      {resetAt === null && <p className="pool-settings-help">{isBillingPeriod ? wb.cycleResetUnknown : wb.weeklyResetUnknown}{wb.resetUnknownSuffix}{original?.mode === "scheduled" && wb.scheduledResetUnknownNote}</p>}
      <div className="pool-settings-schedule-actions">
        <Button type="button" size="sm" variant="outline" aria-expanded={editing} disabled={pending} onClick={startEditing}>
          {editing ? wb.hideEditor : isBillingPeriod ? wb.editCycleRule : wb.editWeeklyRule}
        </Button>
        {original && <Button type="button" size="sm" variant="outline" aria-expanded={manual} disabled={pending || resetAt === null || !!account.drainOnce} onClick={() => {
          setExpected(account.weeklyBudget ?? null);
          setError(null);
          setEditing(false);
          setManualCeiling(String(Number(((current?.ceiling ?? original.ceiling / 100) * 100).toFixed(2))));
          setExpiry(hasNextStep ? "next-step" : "reset");
          setManual(value => !value);
        }}>{wb.changeCeilingNow}</Button>}
        {current?.mode === "override" && <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => void submit({ kind: "clear-override" }, () => setManual(false))}>{wb.restoreRule}</Button>}
      </div>
      {editing && <RuleEditor original={expected?.rule} pending={pending} isBillingPeriod={isBillingPeriod}
        setError={setError} save={rule => void submit({ kind: "rule", rule }, () => setEditing(false))} />}
      {manual && (
        <form className="pool-settings-fields" onSubmit={event => {
          event.preventDefault();
          void submit({ kind: "override", ceiling: Number(manualCeiling), until: hasNextStep ? expiry : "reset" }, () => setManual(false));
        }}>
          <fieldset disabled={pending || resetAt === null || !!account.drainOnce} className="pool-settings-fields">
            <label className="pool-settings-field">{wb.tempCeilingLabel}
              <input className="pool-settings-control" type="number" min={0} max={100} step="any" required value={manualCeiling} onChange={event => setManualCeiling(event.target.value)} />
            </label>
            <label className="pool-settings-field">{wb.activeUntil}
              <select className="pool-settings-control" value={hasNextStep ? expiry : "reset"} onChange={event => setExpiry(event.target.value as typeof expiry)}>
                {hasNextStep && <option value="next-step">{wb.untilNextStep}</option>}
                <option value="reset">{isBillingPeriod ? wb.untilCycleReset : wb.untilWeeklyReset}</option>
              </select>
            </label>
            <Button type="submit" size="sm">{wb.applyTempCeiling}</Button>
          </fieldset>
        </form>
      )}
      {error && <p role="alert" className="pool-settings-error">{error.kind === "server" ? serverText(t, error.text) : wb[error.kind]}</p>}
    </section>
  );
}

function RuleEditor({ original, pending, shared, isBillingPeriod, setError, save }: {
  original?: WeeklyRule;
  pending: boolean;
  shared?: boolean;
  isBillingPeriod?: boolean;
  setError: (error: BudgetError) => void;
  save: (rule: WeeklyRule | null) => void;
}) {
  const t = useCopy();
  const wb = t.weeklyBudget;
  const [mode, setMode] = useState<"pool" | WeeklyRule["mode"]>(original?.mode ?? "pool");
  const [ceiling, setCeiling] = useState(String(original?.ceiling ?? 50));
  const [steps, setSteps] = useState(() => shared && !original
    ? [{ hours: "48", ceiling: "80" }, { hours: "24", ceiling: "95" }]
    : ruleSteps(original));
  return (
    <form className="pool-settings-fields" onSubmit={event => {
      event.preventDefault();
      if (mode === "pool") {
        save(null);
        return;
      }
      const parsed = weeklyRuleSchema.safeParse(mode === "fixed"
        ? { mode, ceiling: Number(ceiling) }
        : { mode, ceiling: Number(ceiling), steps: steps.map(step => ({ hoursBeforeReset: Number(step.hours), ceiling: Number(step.ceiling) })) });
      if (!parsed.success) {
        setError({ kind: "stepsValidationError" });
        return;
      }
      save(parsed.data);
    }}>
      <fieldset disabled={pending} className="pool-settings-fields">
        <label className="pool-settings-field">{t.common.mode}
          <select className="pool-settings-control" value={mode} onChange={event => setMode(event.target.value as typeof mode)}>
            <option value="pool">{shared ? wb.clearSharedRule : wb.modes.pool}</option>
            <option value="fixed">{wb.modes.fixed}</option>
            <option value="scheduled">{wb.modes.scheduled}</option>
          </select>
        </label>
        {mode !== "pool" && <label className="pool-settings-field">{mode === "fixed" ? wb.fixedCeilingLabel : isBillingPeriod ? wb.cycleStartCeilingLabel : wb.weekStartCeilingLabel}
          <input className="pool-settings-control" type="number" min={0} max={100} step="any" required value={ceiling} onChange={event => setCeiling(event.target.value)} />
        </label>}
        {mode === "scheduled" && <>
          {steps.map((step, index) => (
            <div className="pool-weekly-step" key={index}>
              <label className="pool-settings-field">{wb.hoursBeforeReset}
                <input className="pool-settings-control" aria-label={wb.hoursStepAria(index + 1)} type="number" min={1} max={167} required value={step.hours} onChange={event => setSteps(values => values.map((value, i) => i === index ? { ...value, hours: event.target.value } : value))} />
              </label>
              <label className="pool-settings-field">{wb.ceilingPercent}
                <input className="pool-settings-control" aria-label={wb.ceilingStepAria(index + 1)} type="number" min={0} max={100} step="any" required value={step.ceiling} onChange={event => setSteps(values => values.map((value, i) => i === index ? { ...value, ceiling: event.target.value } : value))} />
              </label>
              <Button type="button" size="sm" variant="ghost" className="pool-settings-remove" disabled={steps.length === 1} aria-label={wb.removeStepAria(index + 1)} onClick={() => setSteps(values => values.filter((_, i) => i !== index))}>×</Button>
            </div>
          ))}
          <Button type="button" size="sm" variant="outline" disabled={steps.length >= 14} onClick={() => setSteps(values => [...values, { hours: "", ceiling: "" }])}>{wb.addStep}</Button>
        </>}
        {!shared && mode !== "pool" && <p className="pool-settings-help">{wb.ruleHelp(isBillingPeriod ? wb.periodCycle : wb.periodWeek)}</p>}
        <Button type="submit" size="sm">{shared ? wb.saveSharedRule : isBillingPeriod ? wb.saveCycleRule : wb.saveWeeklyRule}</Button>
      </fieldset>
    </form>
  );
}

export function ProviderWeeklyForm({ title, rule, save }: {
  title: string;
  rule?: WeeklyRule;
  save: (expected: WeeklyRule | null, next: WeeklyRule | null) => Promise<void>;
}) {
  const t = useCopy();
  const wb = t.weeklyBudget;
  // A realtime update must not silently rebase an open draft.
  const [draft, setDraft] = useState<{ expected: WeeklyRule | null } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<BudgetError>(null);
  const stale = draft && JSON.stringify(draft.expected) !== JSON.stringify(rule ?? null);
  async function submit(next: WeeklyRule | null) {
    if (!draft || stale || pending) return;
    setPending(true);
    setError(null);
    try {
      await save(draft.expected, next);
      setDraft(null);
    } catch (cause) {
      setError(cause instanceof Error ? { kind: "server", text: cause.message } : { kind: "saveSharedError" });
    } finally {
      setPending(false);
    }
  }
  return <section className="pool-settings-section" aria-label={wb.sharedRuleAria(title)}>
    <h4 className="pool-settings-heading">{title}</h4>
    <p className="pool-settings-help">{rule ? wb.sharedCeiling(rule.ceiling) : wb.sharedRuleOff}
      {rule?.mode === "scheduled" && rule.steps.map(step =>
        <span key={step.hoursBeforeReset}>{wb.sharedStep(step.hoursBeforeReset, step.ceiling)}</span>)}
    </p>
    <div><Button type="button" size="sm" variant="outline" aria-expanded={!!draft} disabled={pending}
      onClick={() => { setError(null); setDraft(draft ? null : { expected: rule ?? null }); }}>
      {draft ? wb.closeEditor : wb.editSharedRule}
    </Button></div>
    {draft && <RuleEditor shared original={draft.expected ?? undefined} pending={pending || !!stale}
      setError={setError} save={next => void submit(next)} />}
    {(stale || error) && <p role="alert" className="pool-settings-error">{stale
      ? wb.staleRuleError : error && (error.kind === "server" ? serverText(t, error.text) : wb[error.kind])}</p>}
  </section>;
}
