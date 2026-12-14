import {
  definePluginApp,
  type PluginThreadListProps,
} from "@get-bb/plugin-sdk/app";
import { CompactViewportOverrideProvider } from "@/components/ui/hooks/use-compact-viewport";
import { TooltipProvider } from "@/components/ui/tooltip";
import { conductorHeaderAction } from "./app/conductors/ConductorHeaderAction.js";
import { ConductorsSync } from "./app/conductors/ConductorsSync.js";
import { PreferencesSync } from "./app/preferences/PreferencesSync.js";
import { ProjectList } from "./app/list/ProjectList.js";
import { useSidebarThreadReveal } from "./app/list/useSidebarThreadReveal.js";
import { admissionCheck, AdmissionReport } from "./app/rows/admissionCheck.js";
import { continueHeaderAction } from "./app/rows/continueThreadAction.js";
import { moveThreadAction } from "./app/rows/moveThreadAction.js";
import { restartSessionAction, RestartSessionDialog } from "./app/rows/restartSessionAction.js";
import { ThreadSelectionProvider } from "./app/selection/threadSelection.js";

function ThreadList({
  activeThreadId,
  isCompactViewport,
  onNavigate,
}: PluginThreadListProps) {
  useSidebarThreadReveal();
  return (
    <CompactViewportOverrideProvider isCompactViewport={isCompactViewport}>
      <TooltipProvider>
        <PreferencesSync />
        <ConductorsSync />
        <ThreadSelectionProvider activeThreadId={activeThreadId}>
          <ProjectList
            activeThreadId={activeThreadId}
            onProjectSelect={onNavigate}
          />
        </ThreadSelectionProvider>
      </TooltipProvider>
    </CompactViewportOverrideProvider>
  );
}

/**
 * The thread header component slot. bb still collects and renders it, but
 * newer SDK typings only describe button-style header actions, so register it
 * only where the host provides it.
 */
type HeaderActionSlot = {
  experimental_threadHeaderAction?: (
    registration: typeof conductorHeaderAction,
  ) => void;
};

export default definePluginApp((app) => {
  app.slots.experimental_threadList({
    id: "thread-list",
    title: "Projects and machines",
    description:
      "Projects first, optional machine groups inside each project; children stay under their parent.",
    component: ThreadList,
  });
  app.slots.experimental_threadAction(moveThreadAction);
  app.slots.experimental_threadAction(continueHeaderAction);
  app.slots.experimental_threadAction(admissionCheck);
  app.slots.experimental_threadAction(restartSessionAction);
  app.slots.experimental_appOverlay({ id: "executor-admission", component: AdmissionReport });
  app.slots.experimental_appOverlay({ id: "restart-session", component: RestartSessionDialog });
  (app.slots as HeaderActionSlot).experimental_threadHeaderAction?.(
    conductorHeaderAction,
  );
});
