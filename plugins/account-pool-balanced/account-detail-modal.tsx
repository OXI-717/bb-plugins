import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "./ui/components/ui/dialog";
import { Button } from "./ui/components/ui/button";
import { Icon } from "./ui/components/ui/icon";
import { cn } from "./ui/lib/utils";

export interface AccountModalTab {
  id: string;
  label: string;
  badge?: string | number | null;
  content: ReactNode;
}

function ModalTabPanel({
  id,
  labelledBy,
  selected,
  onMatch,
  children,
}: {
  id: string;
  labelledBy: string;
  selected: boolean;
  onMatch: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const onMatchRef = useRef(onMatch);
  onMatchRef.current = onMatch;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (selected) el.removeAttribute("hidden");
    else el.setAttribute("hidden", "until-found");
  }, [selected]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const handler = () => onMatchRef.current();
    el.addEventListener("beforematch", handler);
    return () => el.removeEventListener("beforematch", handler);
  }, []);

  return (
    <div
      ref={ref}
      id={id}
      role="tabpanel"
      aria-labelledby={labelledBy}
      tabIndex={selected ? 0 : -1}
      hidden={selected ? undefined : ("until-found" as unknown as boolean)}
      className="pool-tabpanel space-y-4"
    >
      {children}
    </div>
  );
}

export function AccountDetailModal({
  open,
  title,
  subtitle,
  badges,
  quickActions,
  alerts,
  tabs,
  initialTab,
  unsaved,
  onClose,
}: {
  open: boolean;
  title: string;
  subtitle?: string | null;
  badges?: ReactNode;
  quickActions?: ReactNode;
  alerts?: ReactNode;
  tabs: readonly AccountModalTab[];
  initialTab?: string;
  unsaved: boolean;
  onClose: () => void;
}) {
  const baseId = useId();
  const [activeTab, setActiveTab] = useState<string>(() => initialTab ?? tabs[0]?.id ?? "");
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  useEffect(() => {
    setActiveTab(initialTab ?? tabs[0]?.id ?? "");
  }, [initialTab, title]);

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (tabs.length < 2) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = tabs.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const target = tabs[nextIndex];
    if (!target) return;
    setActiveTab(target.id);
    tabRefs.current[target.id]?.focus();
  };

  const requestClose = () => {
    if (unsaved) return;
    onClose();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) requestClose();
      }}
    >
      <DialogContent
        hideCloseButton
        className="pool-modal-shell max-h-[90vh] w-[min(94vw,60rem)] max-w-4xl grid-rows-[auto_auto_minmax(0,1fr)_auto] gap-0 overflow-hidden p-0"
      >
        <header className="pool-modal-header">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <DialogTitle className="truncate text-base font-semibold text-foreground">
                {title}
              </DialogTitle>
              {subtitle ? (
                <p className="text-xs text-muted-foreground">{subtitle}</p>
              ) : null}
              {badges ? (
                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">{badges}</div>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {quickActions}
              <DialogClose
                aria-label="Закрыть"
                disabled={unsaved}
                className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md opacity-70 transition-opacity hover:bg-muted hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-35"
              >
                <Icon name="X" className="size-4" />
                <span className="sr-only">Закрыть</span>
              </DialogClose>
            </div>
          </div>
          {alerts ? <div className="mt-2 space-y-1.5">{alerts}</div> : null}
        </header>

        <div
          role="tablist"
          aria-label="Разделы аккаунта"
          className="pool-tablist"
        >
          {tabs.map((tab, index) => {
            const selected = tab.id === activeTab;
            const tabId = `${baseId}-tab-${tab.id}`;
            const panelId = `${baseId}-panel-${tab.id}`;
            return (
              <button
                key={tab.id}
                ref={(node) => {
                  tabRefs.current[tab.id] = node;
                }}
                id={tabId}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={panelId}
                tabIndex={selected ? 0 : -1}
                className={cn("pool-tab", selected && "pool-tab-active")}
                onClick={() => setActiveTab(tab.id)}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
              >
                <span>{tab.label}</span>
                {tab.badge !== undefined && tab.badge !== null && tab.badge !== "" ? (
                  <span className="pool-tab-badge">{tab.badge}</span>
                ) : null}
              </button>
            );
          })}
        </div>

        <div className="pool-modal-body pool-settings">
          {tabs.map((tab) => {
            const selected = tab.id === activeTab;
            const tabId = `${baseId}-tab-${tab.id}`;
            const panelId = `${baseId}-panel-${tab.id}`;
            return (
              <ModalTabPanel
                key={tab.id}
                id={panelId}
                labelledBy={tabId}
                selected={selected}
                onMatch={() => setActiveTab(tab.id)}
              >
                {tab.content}
              </ModalTabPanel>
            );
          })}
        </div>

        <footer className="pool-modal-footer">
          <div className="min-w-0 text-xs text-muted-foreground" role="status">
            {unsaved
              ? "Сохраните или отмените изменения перед закрытием."
              : "Изменения сохраняются автоматически по разделам."}
          </div>
          <Button type="button" size="sm" variant="outline" disabled={unsaved} onClick={requestClose}>
            Готово
          </Button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
