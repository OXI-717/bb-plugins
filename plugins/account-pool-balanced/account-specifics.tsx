import type {ReactNode} from 'react';
import {useCopy} from './use-copy';

/** One thing that only this provider has: a title and its controls. The hint is seen while the block is folded. */
export interface AccountSpecific { title: string; hint?: string; content: ReactNode }

/** The single place of an account card for what the other providers do not have.
 * It looks the same and stands in the same place for every provider; without such things it is absent. */
export function AccountSpecifics({provider, items, open}: {provider: string; items: AccountSpecific[]; open?: boolean}) {
  const t = useCopy().specifics;
  if (items.length === 0) return null;
  return <details open={open ? true : undefined}>
    <summary>{t.summary(provider)} <span>{items.map(({title, hint}) => hint ? `${title}: ${hint}` : title).join(' · ')}</span></summary>
    <div className="space-y-3 pb-3">
      {items.map(({title, content}) => <div key={title} className="pool-settings-section">
        <h3 className="pool-settings-heading">{title}</h3>
        {content}
      </div>)}
    </div>
  </details>;
}
