import { it } from "node:test";
import assert from "node:assert/strict";
import {
  fromCron,
  toCron,
  upcoming,
  type Timing,
} from "../web/src/scheduleTime.js";

it("round trips local schedules across UTC midnight and week boundaries", () => {
  for (const offset of [-720, -210, 0, 345, 480, 840]) {
    for (const at of ["00:05", "09:00", "23:59"]) {
      for (const mode of ["weekdays", "daily", "weekly"] as const) {
        for (const day of [0, 1, 6]) {
          const value: Timing = { mode, at, offset, day, cron: "" };
          const result = fromCron(toCron(value), offset);
          assert.equal(result.mode, mode);
          assert.equal(result.at, at);
          if (mode === "weekly") assert.equal(result.day, day);
        }
      }
    }
  }
});

it("previews the next three local weekdays and preserves advanced expressions", () => {
  const now = new Date("2026-01-02T17:00:00Z");
  assert.deepEqual(
    upcoming("0 17 * * 0-4", now).map((d) => d.toISOString()),
    [
      "2026-01-04T17:00:00.000Z",
      "2026-01-05T17:00:00.000Z",
      "2026-01-06T17:00:00.000Z",
    ],
  );
  for (const cron of ["0 17 * * 1-5", "*/10 1,2 * * 0,6"]) {
    const timing = fromCron(cron, 480);
    assert.equal(timing.mode, "custom");
    assert.equal(toCron(timing), cron);
  }
  assert.deepEqual(upcoming("0 0 31 2 *", now), []);
  assert.deepEqual(upcoming("bad", now), []);
});
