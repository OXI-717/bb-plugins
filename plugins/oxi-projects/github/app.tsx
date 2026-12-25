import { date as displayDate } from "../autopilot/view";
import {WorkActions} from "../work-actions";
import {useRpc} from "./rpc";
import { Fragment, useEffect, useId, useState } from "react";
import {
  Markdown,
  experimental_Diff as Diff,
  UrlLink,
} from "@get-bb/plugin-sdk/app";
import { z } from "zod";
import {
  contract,
  project as projectSchema,
  type Project,
  item,
  detail,
} from "./contract";
import { Button } from "./components/ui/button";
import { copy } from "../copy";
import { serverText } from "../server-text";
import { useCopy } from "../use-copy";
type Item = z.infer<typeof item>;
type Detail = z.infer<typeof detail>;
const field = "rounded-md border border-border bg-background px-3 py-2 text-sm";
export function Editor({
  initial,
  accounts,
  onSave,
  onCancel,
  showAutopilot=false,
}: {
  initial: Project;
  accounts: string[];
  showAutopilot?: boolean;
  onSave: (p: Project) => Promise<void>;
  onCancel: () => void;
}) {
  const t = useCopy();
  const texts = t.editor;
  const accountList = useId();
  const [value, set] = useState(initial),
    [error, setError] = useState(""),
    [saving, setSaving] = useState(false);
  return (
    <section className="rounded-xl border border-border p-4 space-y-4">
      <h2 className="font-semibold">{texts.title}</h2>
      <label className="block text-sm">
        {texts.name}
        <input
          aria-label={texts.name}
          className={`${field} block mt-1 w-full`}
          value={value.name}
          onChange={(e) => set({ ...value, name: e.target.value })}
        />
      </label>
      <p className="text-sm text-muted-foreground">
        {texts.accountHelp}
      </p>
      {showAutopilot&&<label className="block text-sm">{texts.autopilotProject}<input aria-label={texts.autopilotProject} className={`${field} block mt-1 w-full`} placeholder={texts.autopilotExample} value={value.autopilotProject??""} onChange={e=>set({...value,autopilotProject:e.target.value.trim()||null})}/></label>}
      <datalist id={accountList}>
        {[...new Set([...accounts,...initial.repositories.map(repo=>repo.account)])].filter(Boolean).map(account=><option key={account} value={account}/>)}
      </datalist>
      {value.repositories.map((r, i) => (
        <div key={i} className="flex flex-wrap gap-2">
          <input
            aria-label={texts.repository(i + 1)}
            className={`${field} flex-1`}
            placeholder="owner/repository"
            value={r.repo}
            onChange={(e) =>
              set({
                ...value,
                repositories: value.repositories.map((x, j) =>
                  i === j ? { ...x, repo: e.target.value.trim() } : x,
                ),
              })
            }
          />
          <input
            list={accountList}
            aria-label={texts.account(i + 1)}
            className={field}
            value={r.account}
            onChange={(e) =>
              set({
                ...value,
                repositories: value.repositories.map((x, j) =>
                  i === j ? { ...x, account: e.target.value } : x,
                ),
              })
            }
          />
          <Button
            variant="outline"
            onClick={() =>
              set({
                ...value,
                repositories: value.repositories.filter((_, j) => j !== i),
              })
            }
          >
            {texts.remove}
          </Button>
        </div>
      ))}
      <Button
        variant="outline"
        onClick={() =>
          set({
            ...value,
            repositories: [
              ...value.repositories,
              { repo: "", account: accounts.length === 1 ? accounts[0] : "" },
            ],
          })
        }
      >
        {texts.addRepository}
      </Button>
      {error && (
        <p role="alert" className="text-destructive text-sm">
          {serverText(t, error)}
        </p>
      )}
      <div className="flex gap-2">
        <Button
          disabled={saving}
          onClick={async () => {
            setSaving(true);
            setError("");
            try {
              await onSave(projectSchema.parse(value));
            } catch (e) {
              setError(
                e instanceof z.ZodError
                  ? copy.ru.messages.editorInvalid
                  : String(e),
              );
            } finally {
              setSaving(false);
            }
          }}
        >
          {saving ? texts.saving : texts.save}
        </Button>
        <Button variant="outline" onClick={onCancel}>
          {t.common.cancel}
        </Button>
      </div>
    </section>
  );
}
function Content({ value, projectId }: { value: Detail; projectId: string|null }) {
  const t = useCopy();
  const texts = t.github;
  return (
    <article className="space-y-5 border-t border-border pt-5">
      <header>
        <p className="text-xs text-muted-foreground">
          {value.repo} · #{value.number} · {value.state} · {value.author}
        </p>
        <h2 className="text-xl font-semibold mt-1">{value.title}</h2>
        <UrlLink href={value.url}>{texts.open}</UrlLink>
      </header>
      <Markdown content={value.body || texts.noBody} />
      {projectId&&<WorkActions reference={{projectId,source:'github',kind:'files' in value?'pr':'issue',locator:`${value.repo}#${value.number}`}}/>}
      {"checks" in value && (
        <>
          <p className="text-sm">
            {value.headRefName} → {value.baseRefName} · +{value.additions} / −
            {value.deletions} · {value.reviewDecision || texts.noDecision} ·{" "}
            {value.mergeStateStatus}
          </p>
          <section>
            <h3 className="font-semibold mb-2">{texts.checks}</h3>
            {value.checks.length ? (
              value.checks.map((c, i) => (
                <p key={i} className="text-sm">
                  {c.status} · {c.name}
                </p>
              ))
            ) : (
              <p className="text-sm text-muted-foreground">{texts.noChecks}</p>
            )}
          </section>
        </>
      )}
      <section className="space-y-3">
        <h3 className="font-semibold">{texts.discussion}</h3>
        {!value.comments.length && (
          <p className="text-sm text-muted-foreground">{texts.noComments}</p>
        )}
        {value.comments.map((c, i) => (
          <div key={i} className="rounded-lg border border-border p-3">
            <p className="text-xs text-muted-foreground mb-2">
              {c.author} · {displayDate(t, c.createdAt)}
            </p>
            <Markdown content={c.body} />
          </div>
        ))}
      </section>
      {"reviews" in value && (
        <>
          <section className="space-y-3">
            <h3 className="font-semibold">{texts.reviews}</h3>
            {value.reviews.map((r, i) => (
              <div key={i} className="border border-border rounded-lg p-3">
                <p className="text-sm mb-2">
                  {r.author} · {r.state}
                </p>
                <Markdown content={r.body} />
              </div>
            ))}
            {value.reviewThreads.map((r, i) => (
              <div
                key={i}
                className="border border-border rounded-lg p-3 space-y-2"
              >
                <p className="text-sm">
                  {r.path}:{r.line ?? ""}
                </p>
                {r.diffHunk && <Diff path={r.path} patch={r.diffHunk} />}{" "}
                {r.comments.map((c, j) => (
                  <div key={j}>
                    <p className="text-xs text-muted-foreground">{c.author}</p>
                    <Markdown content={c.body} />
                  </div>
                ))}
              </div>
            ))}
          </section>
          <section className="space-y-4">
            <h3 className="font-semibold">
              {texts.files(value.changedFiles ?? "")}
            </h3>
            {value.files.map((f) => (
              <div key={f.path}>
                <p className="text-sm font-medium mb-2">
                  {f.path} · +{f.additions} / −{f.deletions}
                </p>
                {f.patch ? (
                  <Diff path={f.path} patch={f.patch} />
                ) : (
                  <p className="text-sm text-muted-foreground">
                    {texts.noPatch}
                  </p>
                )}
              </div>
            ))}
          </section>
        </>
      )}
    </article>
  );
}
export function ProjectView({ project, itemKind }: { project: Project; itemKind?: "issue" | "pr" }) {
  const t = useCopy();
  const texts = t.github;
  const rpc = useRpc<typeof contract>();
  const [kind, setKind] = useState<"issue" | "pr">(itemKind ?? "pr"),
    [state, setState] = useState<"open" | "closed" | "all">("open"),
    [repos, setRepos] = useState<string[]>([]),
    [account, setAccount] = useState(""),
    [query, setQuery] = useState(""),
    [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<{
      items: Item[];
      errors: { repo: string; account: string; message: string }[];
      limited: string[];
      at: string;
    } | null>(null),
    [error, setError] = useState(""),
    [loading, setLoading] = useState(false),
    [selected, setSelected] = useState<Item | null>(null),
    [value, setValue] = useState<Detail | null>(null),
    [readError, setReadError] = useState("");
  const key = JSON.stringify([
    project.id,
    project.repositories,
    kind,
    state,
    repos,
    account,
    refresh,
  ]);
  useEffect(() => {
    let live = true;
    setResult(null);
    setSelected(null);
    setValue(null);
    setError("");
    setLoading(true);
    rpc
      .call("list", {
        projectId: project.id,
        kind,
        state,
        repos,
        account: account || null,
      })
      .then(
        (r) => {
          if (live) setResult(r);
        },
        (e) => {
          if (live) setError(String(e));
        },
      )
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [rpc, key]);
  useEffect(() => {
    let live = true;
    setValue(null);
    setReadError("");
    if (selected)
      rpc
        .call("read", {
          projectId: project.id,
          repo: selected.repo,
          kind: selected.kind,
          number: selected.number,
        })
        .then(
          (v) => {
            if (live) setValue(v);
          },
          (e) => {
            if (live) setReadError(String(e));
          },
        );
    return () => {
      live = false;
    };
  }, [rpc, selected, project.id]);
  const filtered =
    result?.items.filter((i) =>
      `${i.title} #${i.number} ${i.repo} ${i.author} ${i.labels.join(" ")} ${i.assignees.join(" ")}`
        .toLowerCase()
        .includes(query.toLowerCase()),
    ) ?? [];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        {!itemKind && <><Button
          variant={kind === "pr" ? "default" : "outline"}
          onClick={() => setKind("pr")}
        >
          Pull requests
        </Button>
        <Button
          variant={kind === "issue" ? "default" : "outline"}
          onClick={() => setKind("issue")}
        >
          {texts.issues}
        </Button></>}
        <select
          aria-label={texts.state}
          className={field}
          value={state}
          onChange={(e) => setState(e.target.value as typeof state)}
        >
          <option value="open">{texts.openItems}</option>
          <option value="closed">{texts.closedItems}</option>
          <option value="all">{texts.allStates}</option>
        </select>
        <select
          aria-label={texts.accountFilter}
          className={field}
          value={account}
          onChange={(e) => setAccount(e.target.value)}
        >
          <option value="">{texts.allAccounts}</option>
          {[...new Set(project.repositories.map((r) => r.account))].map((a) => (
            <option key={a}>{a}</option>
          ))}
        </select>
        <Button
          variant="outline"
          disabled={loading}
          onClick={() => setRefresh((r) => r + 1)}
        >
          {t.common.refresh}
        </Button>
      </div>
      <div className="flex flex-wrap gap-2" aria-label={texts.projectRepositories}>
        <Button
          variant={!repos.length ? "default" : "outline"}
          onClick={() => setRepos([])}
        >
          {texts.allRepositories(project.repositories.length)}
        </Button>
        {project.repositories.map((r) => (
          <Button
            key={r.repo}
            variant={repos.includes(r.repo) ? "default" : "outline"}
            onClick={() =>
              setRepos((old) =>
                old.includes(r.repo)
                  ? old.filter((x) => x !== r.repo)
                  : [...old, r.repo],
              )
            }
          >
            {r.repo} · {r.account}
          </Button>
        ))}
      </div>
      <input
        className={`${field} w-full`}
        aria-label={texts.search}
        placeholder={texts.searchPlaceholder}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {loading && <p role="status">{texts.loadingProject}</p>}
      {error && (
        <p role="alert" className="text-destructive">
          {serverText(t, error)}
        </p>
      )}
      {result?.errors.map((e) => (
        <p role="alert" className="text-destructive text-sm" key={e.repo}>
          {e.repo} · {e.account}: {serverText(t, e.message)}
        </p>
      ))}
      {result?.limited.length ? (
        <p className="text-sm text-muted-foreground">
          {texts.limited(result.limited.join(", "))}
        </p>
      ) : null}
      {result && (
        <p className="text-xs text-muted-foreground">
          {texts.found(filtered.length, displayDate(t, result.at))}
        </p>
      )}
      <div className="grid gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(22rem,2fr)] items-start">
        <div className="min-w-0">
          <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-muted-foreground border-b border-border">
              <th className="p-2">{texts.columnItem}</th>
              <th className="p-2">{texts.columnRepository}</th>
              <th className="p-2">{texts.state}</th>
              <th className="p-2">{texts.columnUpdated}</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((i) => (
              <Fragment key={`${i.repo}/${i.number}`}>
              <tr
                className={`border-b border-border ${selected?.repo === i.repo && selected.number === i.number ? "bg-muted" : ""}`}
              >
                <td className="p-2">
                  <button
                    className="text-left hover:underline"
                    onClick={() => setSelected(i)}
                  >
                    #{i.number} {i.title}
                  </button>
                  <p className="text-xs text-muted-foreground">
                    {i.author} · {i.labels.join(", ")}
                  </p>
                </td>
                <td className="p-2">
                  {i.repo}
                  <p className="text-xs text-muted-foreground">{i.account}</p>
                </td>
                <td className="p-2">{i.state}</td>
                <td className="p-2 whitespace-nowrap">
                  {new Date(i.updatedAt).toLocaleDateString(t.locale)}
                </td>
              </tr>
              {selected?.repo === i.repo && selected.number === i.number && (
                <tr className="xl:hidden border-b border-border"><td colSpan={4} className="p-3">
                  <div className="rounded-lg border border-border bg-card p-3 space-y-3">
                    <div className="flex items-start justify-between gap-3"><strong className="text-sm">#{selected.number} {selected.title}</strong><button className="text-xs text-muted-foreground hover:underline" onClick={() => setSelected(null)}>{t.common.close}</button></div>
                    {!value && !readError && <p role="status">{texts.loadingItem(selected.number, selected.repo)}</p>}
                    {readError && <p role="alert" className="text-destructive">{serverText(t, readError)}</p>}
                    {value && <Content value={value} projectId={project.bbProjectId} />}
                  </div>
                </td></tr>
              )}
              </Fragment>
            ))}
          </tbody>
        </table>
          </div>
          {!loading && result && !filtered.length && (
        <p className="text-sm text-muted-foreground">
          {result.errors.length
            ? texts.partlyUnavailable
            : texts.nothingFound}
        </p>
      )}
        </div>
        {selected && (
          <aside className="hidden xl:block min-w-0 rounded-lg border border-border bg-card p-3 space-y-3 xl:sticky xl:top-3">
            <div className="flex items-start justify-between gap-3">
              <strong className="text-sm">#{selected.number} {selected.title}</strong>
              <button className="text-xs text-muted-foreground hover:underline" onClick={() => setSelected(null)}>{t.common.close}</button>
            </div>
            {!value && !readError && <p role="status">{texts.loadingItem(selected.number, selected.repo)}</p>}
            {readError && <p role="alert" className="text-destructive">{serverText(t, readError)}</p>}
            {value && <Content value={value} projectId={project.bbProjectId} />}
          </aside>
        )}
      </div>
    </div>
  );
}
