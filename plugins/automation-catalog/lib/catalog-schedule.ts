import cronstrue from "cronstrue/i18n.js";
import { copy, type Copy } from "../copy";
export function catalogSchedule(t: Copy, schedule: string | null): string {
  if (!schedule) return t.schedule.none;
  if (schedule === copy.ru.collected.oneOffSchedule) return t.collected.oneOffSchedule;
  const cron =
    /^(\S+\s+\S+\s+\S+\s+\S+\s+\S+)(?:\s+([A-Za-z_]+(?:\/[A-Za-z_+-]+)+|UTC))?$/.exec(
      schedule,
    );
  if (cron) {
    try {
      return (
        cronstrue.toString(cron[1], {
          use24HourTimeFormat: true,
          locale: t === copy.ru ? "ru" : "en",
          throwExceptionOnParseError: true,
        }) + (cron[2] ? ` · ${cron[2]}` : "")
      );
    } catch {}
  }
  if (
    /^\d{4}-\d{2}-\d{2}T/.test(schedule) &&
    Number.isFinite(Date.parse(schedule))
  )
    return t.schedule.once(new Date(schedule).toLocaleString(t.locale));
  const interval = /^Every (\d+) seconds$/.exec(schedule);
  if (interval) {
    const seconds = Number(interval[1]);
    if (seconds % 3600 === 0) return t.schedule.everyHours(seconds / 3600);
    if (seconds % 60 === 0) return t.schedule.everyMinutes(seconds / 60);
    return t.schedule.everySeconds(seconds);
  }
  const suffix = " (host timezone)";
  try {
    const value: unknown = JSON.parse(
      schedule.endsWith(suffix) ? schedule.slice(0, -suffix.length) : schedule,
    );
    const items: unknown[] = Array.isArray(value) ? value : [value];
    const labels = items.map((item) => {
      if (!item || typeof item !== "object") return null;
      if ("kind" in item && item.kind === "event" && !("value" in item))
        return t.schedule.event;
      if ("kind" in item && "value" in item && typeof item.value === "string") {
        const label =
          item.kind === "interval"
            ? t.schedule.every(item.value)
            : item.kind === "event" && item.value === "always-on"
              ? t.schedule.always
              : systemCalendar(t, item.value);
        return (
          label +
          ("timezone" in item &&
          typeof item.timezone === "string" &&
          !label.endsWith(item.timezone)
            ? ` (${item.timezone})`
            : "")
        );
      }
      if (
        !("Hour" in item) ||
        !("Minute" in item) ||
        typeof item.Hour !== "number" ||
        typeof item.Minute !== "number"
      )
        return null;
      if (
        !Number.isInteger(item.Hour) ||
        item.Hour < 0 ||
        item.Hour > 23 ||
        !Number.isInteger(item.Minute) ||
        item.Minute < 0 ||
        item.Minute > 59
      )
        return null;
      if (
        Object.keys(item).some(
          (key) => !["Hour", "Minute", "Day", "Weekday", "Month"].includes(key),
        )
      )
        return null;
      const parts: string[] = [];
      if ("Weekday" in item) {
        if (
          typeof item.Weekday !== "number" ||
          !Number.isInteger(item.Weekday) ||
          item.Weekday < 0 ||
          item.Weekday > 7
        )
          return null;
        parts.push(t.schedule.weekdays[item.Weekday]);
      }
      if ("Day" in item) {
        if (
          typeof item.Day !== "number" ||
          !Number.isInteger(item.Day) ||
          item.Day < 1 ||
          item.Day > 31
        )
          return null;
        parts.push(t.schedule.day(item.Day));
      }
      if ("Month" in item) {
        if (
          typeof item.Month !== "number" ||
          !Number.isInteger(item.Month) ||
          item.Month < 1 ||
          item.Month > 12
        )
          return null;
        parts.push(t.schedule.month(item.Month));
      }
      if (!parts.length) parts.push(t.schedule.daily);
      return t.schedule.at(parts.join(", "), `${String(item.Hour).padStart(2, "0")}:${String(item.Minute).padStart(2, "0")}`);
    });
    return labels.length && labels.every((label) => label !== null)
      ? labels.join("; ") + (schedule.endsWith(suffix) ? t.schedule.hostTimezone : "")
      : t.schedule.unreadable;
  } catch {
    return /^[\[{]/.test(schedule.trim())
      ? t.schedule.unreadable
      : schedule;
  }
}

function systemCalendar(t: Copy, value: string): string {
  const fullDaily = /^\*-\*-\* (\d{2}:\d{2})(?::00)?(?: (.+))?$/.exec(value);
  if (fullDaily) return `${t.schedule.at(t.schedule.daily, fullDaily[1])}${fullDaily[2] ? ` · ${fullDaily[2]}` : ""}`;
  const interval = /^\*:0\/(\d+)$/.exec(value);
  if (interval) return t.schedule.everyMinutes(interval[1]);
  const daily = /^(\d{2}(?:,\d{2})*):(\d{2})$/.exec(value);
  if (daily)
    return t.schedule.at(t.schedule.daily, daily[1]
      .split(",")
      .map((hour) => `${hour}:${daily[2]}`)
      .join(", "));
  const weekly =
    /^(Mon\.\.Fri|Mon|Tue|Wed|Thu|Fri|Sat|Sun) \*-\*-\* (\d{2}:\d{2})(?::00)?(.*)$/.exec(
      value,
    );
  if (!weekly) return value;
  const days = weekly[1] === "Mon..Fri" ? t.schedule.workdays
    : t.schedule.weekdays[["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(weekly[1])];
  return t.schedule.at(days, weekly[2] + weekly[3]);
}
