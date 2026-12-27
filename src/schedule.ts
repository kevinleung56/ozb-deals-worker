/** Local-time helpers for quiet hours and scheduled digests. */
export const DEFAULT_TIMEZONE = "Australia/Sydney";

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  /** 0 = Sunday … 6 = Saturday */
  weekday: number;
  /** YYYY-MM-DD in the configured timezone */
  dateKey: string;
}

const WEEKDAYS: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const localPartsFormatters = new Map<string, Intl.DateTimeFormat>();

function localPartsFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = localPartsFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      weekday: "short",
    });
    localPartsFormatters.set(timeZone, formatter);
  }
  return formatter;
}

export function isValidTimeZone(value: string): boolean {
  try {
    localPartsFormatter(value).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function localParts(nowSeconds: number, timeZone: string): LocalParts {
  const parts = localPartsFormatter(timeZone).formatToParts(new Date(nowSeconds * 1000));
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "";
  const year = Number(get("year"));
  const month = Number(get("month"));
  const day = Number(get("day"));
  const hour = Number(get("hour")) % 24;
  const weekday = WEEKDAYS[get("weekday")] ?? new Date(nowSeconds * 1000).getUTCDay();
  return {
    year,
    month,
    day,
    hour,
    weekday,
    dateKey: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
  };
}

/** True inside the configured local quiet-hours window; start === end or null disables it. */
export function isQuietTime(
  nowSeconds: number,
  timeZone: string,
  startHour: number | null,
  endHour: number | null,
): boolean {
  if (startHour === null || endHour === null || startHour === endHour) return false;
  const { hour } = localParts(nowSeconds, timeZone);
  return startHour > endHour
    ? hour >= startHour || hour < endHour
    : hour >= startHour && hour < endHour;
}
