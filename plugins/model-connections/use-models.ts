import { useCallback, useEffect, useRef, useState } from "react";
import { useSdk } from "@get-bb/plugin-sdk/app";
import type { PickerModel } from "./picker-model";

export type ModelList =
  | { status: "loading" }
  | { status: "ready"; models: PickerModel[] }
  | { status: "failed"; code: string | null };
type Place =
  | { environmentId: string }
  | { hostId: string; projectId?: string }
  | { projectId?: string };

// A search asks provider after provider: all at once would start every client on the machine.
const SEARCH_REQUESTS = 2;
const MODELS_TIMEOUT_MS = 30_000;

/**
 * The models of a provider, asked for only when it is opened or searched, and once per list.
 * BB caches the models of some providers by folder, so the first request of a chat with its own
 * folder can take many seconds, while the list of the machine is there at once. A search takes
 * that one; an opened provider shows it until the answer for this very place comes.
 */
export function useModels(place: Place | null, hostId: string | null) {
  const sdk = useSdk();
  const [lists, setLists] = useState<Readonly<Record<string, ModelList>>>({});
  // In the order of the answers, so that a later one is added below the results on screen.
  const [answered, setAnswered] = useState<readonly string[]>([]);
  const searched = useRef(new Set<string>());
  const opened = useRef(new Set<string>());
  const exact = useRef(new Set<string>());
  const waiting = useRef<string[]>([]);
  const running = useRef(0);
  const closed = useRef<AbortController | null>(null);
  const where = useRef({ place, hostId });
  where.current = { place, hostId };

  useEffect(() => {
    const controller = new AbortController();
    closed.current = controller;
    return () => controller.abort();
  }, []);

  const ask = useCallback(
    async (providerId: string, forSearch: boolean) => {
      const signal = closed.current?.signal;
      const { place, hostId } = where.current;
      if (!place || !signal || signal.aborted) return;
      running.current++;
      const filled = (list?: ModelList) =>
        list?.status === "ready" && list.models.length > 0;
      // Models that are there stay until an answer with a better list comes.
      const replace = (list: ModelList) =>
        setLists((all) =>
          list.status !== "ready" && filled(all[providerId])
            ? all
            : { ...all, [providerId]: list },
        );
      if (!forSearch || !opened.current.has(providerId))
        replace({ status: "loading" });
      const request = {
        ...(forSearch && hostId ? { hostId } : place),
        providerId,
        // The cached catalog that the BB picker reads too. BB knows this from 0.49 on, an older
        // one ignores it, and the types of the oldest supported SDK do not have it.
        preferCached: true,
        signal: AbortSignal.any([signal, AbortSignal.timeout(MODELS_TIMEOUT_MS)]),
      };
      const list = await sdk.providers
        .models(request)
        .then(
          (answer): ModelList =>
            answer.modelLoadError && answer.models.length === 0
              ? { status: "failed", code: answer.modelLoadError.code }
              : { status: "ready", models: answer.models },
          (): ModelList => ({ status: "failed", code: null }),
        );
      running.current--;
      if (signal.aborted) return;
      if (!forSearch && list.status === "ready") exact.current.add(providerId);
      // The models of the machine never cover the answer for the place. Without any models it says
      // nothing about a provider that is asked for the place too.
      const other = filled(list) ? exact.current : opened.current;
      if (!forSearch || !other.has(providerId)) replace(list);
      if (list.status === "ready")
        setAnswered((ids) => (ids.includes(providerId) ? ids : [...ids, providerId]));
      while (running.current < SEARCH_REQUESTS && waiting.current.length > 0)
        void ask(waiting.current.shift()!, true);
    },
    [sdk],
  );
  /** For a provider the user opened: it does not wait for the search. */
  const open = useCallback(
    (providerId: string, again = false) => {
      if (opened.current.has(providerId) && !again) return;
      opened.current.add(providerId);
      void ask(providerId, false);
      const { place, hostId } = where.current;
      const queued = waiting.current.indexOf(providerId);
      if (!hostId || !place || !("environmentId" in place)) return;
      if (searched.current.has(providerId) && queued < 0) return;
      if (queued >= 0) waiting.current.splice(queued, 1);
      searched.current.add(providerId);
      void ask(providerId, true);
    },
    [ask],
  );
  const search = useCallback(
    (providerIds: readonly string[]) => {
      for (const id of providerIds)
        if (!searched.current.has(id) && !exact.current.has(id)) {
          searched.current.add(id);
          waiting.current.push(id);
        }
      while (running.current < SEARCH_REQUESTS && waiting.current.length > 0)
        void ask(waiting.current.shift()!, true);
    },
    [ask],
  );
  /** A finished search leaves nothing behind that would still be asked for. */
  const stopSearch = useCallback(() => {
    for (const id of waiting.current.splice(0)) searched.current.delete(id);
  }, []);
  return { lists, answered, open, search, stopSearch };
}
