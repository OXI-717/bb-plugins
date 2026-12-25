import { saveUiLanguage } from "./ui-language";
import { useCopy, useUiLanguage } from "./use-copy";

/** RU/EN. The choice is one for all OXI plugins. */
export function LanguageSwitch() {
  const t = useCopy();
  const language = useUiLanguage();
  return (
    <div role="group" aria-label={t.language} className="mc-languages">
      {(["ru", "en"] as const).map((value) => (
        <button
          key={value}
          type="button"
          className="mc-language"
          aria-pressed={language === value}
          onClick={() => saveUiLanguage(value)}
        >
          {value.toUpperCase()}
        </button>
      ))}
    </div>
  );
}
