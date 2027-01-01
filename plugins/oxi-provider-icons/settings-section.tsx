import { useMemo, useSyncExternalStore, type CSSProperties } from "react";
import { useSettings } from "@get-bb/plugin-sdk/app";
import { parseExtraIcons, problemText } from "./extra-icons.js";
import { createIcon } from "./icons.js";
import { markNames } from "./marks.js";
import { readUiLanguage, subscribeUiLanguage } from "./ui-language.js";

const copy = {
  en: {
    title: "Your extra icons",
    empty: "No extra icons yet.",
    pool: "through the pool",
    direct: "directly",
    problems: "These lines are skipped, the other icons work:",
    marks: "Ready marks",
    reload: "The model menu shows a change after you reload the page.",
  },
  ru: {
    title: "Ваши дополнительные значки",
    empty: "Дополнительных значков пока нет.",
    pool: "через пул",
    direct: "напрямую",
    problems: "Эти строки пропущены, остальные значки работают:",
    marks: "Готовые знаки",
    reload: "В меню моделей изменения видны после обновления страницы.",
  },
} as const;

const iconBox: CSSProperties = { display: "inline-flex", width: 20, height: 20, flexShrink: 0 };
const iconFill: CSSProperties = { display: "grid", width: "100%", height: "100%" };
const row: CSSProperties = { display: "flex", alignItems: "center", gap: 8, minWidth: 0 };
const list: CSSProperties = { display: "grid", gap: 6, margin: 0, padding: 0, listStyle: "none" };
const wrapList: CSSProperties = { ...row, flexWrap: "wrap", gap: 12, margin: 0, padding: 0, listStyle: "none" };
const muted: CSSProperties = { opacity: 0.7, margin: 0 };
const idText: CSSProperties = { overflowWrap: "anywhere" };

const readyMarks = markNames.map((name) => ({
  name,
  Icon: createIcon({ mark: { name }, pool: false }),
}));

function useUiLanguage() {
  return useSyncExternalStore(subscribeUiLanguage, readUiLanguage, readUiLanguage);
}

/** Shows what the saved list draws and which of its lines are wrong. */
export function ExtraIconsSection() {
  const language = useUiLanguage();
  const t = copy[language];
  const { values, isLoading } = useSettings();
  const saved = values?.extraIcons;
  const text = typeof saved === "string" ? saved : "";
  const { icons, problems } = useMemo(() => {
    const parsed = parseExtraIcons(text);
    return {
      problems: parsed.problems,
      icons: parsed.icons.map(({ providerId, ...spec }) => ({
        providerId,
        pool: spec.pool,
        Icon: createIcon(spec),
      })),
    };
  }, [text]);
  if (isLoading) return null;
  return (
    <div lang={language} style={{ display: "grid", gap: 12, fontSize: 14 }}>
      <strong>{t.title}</strong>
      {icons.length === 0 ? <p style={muted}>{t.empty}</p> : (
        <ul style={list}>
          {icons.map(({ providerId, pool, Icon }) => (
            <li key={providerId} style={row}>
              <span style={iconBox}><span style={iconFill}><Icon /></span></span>
              <span style={idText}>{providerId}</span>
              <span style={muted}>{pool ? t.pool : t.direct}</span>
            </li>
          ))}
        </ul>
      )}
      {problems.length > 0 ? (
        <div role="alert">
          <p style={{ margin: "0 0 6px" }}>{t.problems}</p>
          <ul style={list}>
            {problems.map((problem) => (
              <li key={problem.line}>{problemText(problem, language)}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <p style={muted}>{t.reload}</p>
      <strong>{t.marks}</strong>
      <ul style={wrapList}>
        {readyMarks.map(({ name, Icon }) => (
          <li key={name} style={row}>
            <span style={iconBox}><span style={iconFill}><Icon /></span></span>
            <span>@{name}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
