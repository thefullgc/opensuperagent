/**
 * Five-field cron in UTC: minute hour day-of-month month day-of-week.
 *
 * Each field accepts `*`, a number, `a-b`, `a-b/n`, or a comma list of those.
 * Day-of-week accepts 0 and 7 for Sunday. When day-of-month and day-of-week are
 * both restricted they must both match, which is predictable and avoids the
 * POSIX "either one counts" surprise.
 */
export interface CronExpression {
  readonly minutes: readonly number[];
  readonly hours: readonly number[];
  readonly daysOfMonth: readonly number[];
  readonly months: readonly number[];
  readonly daysOfWeek: readonly number[];
}

const FIELD_SPECS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day-of-month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day-of-week", min: 0, max: 7 },
] as const;

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export function parseCron(expression: string): CronExpression {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5)
    throw new Error(
      `cron needs five fields (minute hour day-of-month month day-of-week), got ${parts.length}: "${expression}"`,
    );
  const minutes = parseField(parts[0]!, FIELD_SPECS[0]);
  const hours = parseField(parts[1]!, FIELD_SPECS[1]);
  const daysOfMonth = parseField(parts[2]!, FIELD_SPECS[2]);
  const months = parseField(parts[3]!, FIELD_SPECS[3]);
  const daysOfWeek = [
    ...new Set(parseField(parts[4]!, FIELD_SPECS[4]).map((d) => (d === 7 ? 0 : d))),
  ].sort((a, b) => a - b);
  return { minutes, hours, daysOfMonth, months, daysOfWeek };
}

function parseField(
  text: string,
  spec: { name: string; min: number; max: number },
): number[] {
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const [rangeText, stepText, extra] = part.split("/");
    if (extra !== undefined || rangeText === undefined)
      throw new Error(`cron ${spec.name} field is not understood: "${part}"`);

    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1)
      throw new Error(`cron step must be a positive integer: "${part}"`);

    let start: number;
    let end: number;
    if (rangeText === "*") {
      start = spec.min;
      end = spec.max;
    } else if (rangeText.includes("-")) {
      const [from, to, extraRange] = rangeText.split("-");
      if (extraRange !== undefined) throw new Error(`cron range is not understood: "${part}"`);
      start = Number(from);
      end = Number(to);
    } else {
      start = Number(rangeText);
      end = stepText === undefined ? start : spec.max;
    }

    if (!Number.isInteger(start) || !Number.isInteger(end))
      throw new Error(`cron ${spec.name} field is not a number: "${part}"`);
    if (start < spec.min || end > spec.max || start > end)
      throw new Error(
        `cron ${spec.name} field is outside ${spec.min}-${spec.max}: "${part}"`,
      );
    for (let value = start; value <= end; value += step) values.add(value);
  }
  if (values.size === 0) throw new Error(`cron ${spec.name} field matches nothing: "${text}"`);
  return [...values].sort((a, b) => a - b);
}

/**
 * The most recent minute at or before `now` that the expression matches.
 * Returns null when nothing matches within five years.
 */
export function previousRunAt(cron: CronExpression, now: Date): Date | null {
  const current = new Date(Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS);
  const todayStart = Date.UTC(
    current.getUTCFullYear(),
    current.getUTCMonth(),
    current.getUTCDate(),
  );
  let dayStart = todayStart;
  const maxHour = current.getUTCHours();
  const maxMinute = current.getUTCMinutes();

  for (let back = 0; back < 366 * 5; back += 1) {
    const date = new Date(dayStart);
    if (dayMatches(cron, date)) {
      const isToday = dayStart === todayStart;
      const limitHour = isToday ? maxHour : 23;
      const hours = cron.hours.filter((hour) => hour <= limitHour);
      for (let i = hours.length - 1; i >= 0; i -= 1) {
        const hour = hours[i]!;
        const minutes = cron.minutes.filter(
          (minute) => !isToday || hour < maxHour || minute <= maxMinute,
        );
        if (minutes.length > 0)
          return new Date(dayStart + hour * HOUR_MS + minutes[minutes.length - 1]! * MINUTE_MS);
      }
    }
    dayStart -= DAY_MS;
  }
  return null;
}

function dayMatches(cron: CronExpression, date: Date): boolean {
  return (
    cron.months.includes(date.getUTCMonth() + 1) &&
    cron.daysOfMonth.includes(date.getUTCDate()) &&
    cron.daysOfWeek.includes(date.getUTCDay())
  );
}

/** First matching minute strictly after now, using the same day rules as previousRunAt. */
export function nextRunAt(cron: CronExpression, now: Date): Date | null {
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  for (let day = midnight; day < midnight + 366 * 5 * DAY_MS; day += DAY_MS) {
    if (!dayMatches(cron, new Date(day))) continue;
    for (const hour of cron.hours) {
      if (day + (hour + 1) * HOUR_MS <= now.getTime()) continue;
      for (const minute of cron.minutes) {
        const due = day + hour * HOUR_MS + minute * MINUTE_MS;
        if (due > now.getTime()) return new Date(due);
      }
    }
  }
  return null;
}
