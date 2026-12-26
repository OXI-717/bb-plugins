import type { UiLanguage } from "./ui-language.js";

const ru = {
  permanentThread: "Постоянный тред",
  saveOrReadFailed: "Не удалось сохранить или прочитать отметку. Повторите попытку.",
};

export type Copy = typeof ru;

const en: Copy = {
  permanentThread: "Permanent thread",
  saveOrReadFailed: "Could not save or read the flag. Please try again.",
};

export const copy: Record<UiLanguage, Copy> = { ru, en };
