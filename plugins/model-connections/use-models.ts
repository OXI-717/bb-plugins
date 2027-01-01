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

/** The models of a provider, asked for only when it is opened or searched, and once per list. */
export function useModels(place: Place | null) {
  const sdk = useSdk();
  const [lists, setLists] = useState<Readonly<Record<string, ModelList>>>({});
  // In the order of the answers, so that a later one is added below the results on screen.
  const [answered, setAnswered] = useState<readonly string[]>([]);
  const asked = useRef(new Set<string>());
  const waiting = useRef<string[]>([]);
  const running = useRef(0);
  const closed = useRef<AbortController | null>(null);
  const where = useRef(place);
  where.current = place;

  useEffect(() => {
    const controller = new AbortController();
    closed.current = controller;
    return () => controller.abort();
  }, []);

  const ask = useCallback(
    async (providerId: string) => {
      const signal = closed.current?.signal;
      if (!where.current || !signal || signal.aborted) return;
      running.current++;
      setLists((all) => ({ ...all, [providerId]: { status: "loading" } }));
      const request = {
        ...where.current,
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
      setLists((all) => ({ ...all, [providerId]: list }));
      if (list.status === "ready") 
        setAnswered((ids) => (ids.includes(providerId) ? ids : [...ids, providerId]));
      while (running.current < SEARCH_REQUESTS && waiting.current.length > 0)
        void ask(waiting.current.shift()!);
    },
    [sdk],
  );
  /** For a provider the user opened: it does not wait for the search. */
  const open = useCallback(
    (providerId: string, again = false) => {
      const place = waiting.current.indexOf(providerId);
      if (place >= 0) waiting.current.splice(place, 1);
      else if (asked.current.has(providerId) && !again) return;
      asked.current.add(providerId);
      void ask(providerId);
    },
    [ask],
  );
  const search = useCallback(
    (providerIds: readonly string[]) => {
      for (const id of providerIds)
        if (!asked.current.has(id)) {
          asked.current.add(id);
          waiting.current.push(id);
        }
      while (running.current < SEARCH_REQUESTS && waiting.current.length > 0)
        void ask(waiting.current.shift()!);
    },
    [ask],
  );
  /** A finished search leaves nothing behind that would still be asked for. */
  const stopSearch = useCallback(() => {
    for (const id of waiting.current.splice(0)) asked.current.delete(id);
  }, []);
  return { lists, answered, open, search, stopSearch };
}
