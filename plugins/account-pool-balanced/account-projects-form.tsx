import { Button } from './ui/components/ui/button';
import { useEffect, useRef, useState } from 'react';
import { accountProjectsSchema, type AccountProjects, type AccountSummary } from './src/contracts.js';
import { useCopy } from './use-copy';

export function AccountProjectsForm({ account, loadProjects, save, onUnsavedChange }: {
  account: Pick<AccountSummary, "projects" | "role">;
  loadProjects: () => Promise<Array<{ id: string; name: string }>>;
  save: (projects: AccountProjects, expectedProjects: AccountProjects | null) => Promise<void>;
  onUnsavedChange?: (value: boolean) => void;
}) {
  const t = useCopy();
  const [draft, setDraft] = useState<AccountProjects>(account.projects ?? { onlySelected: false, rules: [] });
  const [catalog, setCatalog] = useState<Array<{ id: string; name: string }>>([]);
  const [catalogError, setCatalogError] = useState(false);
  const [error, setError] = useState<'conflict' | 'saveError' | null>(null);
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const [conflict, setConflict] = useState(false);
  const dirty = useRef(false);
  const conflicted = useRef(false);
  const submitted = useRef<AccountProjects | null>(null);
  const baseline = useRef(account.projects ?? null);
  const incoming = JSON.stringify(account.projects ?? null);
  const lastIncoming = useRef(incoming);
  useEffect(() => {
    if (lastIncoming.current === incoming) return;
    lastIncoming.current = incoming;
    const persisted: AccountProjects | null = JSON.parse(incoming);
    if (dirty.current && incoming !== JSON.stringify(submitted.current)) {
      conflicted.current = true; setConflict(true); setSaved(false);
      setError('conflict');
    } else {
      baseline.current = persisted;
      if (!dirty.current) { setDraft(persisted ?? { onlySelected: false, rules: [] }); setSaved(false); }
    }
  }, [incoming]);
  const loadRef = useRef(loadProjects); loadRef.current = loadProjects;
  useEffect(() => { let live = true; void loadRef.current().then(value => { if (!Array.isArray(value)) throw new Error("Invalid project catalog"); if (live) setCatalog(value); }).catch(() => { if (live) setCatalogError(true); }); return () => { live = false; }; }, []);
  const change = async (next: AccountProjects) => {
    if (conflicted.current) return;
    dirty.current = true; submitted.current = next;
    setDraft(next); setPending(true); setError(null); setSaved(false); onUnsavedChange?.(true);
    try {
      await save(accountProjectsSchema.parse(next), baseline.current);
      if (!conflicted.current) { baseline.current = next; dirty.current = false; setSaved(true); onUnsavedChange?.(false); }
    }
    catch { setError('saveError'); }
    finally { submitted.current = null; setPending(false); }
  };
  const reload = () => {
    baseline.current = account.projects ?? null; dirty.current = false; conflicted.current = false;
    setDraft(account.projects ?? { onlySelected: false, rules: [] }); setConflict(false); setError(null); setSaved(false); onUnsavedChange?.(false);
  };
  const names = new Map(catalog.map(project => [project.id, project.name]));
  return <section className="pool-settings-section" aria-label={t.projects.aria}>
    <h3 className="pool-settings-heading">{t.projects.title}</h3>
    <p className="pool-settings-help">{t.projects.defaultRoleHelp(account.role === 'primary' ? t.common.primaryLower : t.common.reserveLower)}</p>
    <fieldset disabled={pending || conflict} className="pool-settings-fields">
      <label className="pool-settings-field pool-settings-inline">{t.projects.whereToUse} <select aria-label={t.projects.whereToUse} className="pool-settings-control" value={draft.onlySelected ? 'selected' : 'all'} onChange={e => void change({ ...draft, onlySelected: e.target.value === 'selected' })}>
        <option value="all">{t.projects.allProjects}</option><option value="selected">{t.projects.onlySelected}</option>
      </select></label>
      {draft.rules.length === 0 && <p className="pool-settings-help">{t.projects.empty}</p>}
      {draft.rules.map(rule => <div key={rule.projectId} className="pool-settings-project">
        <span className="pool-settings-project-name">{names.get(rule.projectId) ?? t.projects.unavailableProject(rule.projectId)}</span>
        <select aria-label={t.projects.roleInAria(names.get(rule.projectId) ?? rule.projectId)} className="pool-settings-control" value={rule.role} onChange={e => void change({ ...draft, rules: draft.rules.map(value => value.projectId === rule.projectId ? { ...value, role: e.target.value as typeof rule.role } : value) })}>
          <option value="inherit">{t.projects.inherit}</option><option value="primary">{t.common.primary}</option><option value="reserve">{t.common.reserve}</option>
        </select>
        <Button className="pool-settings-remove" size="sm" variant="ghost" type="button" aria-label={t.projects.removeAria(names.get(rule.projectId) ?? rule.projectId)} onClick={() => void change({ ...draft, rules: draft.rules.filter(value => value.projectId !== rule.projectId) })}><span aria-hidden="true">×</span></Button>
      </div>)}
      <label className="pool-settings-field pool-settings-inline pool-settings-project-add">{t.projects.addProject} <select aria-label={t.projects.addProject} className="pool-settings-control" value="" onChange={e => { if (e.target.value) void change({ ...draft, rules: [...draft.rules, { projectId: e.target.value, role: 'inherit' }] }); }}>
        <option value="">{t.common.chooseProject}</option>{catalog.filter(project => !draft.rules.some(rule => rule.projectId === project.id)).map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select></label>
    </fieldset>
    <p className="pool-settings-help">{t.projects.orderHelp}</p>
    {catalogError && <p role="alert" className="text-sm">{t.projects.catalogError}</p>}
    <p role="status" className="pool-settings-status">{pending ? t.common.savingPlural : saved ? t.common.saved : ""}</p>
    {error && <div role="alert" className="pool-settings-error">{t.projects[error]} {conflict
      ? <Button size="sm" variant="ghost" type="button" disabled={pending} onClick={reload}>{t.common.loadCurrentSettings}</Button>
      : <Button size="sm" variant="ghost" type="button" disabled={pending} onClick={() => void change(draft)}>{t.common.retry}</Button>}</div>}
  </section>;
}
