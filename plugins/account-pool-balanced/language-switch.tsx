import {Button} from './ui/components/ui/button';
import {saveUiLanguage} from './ui-language';
import {useCopy, useUiLanguage} from './use-copy';

/** RU/EN. The choice is one for all OXI plugins. */
export function LanguageSwitch() {
  const t = useCopy(), language = useUiLanguage();
  return <div role="group" aria-label={t.language} className="ml-auto flex shrink-0">
    {(['ru', 'en'] as const).map(value => <Button key={value} type="button" size="sm" variant="ghost" className="px-2 max-sm:min-h-11 max-sm:min-w-11 pointer-coarse:min-h-11 aria-pressed:bg-accent aria-pressed:font-semibold aria-pressed:text-foreground"
      aria-pressed={language === value}
      onClick={() => saveUiLanguage(value)}>{value.toUpperCase()}</Button>)}
  </div>;
}
