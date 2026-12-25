// Interface language shared by all OXI plugins. The source is
// shared/ui-language.ts; plugins ship identical copies, and
// scripts/check-ui-language.mjs keeps them equal.
export type UiLanguage = 'ru' | 'en';

// One key for every plugin: a choice made in one of them applies to all.
export const UI_LANGUAGE_KEY = 'oxi-ui-language';
// Where VPN Guard kept the choice before the common key existed.
const VPN_GUARD_KEY = 'vpn-guard-language';

/** The saved choice first, then the browser language: Russian for ru, English for the rest. */
export function readUiLanguage(): UiLanguage {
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
  } catch { /* the choice still holds until the page is closed */ }
}
