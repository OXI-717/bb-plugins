import type { Copy } from "../copy.js";

/**
 * The name of a registered action in the row action editor. The `title` of our
 * own registrations is always English, because BB prints it on the plugin page.
 */
export function actionName(registration: { key: string; title: string }, t: Copy): string {
  switch (registration.key) {
    case "oxi-thread-list/continue-header": return t.continue.label;
    case "oxi-thread-list/check-executor-admission": return t.admission.label;
    case "oxi-thread-list/restart-session": return t.restart.label;
    default: return registration.title;
  }
}
