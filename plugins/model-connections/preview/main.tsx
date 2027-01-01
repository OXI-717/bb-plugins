import { createRoot } from "react-dom/client";
import plugin from "../app";

// ?view=nav|thread|new|picker, ?state=loading|error|empty|server|signed-out|slow-pool,
// ?pool-delay=MS for the state shown in the picker, ?theme=dark
const params = new URLSearchParams(location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
const views: Record<string, React.ComponentType<Record<string, unknown>>> = {};
const slot = (name: string) => (options: { component: (typeof views)[string] }) => {
  views[name] = options.component;
};
(plugin as unknown as (app: unknown) => void)({
  composer: {
    customize: (options: { experimental_popups: { component: (typeof views)[string] }[] }) => {
      views.picker = options.experimental_popups[0]!.component;
    },
  },
  slots: {
    navPanel: slot("nav"),
    threadPanelAction: slot("thread"),
    experimental_newThreadPanelAction: slot("new"),
    experimental_threadHeaderAction: slot("header"),
  },
});
const View = views[params.get("view") ?? "thread"]!;
createRoot(document.getElementById("root")!).render(
  <View threadId="thread-example" projectId="project-example" />,
);
