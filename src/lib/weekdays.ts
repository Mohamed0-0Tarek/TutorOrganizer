import type { Dict } from "@/i18n";
import type { Weekday } from "@/domain/types";

const ORDER = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
] as const;

export function weekdayLabel(t: Dict, weekday: number): string {
  const key = ORDER[weekday] ?? "saturday";
  return t.settings.weekdays[key];
}

export function weekdayOptions(
  t: Dict,
  weekStartsOn: Weekday = 0,
): Array<{ value: number; label: string }> {
  return ORDER.map((_, offset) => {
    const day = (weekStartsOn + offset) % 7;
    return { value: day, label: weekdayLabel(t, day) };
  });
}
