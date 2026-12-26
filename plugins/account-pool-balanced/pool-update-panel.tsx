import type {ReactNode} from 'react';
import {version} from './package.json';
import {useCopy} from './use-copy';

/** BB updates the plugin itself. Sessions keep running, so nothing has to be paused here. */
export function PoolUpdatePanel() {
  const t = useCopy().updatePanel;
  return <section aria-label={t.title} className="space-y-1 rounded-lg border border-border p-4">
    <h2 className="text-sm font-medium">{t.title}</h2>
    <p className="text-xs text-muted-foreground">{t.version(version)}</p>
    <p className="text-xs text-muted-foreground">{t.beforeCommand}<code className="break-words">bb plugin update account-pool-balanced</code>{t.afterCommand}</p>
  </section>;
}

function PoolDisclosure({title, children}: {title: string; children: ReactNode}) {
  return (
    <details className="rounded-lg border border-border px-4">
      <summary className="cursor-pointer py-2.5 text-sm font-medium">
        {title}
      </summary>
      {children}
    </details>
  );
}

export function PoolSelectedAccounts({accounts}: {
  accounts: ReadonlyArray<{ provider: string; account: string }>;
}) {
  const t = useCopy().updatePanel;
  return (
    <PoolDisclosure title={t.selectedAccounts}>
      <section aria-label={t.selectedAccounts} className="space-y-3 border-t border-border py-3">
        <p className="text-xs text-subtle-foreground">{t.selectedAccountsHelp}</p>
        <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {accounts.map(({provider, account}) => (
            <div key={provider} className="min-w-0 rounded-md border border-border px-3 py-2">
              <dt className="text-xs text-subtle-foreground">{provider}</dt>
              <dd className="m-0 break-words text-sm font-medium">{account}</dd>
            </div>
          ))}
        </dl>
      </section>
    </PoolDisclosure>
  );
}

export function PoolTechnicalDetails({children}: {children: ReactNode}) {
  const t = useCopy().updatePanel;
  return (
    <PoolDisclosure title={t.technicalDetails}>
      <p className="break-words pb-3 text-xs text-muted-foreground">{children}</p>
    </PoolDisclosure>
  );
}
