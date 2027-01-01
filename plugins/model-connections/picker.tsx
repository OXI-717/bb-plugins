import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  experimental_Icon as Icon,
  experimental_useProviders as useProviders,
  useComposer,
  useRpc,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import { Brand } from "./brand";
import type { catalogOutput, contract, pickerOutput } from "./contract";
import type { Copy } from "./copy";
import {
  EMPTY_ARRANGEMENT,
  groupProviders,
  isOutdated,
  matchesModel,
  matchesProvider,
  sameModel,
  stateOf,
  type Arrangement,
  type Check,
  type Favorite,
  type PickerModel,
  type PickerProvider,
} from "./picker-model";
import { useModels } from "./use-models";
import { useCopy, useUiLanguage } from "./use-copy";

export const PICKER_POPUP = "models";
// The list does not wait longer than this for the favorites: a slow server must not hold it.
const ARRANGE_WAIT_MS = 500;
const SEARCH_DELAY_MS = 250;
const TWO_PANES_PX = 560;
const MODELS_PER_PROVIDER = 20;

type Catalog = z.infer<typeof catalogOutput>;
type Kept = z.infer<typeof pickerOutput>;
type Problem = keyof Copy["picker"]["problems"];

/** The machine this composer sends to, as far as the composer knows it. */
export function placeOf({
  scope,
  selection,
}: Pick<PluginComposerApi, "scope" | "selection">): {
  threadId?: string;
  environmentId?: string;
  hostId?: string;
} {
  if (scope.kind === "thread") return { threadId: scope.threadId };
  const environment = selection?.environment;
  if (environment?.type === "reuse")
    return { environmentId: environment.environmentId };
  if (environment?.type === "host" && environment.hostId)
    return { hostId: environment.hostId };
  if (
    environment?.type === "provider" &&
    environment.machine?.type === "existing"
  )
    return { hostId: environment.machine.hostId };
  return {};
}

// On a phone BB only slides the sheet away and keeps its content, so every opening counts:
// a new one starts a new list instead of showing the state and the search of the last one.
const openings = new Map<string, number>();
const watchers = new Set<() => void>();
function countOpening(composerKey: string) {
  openings.set(composerKey, (openings.get(composerKey) ?? 0) + 1);
  for (const changed of watchers) changed();
}
function watchOpenings(changed: () => void) {
  watchers.add(changed);
  return () => void watchers.delete(changed);
}

export function PickerButton() {
  const composer = useComposer();
  const t = useCopy();
  return (
    <button
      type="button"
      className="mc-picker-button"
      aria-haspopup="dialog"
      aria-label={t.picker.open}
      title={t.picker.open}
      onClick={() => {
        if (composer.experimental_closePopup()) return;
        countOpening(composer.key);
        composer.experimental_openPopup(PICKER_POPUP);
      }}
    >
      <Icon name="Layers" className="mc-icon" />
      <span>{t.picker.button}</span>
    </button>
  );
}

