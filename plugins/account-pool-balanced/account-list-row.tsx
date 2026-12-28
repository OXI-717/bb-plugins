import { useId, type ReactNode } from "react";
import { quotaFailureText } from "./account-labels";
import type { QuotaFailure } from "./src/contracts";
import type { ResetBadge } from "./reset-credit-status";
import { ResourceRowDetailChevron } from "./ui/components/ui/resource/row";
import { cn } from "./ui/lib/utils";
import { useCopy } from "./use-copy";

export function SettingsBadge({ children }: { children: ReactNode }) {
  return (
    <span className="shrink-0 rounded-sm border border-border bg-muted/40 px-1.5 py-0.5 text-2xs leading-none text-subtle-foreground">
      {children}
    </span>
  );
}

export function ResetCreditBadge({ badge, id }: { badge: ResetBadge; id?: string }) {
  return <span id={id} className="pool-reset-badge" data-tone={badge.tone}>{badge.label}</span>;
}

export function AccountListRow({
  name,
  enabled,
  leading,
  badges,
  resetBadge,
  description,
  status,
  metrics,
  actions,
  onOpen,
  expanded,
  controls,
}: {
  name: string;
  enabled: boolean;
  leading?: ReactNode;
  badges: ReactNode;
  resetBadge?: ResetBadge | null;
  description?: ReactNode;
  status: ReactNode;
  metrics: ReactNode;
  actions: ReactNode;
  onOpen: () => void;
  expanded?: boolean;
  controls?: string;
}) {
  const resetId = useId();
  const t = useCopy().listRow;
  return (
    <div className="flex items-start gap-2 text-sm">
      {leading ?? <span aria-hidden="true" className="w-8 shrink-0" />}
      <div data-reset-tone={resetBadge?.tone} className={cn(
        "group relative -ml-2 flex min-w-0 flex-1 items-start gap-2 rounded-md pl-2 py-2.5 transition-colors hover:bg-state-hover focus-within:bg-state-hover",
      )}>
        <button
          type="button"
          className={cn("grid min-w-0 flex-1 grid-cols-1 items-center gap-y-1.5 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring", !enabled && "opacity-55")}
          aria-label={t.openAccount(name)}
          aria-describedby={resetBadge ? resetId : undefined}
          aria-expanded={expanded}
          aria-controls={controls}
          onClick={onOpen}
        >
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="w-full min-w-0 text-sm font-medium text-foreground [overflow-wrap:anywhere] pr-28 sm:w-auto sm:pr-0">
                {name}
              </span>
              {badges}
              {resetBadge && <ResetCreditBadge id={resetId} badge={resetBadge} />}
            </div>
            {description}
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-subtle-foreground/75">
              {status}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 sm:gap-1">
            {metrics}
          </div>
        </button>
        <div className="absolute right-0 top-1.5 flex items-center gap-2 sm:static">
        {actions}
        <button type="button" className="shrink-0 rounded-md px-1.5 py-1 text-xs hover:bg-muted" aria-label={expanded ? t.collapseCard(name) : t.openCard(name)} aria-expanded={expanded} aria-controls={controls} onClick={onOpen}>
          {expanded === undefined ? <ResourceRowDetailChevron /> : expanded ? t.collapse : t.details}
        </button>
        </div>
      </div>
    </div>
  );
}

export function QuotaEmpty({ state, failure }: { state: "error" | "no-data" | "pending" | "stale"; failure?: QuotaFailure }) {
  const t = useCopy();
  return <span className={cn("text-xs", state === "error" ? "text-destructive-text" : "text-muted-foreground")}>{t.listRow.quotaEmpty[state]}{state === "error" && failure ? `: ${quotaFailureText(failure, t)}` : ""}</span>;
}

export function AccountRowStatus({ label, dot }: { label: string; dot: string }) {
  return (
    <span className="inline-flex items-start gap-1.5">
      <span aria-hidden="true" className={cn("mt-[calc(0.5lh-3px)] size-1.5 shrink-0 rounded-full", dot)} />
      {label}
    </span>
  );
}
