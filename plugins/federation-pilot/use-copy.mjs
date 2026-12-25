import {useSyncExternalStore} from 'react';
import {copy} from './copy.ts';
import {readUiLanguage, subscribeUiLanguage} from './ui-language.ts';

/** Current interface language; updates immediately when changed in any OXI plugin or tab. */
export function useUiLanguage() {
  return useSyncExternalStore(subscribeUiLanguage, readUiLanguage, readUiLanguage);
}

export const useCopy = () => copy[useUiLanguage()];
