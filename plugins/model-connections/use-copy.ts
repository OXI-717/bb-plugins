import { useSyncExternalStore } from "react";
import { copy, type Copy } from "./copy";
import {
  readUiLanguage,
  subscribeUiLanguage,
  type UiLanguage,
} from "./ui-language";

/** The language of the interface; the component follows a change made anywhere. */
export function useUiLanguage(): UiLanguage {
  return useSyncExternalStore(
    subscribeUiLanguage,
    readUiLanguage,
    readUiLanguage,
  );
}

export const useCopy = (): Copy => copy[useUiLanguage()];
