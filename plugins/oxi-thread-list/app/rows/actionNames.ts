/**
 * Names of our thread actions in the interface. The `title` of a registration
 * is English, because BB prints it on the plugin page.
 */
export const continueLabel = "Продолжить";
export const admissionLabel = "Проверить допуск исполнителя";
export const restartSessionLabel = "Перезапустить сессию";

const names: Readonly<Record<string, string>> = {
  "oxi-thread-list/continue-header": continueLabel,
  "oxi-thread-list/check-executor-admission": admissionLabel,
  "oxi-thread-list/restart-session": restartSessionLabel,
};

/** The name of a registered action in the row action editor. */
export const actionName = (registration: { key: string; title: string }) =>
  names[registration.key] ?? registration.title;
