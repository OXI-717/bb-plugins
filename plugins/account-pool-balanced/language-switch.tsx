import {Button} from './ui/components/ui/button';
import {saveUiLanguage} from './ui-language';
import {useCopy, useUiLanguage} from './use-copy';

/** RU/EN. The choice is one for all OXI plugins. */
export function LanguageSwitch() {
  const t = useCopy(), language = useUiLanguage();
  return <div role="group" aria-label={t.language} className="flex shrink-0">
    {(['ru', 'en'] as const).map(value => <Button key={value} type="button" size="sm" variant="ghost" className="px-2"
      aria-pressed={language === value}
      onClick={() => saveUiLanguage(value)}>{value.toUpperCase()}</Button>)}
  </div>;
}
