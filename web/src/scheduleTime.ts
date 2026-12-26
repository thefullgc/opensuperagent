import { nextRunAt, parseCron } from "../../src/schedule/cron";

export type Timing = {
  mode: "daily" | "weekdays" | "weekly" | "custom";
  at: string;
  day: number;
  offset: number;
  cron: string;
};

const pad = (n: number) => String(n).padStart(2, "0");
export function offsetName(offset: number) {
  return (
    "UTC" +
    (offset < 0 ? "-" : "+") +
    pad(Math.floor(Math.abs(offset) / 60)) +
    ":" +
    pad(Math.abs(offset) % 60)
  );
}

export function toCron({ mode, at, offset, day, cron }: Timing) {
  if (mode === "custom") return cron.trim();
  const [hours, minutes] = at.split(":").map(Number);
  const utc = hours * 60 + minutes - offset;
  const shift = Math.floor(utc / 1440);
  const time = utc - shift * 1440;
  const days =
    mode === "weekly"
      ? (day + shift + 7) % 7
      : mode === "weekdays"
        ? 1 + shift + "-" + (5 + shift)
        : "*";
  return [time % 60, Math.floor(time / 60), "*", "*", days].join(" ");
}

// Recover only fixed daily/weekly patterns representable in the viewer's offset.
export function fromCron(cron: string, offset: number): Timing {
  const custom: Timing = { mode: "custom", at: "09:00", day: 1, offset, cron };
  const match = /^(\d+) (\d+) \* \* (\*|[0-6]|[0-2]-[4-6])$/.exec(cron);
  if (!match) return custom;
  const local = Number(match[2]) * 60 + Number(match[1]) + offset;
  const shift = Math.floor(local / 1440);
  const time = local - shift * 1440;
  const at = pad(Math.floor(time / 60)) + ":" + pad(time % 60);
  const days = match[3];
  const timing: Timing = {
    ...custom,
    at,
    mode: days === "*" ? "daily" : days.length === 1 ? "weekly" : "weekdays",
  };
  if (timing.mode === "weekly") timing.day = (Number(days) + shift + 7) % 7;
  return toCron(timing) === cron ? timing : custom;
}

export function upcoming(cron: string, now: Date) {
  try {
    const spec = parseCron(cron);
    const times: Date[] = [];
    for (let i = 0; i < 3; i++) {
      const next = nextRunAt(spec, now);
      if (!next) break;
      times.push(next);
      now = next;
    }
    return times;
  } catch {
    return [];
  }
}
