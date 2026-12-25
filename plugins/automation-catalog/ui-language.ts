// Interface language shared by all OXI plugins. The source is
// shared/ui-language.ts; plugins ship identical copies, and
// scripts/check-ui-language.mjs keeps them equal.
export type UiLanguage = 'ru' | 'en';

// One key for every plugin: a choice made in one of them applies to all. The
// event of the same name tells the other plugins in this tab; the browser
// itself sends `storage` to the other tabs only.
export const UI_LANGUAGE_KEY = 'oxi-ui-language';
// Where VPN Guard kept the choice before the common key existed.
const VPN_GUARD_KEY = 'vpn-guard-language';

// A choice the browser refused to store. It lives on the window, because every
// plugin has its own copy of this module, and holds until the page is closed.
type Tab = {oxiUnsavedUiLanguage?: UiLanguage};
const tab = globalThis as Tab;

/** The saved choice first, then the browser language: Russian for ru, English for the rest. */
export function readUiLanguage(): UiLanguage {
  const unsaved = tab.oxiUnsavedUiLanguage;
  if (unsaved) return unsaved;
  try {
    for (const key of [UI_LANGUAGE_KEY, VPN_GUARD_KEY]) {
      const saved = localStorage.getItem(key);
      if (saved === 'ru' || saved === 'en') return saved;
    }
  } catch { /* no access to storage: follow the browser */ }
  return /^ru(-|$)/i.test(navigator.language) ? 'ru' : 'en';
}

/** Remember an explicit choice. Never call this for a language taken from the browser. */
export function saveUiLanguage(language: UiLanguage): void {
  try {
    localStorage.setItem(UI_LANGUAGE_KEY, language);
    delete tab.oxiUnsavedUiLanguage;
  } catch {
    tab.oxiUnsavedUiLanguage = language;
  }
  window.dispatchEvent(new window.Event(UI_LANGUAGE_KEY));
}

/** Call back when the language may have changed: in this plugin, in another one or in another tab. */
export function subscribeUiLanguage(changed: () => void): () => void {
  window.addEventListener(UI_LANGUAGE_KEY, changed);
  window.addEventListener('storage', changed);
  return () => {
    window.removeEventListener(UI_LANGUAGE_KEY, changed);
    window.removeEventListener('storage', changed);
  };
}
