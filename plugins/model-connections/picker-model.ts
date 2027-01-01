// What the model list beside the composer shows and in which order. No React here.
import { markOf, type Connection } from "./catalog";
import type { Copy, DetailCode } from "./copy";
import { connectionDetail } from "./server-text";

export type Group = Connection["group"];
export interface Favorite {
  providerId: string;
  model: string;
  name: string;
}
export interface PickerProvider {
  id: string;
  displayName: string;
  available: boolean;
  logoUrl: string | null;
  icon?: { glyph: string };
}
export interface PickerModel {
  model: string;
  displayName: string;
  routeProviderLabel?: string;
}
/**
 * What decides the place of a row. The list keeps the arrangement it was opened with: a late
 * answer changes the text of a row and offers a new arrangement, but never moves rows itself.
 */
export interface Arrangement {
  /** Null until the pool has confirmed once which connections it serves. */
  groups: Readonly<Record<string, Group>> | null;
  favorites: readonly Favorite[];
  hidden: readonly string[];
}
export const EMPTY_ARRANGEMENT: Arrangement = { groups: null, favorites: [], hidden: [] };
export type Check = "checking" | "ready" | "failed";

/** States that say nothing was found out. They are no reason to refuse a choice BB itself allows. */
const UNKNOWN = new Set(["needsCheck", "poolUnavailable", "poolTimeout", "threadRouteUnconfirmed"]);

export function stateOf(
  t: Copy,
  provider: PickerProvider,
  row: (Pick<Connection, "detail" | "selectable"> & { detailCode?: DetailCode }) | undefined,
  check: Check,
): { text: string; blocked: boolean } {
  if (row)
    return {
      text: connectionDetail(t, row),
      blocked: !row.selectable && !(row.detailCode && UNKNOWN.has(row.detailCode)),
    };
  // BB does not offer the provider at all, or not on this machine.
  if (!provider.available || check === "ready")
    return { text: t.details.connectionUnavailable, blocked: true };
  return {
    text: check === "checking" ? t.picker.checking : t.picker.unchecked,
    blocked: false,
  };
}

export const markFor = (provider: PickerProvider): string | null =>
  markOf(provider.id, provider.logoUrl, provider.icon?.glyph ?? "Bot");

export const sameModel = (
  a: { providerId: string; model: string },
  b: { providerId: string; model: string },
): boolean => a.providerId === b.providerId && a.model === b.model;

/** The groups of the list in their order. Without an answer of the pool there is one, with no claim. */
export function groupProviders<P extends PickerProvider>(
  providers: readonly P[],
  { groups, hidden }: Arrangement,
): { group: Group | "all"; providers: P[] }[] {
  const visible = providers.filter((p) => !hidden.includes(p.id));
  if (!groups) return visible.length ? [{ group: "all", providers: visible }] : [];
  return (["pool", "local"] as const)
    .map((group) => ({
      group,
      providers: visible.filter((p) => (groups[p.id] ?? "local") === group),
    }))
    .filter((section) => section.providers.length > 0);
}

/** Whether what is known by now would place the rows differently than they stand. */
export function isOutdated(
  providers: readonly PickerProvider[],
  shown: Arrangement,
  known: Arrangement,
): boolean {
  const place = (arrangement: Arrangement, id: string) =>
    arrangement.hidden.includes(id)
      ? "hidden"
      : arrangement.groups
        ? (arrangement.groups[id] ?? "local")
        : "all";
  return (
    providers.some((p) => place(shown, p.id) !== place(known, p.id)) ||
    known.favorites.some((item) => !shown.favorites.some((other) => sameModel(item, other)))
  );
}

const words = (query: string) => query.toLocaleLowerCase().split(/\s+/).filter(Boolean);

export const matchesProvider = (provider: PickerProvider, query: string): boolean => {
  const name = `${provider.displayName} ${provider.id}`.toLocaleLowerCase();
  return words(query).every((word) => name.includes(word));
};

/** Every word is in the model or its provider, and at least one of them in the model. */
export function matchesModel(
  provider: PickerProvider,
  model: { model: string; displayName: string; routeProviderLabel?: string },
  query: string,
): boolean {
  const own =
    `${model.displayName} ${model.model} ${model.routeProviderLabel ?? ""}`.toLocaleLowerCase();
  const all = `${provider.displayName} ${own}`.toLocaleLowerCase();
  const list = words(query);
  return list.every((word) => all.includes(word)) && list.some((word) => own.includes(word));
}