/** What places the rows, and what the machine and the pool say about them. */
function useArrangement(
  place: ReturnType<typeof placeOf>,
  newChatProject: string | null,
) {
  const rpc = useRpc<typeof contract>();
  const [shown, setShown] = useState<Arrangement | null>(null);
  const [known, setKnown] = useState<Arrangement>(EMPTY_ARRANGEMENT);
  const [kept, setKept] = useState<Kept | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [check, setCheck] = useState<Check>("checking");
  const alive = useRef(true);
  const { threadId, environmentId, hostId: chosenHost } = place;

  const checkState = useCallback(
    async (host: string | null) => {
      setCheck("checking");
      try {
        const answer = await rpc.call(
          "catalog",
          threadId
            ? { threadId }
            : {
                ...(host ? { hostId: host } : {}),
                // A connection can belong to one project only.
                ...(newChatProject ? { projectId: newChatProject } : {}),
              },
        );
        if (!alive.current) return;
        setCatalog(answer);
        setCheck("ready");
        // Without the pool its answer names no group, so the last confirmed ones stay.
        if (answer.poolAvailable)
          setKnown((now) => ({
            ...now,
            groups: Object.fromEntries(
              answer.connections.map((row) => [row.id, row.group]),
            ),
          }));
      } catch {
        if (alive.current) setCheck("failed");
      }
    },
    [rpc, threadId, newChatProject],
  );
  useEffect(() => {
    alive.current = true;
    const timer = setTimeout(
      () => setShown((now) => now ?? EMPTY_ARRANGEMENT),
      ARRANGE_WAIT_MS,
    );
    void (async () => {
      let host = chosenHost ?? null;
      try {
        const kept = await rpc.call(
          "picker",
          threadId
            ? { threadId }
            : environmentId
              ? { environmentId }
              : chosenHost
                ? { hostId: chosenHost }
                : {},
        );
        if (!alive.current) return;
        host = kept.hostId;
        setKept(kept);
        setKnown(kept);
        setShown((now) => now ?? kept);
      } catch {
        if (!alive.current) return;
        setShown((now) => now ?? EMPTY_ARRANGEMENT);
      }
      await checkState(host);
    })();
    return () => {
      alive.current = false;
      clearTimeout(timer);
    };
  }, [rpc, threadId, environmentId, chosenHost, checkState]);

  const change = (next: (now: Arrangement) => Arrangement) => {
    setKnown(next);
    setShown((now) => next(now ?? EMPTY_ARRANGEMENT));
  };
  return {
    shown,
    known,
    kept,
    catalog,
    check,
    change,
    /** Only the stars follow at once: a removed favorite keeps its row until the next opening. */
    changeKnown: setKnown,
    rearrange: () => setShown(known),
    recheck: () => void checkState(kept?.hostId ?? chosenHost ?? null),
    async star(favorite: Favorite, starred: boolean) {
      await rpc.call("favorite", { favorite, starred });
    },
    async hide(host: string, providerId: string, hidden: boolean) {
      await rpc.call("visibility", { hostId: host, providerId, hidden });
    },
  };
}

export function ModelPopup() {
  const { key } = useComposer();
  const opening = useSyncExternalStore(
    watchOpenings,
    () => openings.get(key) ?? 0,
  );
  return <ModelList key={opening} />;
}

