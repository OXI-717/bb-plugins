import { createRoot } from "react-dom/client";
import plugin from "../app";

// ?view=nav|thread|new, ?state=loading|error|empty|server|signed-out|slow-pool, ?theme=dark
const params = new URLSearchParams(location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
const views: Record<string, React.ComponentType<Record<string, unknown>>> = {};
const slot = (name: string) => (options: { component: (typeof views)[string] }) => {
  views[name] = options.component;
};
(plugin as unknown as (app: unknown) => void)({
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
