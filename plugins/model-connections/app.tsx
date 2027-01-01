import { useCallback, useEffect, useRef, useState } from "react";
import {
  definePluginApp,
  useRpc,
  useBbNavigate,
  experimental_ProviderModelPicker as ModelPicker,
  experimental_NewThreadComposer as NewThreadComposer,
  experimental_Icon as Icon,
  type ExperimentalProviderModelPickerValue as Selection,
  type PluginThreadHeaderActionProps,
  type PluginThreadPanelProps,
  type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import { z } from "zod";
import { Brand } from "./brand";
import type { contract, catalogOutput, rowSchema } from "./contract";
import { copy, type Copy } from "./copy";
import { requestIdFor, completeRequestId } from "./creation-id";
import { LanguageSwitch } from "./language-switch";
import { useCompactHeader } from "./narrow-header";
import { ModelPopup, PickerButton, PICKER_POPUP } from "./picker";
import { connectionDetail, serverText } from "./server-text";
import { readUiLanguage } from "./ui-language";
import { useCopy, useUiLanguage } from "./use-copy";
import "./app.css";
import "./picker.css";

type Catalog = z.infer<typeof catalogOutput>;
type Row = z.infer<typeof rowSchema>;
type ErrorKey = keyof Copy["errors"];
type NoticeKey = keyof Copy["notices"];
const reasoning = z.enum([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "ultracode",
]);
export function ConnectionsPanel({
  threadId,
  projectId,
  showRepositoryLink = false,
}: {
  threadId?: string;
  projectId?: string | null;
  showRepositoryLink?: boolean;
}) {
  const t = useCopy();
  const language = useUiLanguage();
  const rpc = useRpc<typeof contract>();
  const navigate = useBbNavigate();
  const [hostId, setHostId] = useState<string>();
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<ErrorKey | null>(null);
  const [notice, setNotice] = useState<NoticeKey | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  // The BB form keeps the draft after a refusal but does not say why it was refused.
  const [createError, setCreateError] = useState<string | null>(null);
  const generation = useRef(0);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      generation.current++;
    };
  }, []);
  const refresh = useCallback(async () => {
    const version = ++generation.current;
    setSelectedId(null);
    setSelection(null);
    setCreating(false);
    setNotice(null);
    setLoading(true);
    setError(null);
    try {
      const result = await rpc.call(
        "catalog",
        // The BB client refuses an input with an undefined field.
        threadId ? { threadId } : hostId ? { hostId } : {},
      );
      if (alive.current && version === generation.current) setCatalog(result);
    } catch {
      if (alive.current && version === generation.current) {
        setError("refreshFailed");
        setCatalog(null);
      }
    } finally {
      if (alive.current && version === generation.current) setLoading(false);
    }
  }, [rpc, threadId, hostId]);
  useEffect(() => {
    setSelectedId(null);
    setSelection(null);
    setCreating(false);
    void refresh();
  }, [refresh]);
  const chosen =
    catalog?.connections.find((row) => row.id === selectedId) ?? null;
  const select = (row: Row) => {
    setSelectedId(row.id);
    setSelection({ providerId: row.id, model: "", reasoningLevel: "medium" });
    setCreating(false);
    setNotice(null);
    setError(null);
  };
  async function visibility(row: Row) {
    if (!catalog || busy) return;
    setBusy(true);
    setError(null);
    try {
      await rpc.call("visibility", {
        hostId: catalog.hostId,
        providerId: row.id,
        hidden: !row.hidden,
      });
      await refresh();
    } catch {
      if (alive.current) setError("visibilityFailed");
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  async function apply() {
    if (!threadId || !chosen || !selection || busy) return;
    setBusy(true);
    setError(null);
    try {
      await rpc.call("apply", {
        threadId,
        providerId: selection.providerId,
        model: selection.model,
        reasoningLevel: reasoning.parse(selection.reasoningLevel),
        expectedGroup: chosen.group,
      });
      if (alive.current) setNotice("applied");
    } catch {
      if (alive.current) setError("applyFailed");
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  const rows = catalog?.connections ?? [];
  // An engine in the BB server occupies no machine, so there every other engine
  // works in a child chat, and the source of its sign-in matters less than that.
  const currentId = catalog?.currentProviderId;
  const inServerChat = rows.some(
    (row) => row.id === currentId && row.placement === "server",
  );
  const sections: [keyof Copy["groups"], (row: Row) => boolean][] = inServerChat
    ? [
        ["here", (row) => row.id === currentId],
        ["child", (row) => row.id !== currentId],
      ]
    : [
        ["local", (row) => row.group === "local"],
        ["pool", (row) => row.group === "pool"],
      ];
  const match = (row: Row) =>
    `${row.name} ${connectionDetail(t, row)}`
      .toLocaleLowerCase()
      .includes(query.trim().toLocaleLowerCase());
  const card = (row: Row) => (
    <div
      className={`mc-row ${selectedId === row.id ? "mc-selected" : ""}`}
      key={row.id}
    >
      <button
        className="mc-connection"
        type="button"
        disabled={!row.selectable || busy}
        onClick={() => select(row)}
        aria-pressed={selectedId === row.id}
      >
        <Brand id={row.id} mark={row.mark} logoUrl={row.logoUrl} icon={row.icon} />
        <span className="mc-row-copy">
          <strong>{row.name}</strong>
          <small>
            {connectionDetail(t, row)}
            {catalog?.currentProviderId === row.id
              ? ` · ${t.currentEngine}`
              : ""}
          </small>
        </span>
        {selectedId === row.id ? (
          <Icon name="Check" className="mc-check" />
        ) : null}
      </button>
      <button
        type="button"
        className="mc-visibility"
        disabled={busy}
        onClick={() => void visibility(row)}
        aria-label={`${row.hidden ? t.show : t.hide} ${row.name}`}
        title={row.hidden ? t.showInList : t.hideInChooser}
      >
        <Icon name={row.hidden ? "Eye" : "EyeOff"} className="mc-icon" />
      </button>
    </div>
  );
  const canApply = threadId && chosen?.id === catalog?.currentProviderId;
  const onServer = chosen?.placement === "server";
  const extraTier =
    selection?.serviceTier !== undefined && selection.serviceTier !== "default";
  if (creating && selection && chosen && catalog)
    return (
      <section className="mc-root mc-create" lang={language}>
        <div className="mc-create-bar">
          <button
            type="button"
            className="mc-button"
            onClick={() => setCreating(false)}
          >
            {t.backToConnections}
          </button>
          <LanguageSwitch />
        </div>
        <h2>{threadId ? t.continueInNewThread : t.newThread}</h2>
        {onServer ? <p className="mc-muted">{t.serverHint}</p> : null}
        <NewThreadComposer
          defaultProjectId={catalog.projectId ?? projectId ?? undefined}
          defaultProviderId={selection.providerId}
          defaultModel={selection.model}
          defaultReasoningLevel={selection.reasoningLevel}
          defaultServiceTier={selection.serviceTier}
          defaultEnvironment={
            catalog.environmentId
              ? { type: "reuse", environmentId: catalog.environmentId }
              : onServer
                ? { type: "project-default" }
                : {
                    type: "host",
                    hostId: catalog.hostId,
                    workspace: { type: "unmanaged", path: null },
                  }
          }
          initialPrompt={
            threadId
              ? `Continue the work from @thread:${threadId}. Check the current state before repeating any actions.`
              : undefined
          }
          draftKey={`model-connections:${threadId ?? projectId ?? "new"}:${catalog.hostId}:${chosen.id}`}
          layout="document"
          onSubmit={async (request) => {
            setCreateError(null);
            const scope = `${threadId ?? projectId ?? "new"}:${catalog.hostId}:${chosen.id}`;
            try {
              const requestId = requestIdFor(localStorage, scope);
              const result = await rpc.call("create", {
                request,
                requestId,
                expectedProviderId: chosen.id,
                expectedGroup: chosen.group,
                ...(threadId ? { sourceThreadId: threadId } : {}),
              });
              completeRequestId(localStorage, scope, requestId);
              navigate.toThread(result.threadId);
            } catch (cause) {
              const message =
                cause instanceof Error ? cause.message : String(cause);
              if (alive.current) setCreateError(message);
              throw new Error(serverText(copy[readUiLanguage()], message), {
                cause,
              });
            }
          }}
        />
        {createError !== null ? (
          <p className="mc-error" role="alert">
            {t.createFailed} {serverText(t, createError)}
          </p>
        ) : null}
      </section>
    );
  return (
    <section className="mc-root" lang={language} aria-label={t.panelLabel}>
      <header className="mc-header">
        <div>
          <h2>OXI Model Connections</h2>
          <p>
            <span className="mc-lead">{t.lead}</span>
            {showRepositoryLink ? (
              <>
                {" "}
                <a
                  className="mc-repository"
                  href="https://github.com/OXI-717/bb-plugins"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <Icon name="GithubLogo" className="mc-github" aria-hidden />
                  <span>{t.starOnGitHub}</span>
                  <Icon name="ExternalLink" className="mc-external" aria-hidden />
                </a>
              </>
            ) : null}
          </p>
        </div>
        <div className="mc-header-actions">
          <LanguageSwitch />
          <button
            type="button"
            className="mc-button mc-refresh"
            onClick={() => void refresh()}
            disabled={loading || busy}
            aria-label={t.refresh}
          >
            <Icon name="ArrowReloadHorizontal" className="mc-icon" />
          </button>
        </div>
      </header>
      {catalog && !threadId ? (
        <label className="mc-host">
          {t.machine}
          <select
            value={catalog.hostId}
            disabled={busy}
            onChange={(e) => setHostId(e.target.value)}
          >
            {catalog.hosts.map((h) => (
              <option key={h.id} value={h.id}>
                {h.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <input
        className="mc-search"
        aria-label={t.searchLabel}
        placeholder={t.searchPlaceholder}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {error ? (
        <p className="mc-error" role="alert">
          {t.errors[error]}
        </p>
      ) : null}
      {loading ? (
        <p className="mc-muted" role="status">
          {t.checking}
        </p>
      ) : null}
      {catalog && !catalog.poolAvailable ? (
        <p className="mc-muted">
          {catalog.poolTimedOut ? t.poolTimeoutNotice : t.poolUnavailableNotice}
        </p>
      ) : null}
      <div className="mc-list">
        {sections.map(([group, belongs]) => {
          const items = rows.filter(
            (row) =>
              belongs(row) &&
              row.selectable &&
              !row.hidden &&
              match(row),
          );
          return (
            <div className="mc-group" key={group}>
              <h3>
                {t.groups[group]}
                <span>{items.length}</span>
              </h3>
              {items.length ? (
                items.map(card)
              ) : (
                <p className="mc-empty">
                  {loading ? t.loading : t.noMatchingConnections}
                </p>
              )}
            </div>
          );
        })}
        {rows.some((r) => (!r.selectable || r.hidden) && match(r)) ? (
          <details className="mc-unavailable">
            <summary>
              {t.hiddenAndUnavailable} ·{" "}
              {
                rows.filter((r) => (!r.selectable || r.hidden) && match(r))
                  .length
              }
            </summary>
            {rows
              .filter((r) => (!r.selectable || r.hidden) && match(r))
              .map(card)}
          </details>
        ) : null}
      </div>
      {chosen && selection ? (
        <div className="mc-choice">
          <h3>{chosen.name}</h3>
          <ModelPicker
            value={selection}
            onChange={setSelection}
            allowProviderChange={false}
            routing={
              catalog?.environmentId
                ? { kind: "environment", environmentId: catalog.environmentId }
                : { kind: "host", hostId: catalog!.hostId }
            }
          />
          <p className="mc-muted">
            {canApply
              ? t.applyHint
              : inServerChat && !onServer
                ? t.childChatHint
                : t.otherEngineHint}
          </p>
          {onServer ? <p className="mc-muted">{t.serverHint}</p> : null}
          {extraTier && canApply ? (
            <p className="mc-muted">{t.speedModeHint}</p>
          ) : null}
          <div className="mc-actions">
            {canApply ? (
              <button
                type="button"
                className="mc-primary"
                disabled={
                  busy ||
                  loading ||
                  !selection.model ||
                  extraTier ||
                  !chosen.selectable ||
                  chosen.hidden
                }
                onClick={() => void apply()}
              >
                {busy ? t.saving : t.applyNextTurn}
              </button>
            ) : null}
            <button
              type="button"
              className={canApply ? "mc-button" : "mc-primary"}
              disabled={
                busy ||
                loading ||
                !selection.model ||
                !chosen.selectable ||
                chosen.hidden
              }
              onClick={() => {
                setCreateError(null);
                setCreating(true);
              }}
            >
              {threadId ? t.continueInNewThread : t.createThread}
            </button>
          </div>
        </div>
      ) : null}
      {notice ? (
        <p className="mc-notice" role="status">
          {t.notices[notice]}
        </p>
      ) : null}
    </section>
  );
}
function HeaderButton({ isCompactViewport }: PluginThreadHeaderActionProps) {
  const navigate = useBbNavigate();
  const [compact, buttonRef] = useCompactHeader(isCompactViewport);
  return (
    <button
      type="button"
      ref={buttonRef}
      className="mc-header-button"
      aria-label="OXI Model Connections"
      title={compact ? "OXI Model Connections" : undefined}
      onClick={() =>
        navigate.openThreadPanel({ actionId: "connections", title: "OXI Model Connections" })
      }
    >
      <Icon name="Layers" className="mc-icon" />
      {compact ? null : <span>OXI Model Connections</span>}
    </button>
  );
}
export default definePluginApp((app) => {
  app.composer.customize({
    id: "models",
    // An editor of a queued message has no choice of model of its own.
    scopes: ["thread", "new-thread"],
    actions: [{ id: "models", component: PickerButton }],
    experimental_popups: [
      {
        id: PICKER_POPUP,
        label: copy[readUiLanguage()].picker.open,
        component: ModelPopup,
      },
    ],
  });
  app.slots.experimental_threadHeaderAction({
    id: "models",
    title: "OXI Model Connections",
    component: HeaderButton,
  });
  app.slots.threadPanelAction({
    id: "connections",
    title: "OXI Model Connections",
    component: ({ threadId }: PluginThreadPanelProps) => (
      <ConnectionsPanel threadId={threadId} />
    ),
    run: ({ openPanel }) => {
      openPanel({ title: "OXI Model Connections" });
    },
  });
  app.slots.experimental_newThreadPanelAction({
    id: "connections",
    title: "OXI Model Connections",
    component: ({ projectId }) => <ConnectionsPanel projectId={projectId} />,
    run: ({ openPanel }) => {
      openPanel({ title: "OXI Model Connections" });
    },
  });
  app.slots.navPanel({
    id: "connections",
    path: "models",
    title: "OXI Model Connections",
    icon: "Layers",
    component: () => <ConnectionsPanel showRepositoryLink />,
  });
});