function ModelList() {
  const t = useCopy();
  const language = useUiLanguage();
  const composer = useComposer();
  // The popup belongs to the composer it was opened from; a choice in it must not restart the list.
  const [place] = useState(() => placeOf(composer));
  const [openedWith] = useState(() => composer.selection?.providerId ?? null);
  const directory = useProviders();
  const providers: readonly PickerProvider[] = directory.providers;
  const newChatProject =
    composer.scope.kind === "new-thread" ? composer.scope.projectId : null;
  const list = useArrangement(place, newChatProject);
  const { shown, known, catalog, check } = list;
  const hostId = list.kept?.hostId ?? catalog?.hostId ?? place.hostId ?? null;
  const environmentId =
    list.kept?.environmentId ??
    catalog?.environmentId ??
    place.environmentId;
  const projectId =
    composer.scope.kind === "new-thread"
      ? newChatProject
      : (list.kept?.projectId ?? catalog?.projectId);
  // Until the machine of this composer is known, its models would come from another one.
  const placed =
    hostId !== null || environmentId !== undefined || check === "failed";
  const models = useModels(
    environmentId
      ? { environmentId }
      : placed
        ? hostId
          ? { hostId, ...(projectId ? { projectId } : {}) }
          : projectId
            ? { projectId }
            : {}
        : null,
    hostId,
  );
  const [query, setQuery] = useState("");
  const [openedId, setOpenedId] = useState<string | null>(null);
  const [choosing, setChoosing] = useState<Favorite | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    setWide((root.current?.getBoundingClientRect().width ?? 0) >= TWO_PANES_PX);
  }, []);
  // On a touch screen the host would focus the search field and cover the list with the keyboard.
  const [touch] = useState(
    () => window.matchMedia?.("(pointer: coarse)").matches ?? false,
  );

  const byId = useMemo(
    () => new Map(providers.map((provider) => [provider.id, provider])),
    [providers],
  );
  const rows = useMemo(
    () => new Map(catalog?.connections.map((row) => [row.id, row])),
    [catalog],
  );
  const state = (provider: PickerProvider) =>
    stateOf(t, provider, rows.get(provider.id), check);
  const selection = composer.selection;
  // In a started chat only its own provider stays in it: BB continues with any other in a new one.
  const chatProvider = place.threadId
    ? (list.kept?.currentProviderId ?? catalog?.currentProviderId ?? openedWith)
    : null;
  const opensNewChat = (providerId: string) =>
    place.threadId !== undefined && providerId !== chatProvider;

  const searching = query.trim().length > 0;
  const arrangement = shown ?? EMPTY_ARRANGEMENT;
  const ready = shown !== null && directory.status === "ready";
  const paneId = openedId ?? (wide ? (selection?.providerId ?? null) : null);
  const pane = (paneId !== null && byId.get(paneId)) || null;
  const paneBlocked = pane ? state(pane).blocked : false;
  const { open: openModels, search: searchModels, stopSearch } = models;
  useEffect(() => {
    if (ready && placed && pane && !paneBlocked && !searching)
      openModels(pane.id);
  }, [ready, placed, pane, paneBlocked, searching, openModels]);

  const searchable = searching
    ? providers.filter(
        (provider) =>
          !arrangement.hidden.includes(provider.id) && !state(provider).blocked,
      )
    : [];
  const searchKey = searchable.map((provider) => provider.id).join("\n");
  useEffect(() => {
    if (!ready || !placed || !searchKey) return;
    const timer = setTimeout(
      () => searchModels(searchKey.split("\n")),
      SEARCH_DELAY_MS,
    );
    return () => clearTimeout(timer);
  }, [ready, placed, searchKey, searchModels]);
  const pending = searchable.filter((provider) => {
    const status = models.lists[provider.id]?.status;
    return status === undefined || status === "loading";
  }).length;

  const search = (next: string) => {
    setQuery(next);
    setProblem(null);
    if (!next.trim()) stopSearch();
    // Typing replaces the rows anyway, so this is the moment to use what is known by now.
    list.rearrange();
  };
  const show = (id: string | null) => {
    if (query) search("");
    setProblem(null);
    setOpenedId(id);
  };
  // On a phone one view replaces the other; without this the focus would be lost with it.
  const lastOpened = useRef<string | null>(null);
  useEffect(() => {
    if (wide || openedId === lastOpened.current) return;
    const target = openedId
      ? root.current?.querySelector<HTMLElement>(".mc-picker-back")
      : Array.from(
          root.current?.querySelectorAll<HTMLElement>("[data-provider]") ?? [],
        ).find((row) => row.dataset.provider === lastOpened.current);
    lastOpened.current = openedId;
    target?.focus();
  }, [openedId, wide]);

  async function choose(item: Favorite) {
    if (choosing) return;
    setChoosing(item);
    setProblem(null);
    try {
      const result = await composer.setSelection({
        providerId: item.providerId,
        model: item.model,
      });
      if (result.providerId === item.providerId && result.model === item.model)
        composer.experimental_closePopup();
      else setProblem("notChosen");
    } catch {
      setProblem("notChosen");
    } finally {
      setChoosing(null);
    }
  }
  const isFavorite = (item: Favorite) =>
    known.favorites.some((other) => sameModel(item, other));
  async function toggleStar(item: Favorite) {
    const starred = !isFavorite(item);
    const apply = (now: Arrangement, on: boolean): Arrangement => ({
      ...now,
      favorites: on
        ? [...now.favorites.filter((other) => !sameModel(item, other)), item]
        : now.favorites.filter((other) => !sameModel(item, other)),
    });
    // A new favorite gets its row at once. A removed one keeps it until the next opening,
    // so that nothing moves under the finger and a slip can be undone.
    const added = !arrangement.favorites.some((other) => sameModel(item, other));
    const update = added ? list.change : list.changeKnown;
    setProblem(null);
    update((now) => apply(now, starred));
    try {
      await list.star(item, starred);
    } catch {
      update((now) => apply(now, !starred));
      setProblem("notSaved");
    }
  }
  async function setHidden(provider: PickerProvider, hidden: boolean) {
    if (!hostId) return;
    const apply = (on: boolean) =>
      list.change((now) => ({
        ...now,
        hidden: [
          ...now.hidden.filter((id) => id !== provider.id),
          ...(on ? [provider.id] : []),
        ],
      }));
    setProblem(null);
    apply(hidden);
    if (hidden) setOpenedId(null);
    try {
      await list.hide(hostId, provider.id, hidden);
    } catch {
      apply(!hidden);
      setProblem("notSaved");
    }
  }

  const modelRow = (
    provider: PickerProvider,
    item: Favorite,
    { withProvider = false, route }: { withProvider?: boolean; route?: string },
  ) => {
    const { text, blocked } = state(provider);
    const current =
      selection?.providerId === item.providerId &&
      selection.model === item.model;
    const note = [
      withProvider ? provider.displayName : null,
      route,
      withProvider && blocked ? text : null,
      opensNewChat(provider.id) && !blocked ? t.picker.newChat : null,
    ].filter(Boolean);
    const starred = isFavorite(item);
    return (
      <li className="mc-pick" key={`${item.providerId}\n${item.model}`}>
        <button
          type="button"
          data-row=""
          className="mc-pick-main"
          disabled={blocked || choosing !== null}
          aria-current={current || undefined}
          onClick={() => void choose(item)}
        >
          {withProvider ? <BrandOf provider={provider} /> : null}
          <span className="mc-row-copy">
            <strong>{item.name}</strong>
            {note.length ? <small>{note.join(" · ")}</small> : null}
          </span>
          {current ? <Icon name="Check" className="mc-check" /> : null}
        </button>
        <button
          type="button"
          className="mc-star"
          aria-pressed={starred}
          aria-label={`${starred ? t.picker.unstar : t.picker.star} ${item.name}`}
          title={starred ? t.picker.unstar : t.picker.star}
          onClick={() => void toggleStar(item)}
        >
          <Star filled={starred} />
        </button>
      </li>
    );
  };
  const providerRow = (provider: PickerProvider) => {
    const hidden = arrangement.hidden.includes(provider.id);
    const { text, blocked } = state(provider);
    return (
      <li className="mc-pick" key={provider.id}>
        <button
          type="button"
          data-row=""
          data-provider={provider.id}
          className={`mc-pick-main ${blocked ? "mc-blocked" : ""}`}
          aria-current={(wide && !searching && paneId === provider.id) || undefined}
          onClick={() => show(provider.id)}
        >
          <BrandOf provider={provider} />
          <span className="mc-row-copy">
            <strong>{provider.displayName}</strong>
            <small title={text}>
              {hidden ? `${t.picker.hiddenMark} · ${text}` : text}
            </small>
          </span>
          {hidden ? null : (
            <Icon name="ChevronRight" className="mc-icon mc-open" />
          )}
        </button>
        {hidden ? (
          <button
            type="button"
            className="mc-button"
            aria-label={`${t.picker.restore} ${provider.displayName}`}
            disabled={!hostId}
            onClick={() => void setHidden(provider, false)}
          >
            {t.picker.restore}
          </button>
        ) : null}
      </li>
    );
  };
  const section = (title: string, content: ReactNode, count?: number) => (
    <section className="mc-picker-group" key={title} aria-label={title}>
      <h3>
        {title}
        {count === undefined ? null : <span>{count}</span>}
      </h3>
      <ul>{content}</ul>
    </section>
  );

  const favorites = arrangement.favorites.flatMap((item) => {
    const provider = byId.get(item.providerId);
    return provider && !arrangement.hidden.includes(provider.id)
      ? [{ item, provider }]
      : [];
  });
  const overview = () => {
    const hidden = providers.filter((p) => arrangement.hidden.includes(p.id));
    return (
      <>
        {favorites.length
          ? section(
              t.picker.groups.favorites,
              favorites.map(({ item, provider }) =>
                modelRow(provider, item, { withProvider: true }),
              ),
            )
          : null}
        {groupProviders(providers, arrangement).map(({ group, providers }) =>
          section(t.picker.groups[group], providers.map(providerRow), providers.length),
        )}
        {hidden.length ? (
          <details className="mc-unavailable">
            <summary>
              {t.picker.groups.hidden} · {hidden.length}
            </summary>
            <ul>{hidden.map(providerRow)}</ul>
          </details>
        ) : null}
      </>
    );
  };
  const results = () => {
    const starred = favorites.filter(({ item, provider }) =>
      matchesModel(provider, { model: item.model, displayName: item.name }, query),
    );
    const named = providers.filter((provider) => matchesProvider(provider, query));
    const found = models.answered.flatMap((id) => {
      const provider = searchable.find((candidate) => candidate.id === id);
      const answer = models.lists[id];
      if (!provider || answer?.status !== "ready") return [];
      const hits = answer.models.filter(
        (model) =>
          matchesModel(provider, model, query) &&
          !starred.some(({ item }) =>
            sameModel(item, { providerId: id, model: model.model }),
          ),
      );
      return hits.length ? [{ provider, hits }] : [];
    });
    if (!starred.length && !named.length && !found.length)
      return pending ? null : <p className="mc-empty">{t.picker.nothingFound}</p>;
    return (
      <>
        {starred.length
          ? section(
              t.picker.groups.favorites,
              starred.map(({ item, provider }) =>
                modelRow(provider, item, { withProvider: true }),
              ),
            )
          : null}
        {named.length
          ? section(t.picker.groups.providers, named.map(providerRow))
          : null}
        {found.map(({ provider, hits }) => (
          <section
            className="mc-picker-group"
            key={provider.id}
            aria-label={provider.displayName}
          >
            <ul>
              {hits.slice(0, MODELS_PER_PROVIDER).map((model) =>
                modelRow(provider, favoriteOf(provider, model), {
                  withProvider: true,
                  route: model.routeProviderLabel,
                }),
              )}
            </ul>
            {hits.length > MODELS_PER_PROVIDER ? (
              <p className="mc-empty">
                {t.picker.more(hits.length - MODELS_PER_PROVIDER)}
              </p>
            ) : null}
          </section>
        ))}
      </>
    );
  };
  const modelPane = (provider: PickerProvider) => {
    const { text, blocked } = state(provider);
    const hidden = arrangement.hidden.includes(provider.id);
    const answer = models.lists[provider.id];
    return (
      <>
        <div className="mc-pane-head">
          <button
            type="button"
            className="mc-button mc-picker-back"
            aria-label={t.picker.back}
            onClick={() => show(null)}
          >
            <Icon name="ChevronLeft" className="mc-icon" />
          </button>
          <div className="mc-row-copy">
            <h3>{provider.displayName}</h3>
            <small>{text}</small>
          </div>
          <button
            type="button"
            className="mc-button"
            aria-label={`${hidden ? t.picker.restore : t.hide} ${provider.displayName}`}
            title={hidden ? undefined : t.picker.hideHint}
            disabled={!hostId}
            onClick={() => void setHidden(provider, !hidden)}
          >
            {hidden ? t.picker.restore : t.hide}
          </button>
        </div>
        {blocked ? (
          <p className="mc-empty">{t.picker.blocked}</p>
        ) : (
          <>
            {opensNewChat(provider.id) ? (
              <p className="mc-new-chat">{t.picker.newChatHint}</p>
            ) : null}
            {answer?.status === "ready" ? (
              answer.models.length ? (
                <ul>
                  {answer.models.map((model) =>
                    modelRow(provider, favoriteOf(provider, model), {
                      route: model.routeProviderLabel,
                    }),
                  )}
                </ul>
              ) : (
                <p className="mc-empty">{t.picker.noModels}</p>
              )
            ) : answer?.status === "failed" ? (
              <div className="mc-empty" role="alert">
                <p>{loadProblem(t, answer.code)}</p>
                <button
                  type="button"
                  className="mc-button"
                  onClick={() => models.open(provider.id, true)}
                >
                  {t.picker.retry}
                </button>
              </div>
            ) : (
              <p className="mc-empty">{t.loading}</p>
            )}
          </>
        )}
      </>
    );
  };
  const footer = (): { text: string; action?: [string, () => void] } => {
    if (problem) return { text: t.picker.problems[problem] };
    if (choosing) return { text: t.picker.choosing(choosing.name) };
    if (searching && pending)
      return {
        text: t.picker.searching(searchable.length - pending, searchable.length),
      };
    if (ready && !searching && isOutdated(providers, arrangement, known))
      return {
        text: t.picker.newArrangement,
        action: [t.picker.rearrange, list.rearrange],
      };
    if (check === "checking") return { text: t.picker.checkingPool };
    if (check === "failed" || !catalog?.poolAvailable)
      return {
        text: check === "failed" ? t.picker.stateUnknown : t.picker.poolSilent,
        action: [t.picker.retry, list.recheck],
      };
    return { text: t.picker.checked };
  };
  const status = footer();

  const close = (
    <button
      type="button"
      className="mc-button mc-picker-close"
      aria-label={t.picker.close}
      onClick={() => composer.experimental_closePopup()}
    >
      <Icon name="X" className="mc-icon" />
    </button>
  );
  return (
    <div
      ref={root}
      className={`mc-picker ${wide ? "mc-two-panes" : ""}`}
      lang={language}
      data-view={searching ? "results" : pane ? "models" : "providers"}
      // Takes the focus of a press beside the buttons, so that Escape and the arrows still work.
      tabIndex={-1}
      // BB answers a press beside a button anywhere in the message field, and in its popup too,
      // by moving the focus to the text, which closes the list.
      onMouseDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        // BB itself closes the window above the field this way, but not the sheet on a phone.
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          composer.experimental_closePopup();
        } else moveFocus(event);
      }}
    >
      <div className="mc-picker-head">
        {touch ? close : null}
        <input
          className="mc-search"
          type="search"
          aria-label={t.picker.searchLabel}
          placeholder={t.picker.searchPlaceholder}
          value={query}
          onChange={(event) => search(event.target.value)}
        />
        {touch ? null : close}
      </div>
      <div className="mc-picker-body">
        <div className="mc-picker-list" aria-busy={!ready}>
          {directory.status === "error" ? (
            <p className="mc-error" role="alert">
              {t.errors.refreshFailed}
            </p>
          ) : !ready ? (
            <p className="mc-empty">{t.loading}</p>
          ) : searching ? (
            results()
          ) : (
            overview()
          )}
        </div>
        {ready && !searching && (pane || wide) ? (
          <div className="mc-picker-models">
            {pane ? modelPane(pane) : <p className="mc-empty">{t.picker.pickProvider}</p>}
          </div>
        ) : null}
      </div>
      <div className={`mc-picker-foot ${problem ? "mc-error" : ""}`}>
        <span role={problem ? "alert" : "status"}>{status.text}</span>
        {status.action ? (
          <button type="button" className="mc-button" onClick={status.action[1]}>
            {status.action[0]}
          </button>
        ) : null}
      </div>
    </div>
  );
}

const favoriteOf = (provider: PickerProvider, model: PickerModel): Favorite => ({
  providerId: provider.id,
  model: model.model,
  name: (model.displayName || model.model).slice(0, 200),
});

function loadProblem(t: Copy, code: string | null): string {
  if (code === "missing_executable") return t.details.notInstalled;
  if (code === "auth_required") return t.details.loginRequired;
  return t.picker.modelsFailed;
}

function BrandOf({ provider }: { provider: PickerProvider }) {
  return (
    <Brand
      id={provider.id}
      logoUrl={provider.logoUrl}
      icon={provider.icon?.glyph ?? "Bot"}
    />
  );
}

function Star({ filled }: { filled: boolean }) {
  return (
    <svg viewBox="0 0 24 24" className="mc-icon" aria-hidden="true">
      <path
        d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9-5.2-2.8-5.2 2.8 1-5.9L3.5 9.7l5.9-.8z"
        fill={filled ? "currentColor" : "none"}
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Up and down walk through the rows; everything else stays with the browser and BB. */
function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const rows = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>("[data-row]:not(:disabled)"),
  ).filter((row) => row.getClientRects().length > 0);
  if (!rows.length) return;
  const at = rows.indexOf(document.activeElement as HTMLElement);
  const next = event.key === "ArrowDown" ? at + 1 : at - 1;
  if (next >= rows.length || (at < 0 && event.key === "ArrowUp")) return;
  event.preventDefault();
  if (next < 0) event.currentTarget.querySelector("input")?.focus();
  else rows[next]!.focus();
}
