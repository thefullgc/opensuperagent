import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  RECAP_LIMITS,
  formatEarlierInputs,
  type EarlierInput,
} from "../src/worker/recap.js";

const entry = (id: string, text: string): EarlierInput => ({
  id,
  source: "console",
  text,
});

describe("worker recap", () => {
  it("renders nothing without processed inputs", () => {
    assert.equal(formatEarlierInputs([]), "");
  });

  it("keeps chronological order and one line per input", () => {
    const recap = formatEarlierInputs([
      entry("t1", "first\nrequest"),
      entry("t2", "second  request"),
    ]);
    assert.equal(
      recap,
      "- earlier input t1 (console): first request\n- earlier input t2 (console): second request",
    );
  });

  it("drops the oldest inputs once the total budget is spent", () => {
    const recap = formatEarlierInputs(
      [entry("old", "x".repeat(60)), entry("new", "y".repeat(60))],
      { items: 30, itemChars: 400, totalChars: 120 },
    );
    assert.match(recap, /earlier input new/);
    assert.doesNotMatch(recap, /earlier input old/);
    assert.ok(recap.length <= 120);
  });

  it("truncates one long input instead of spending the whole budget on it", () => {
    const recap = formatEarlierInputs([entry("t1", "z".repeat(1000))], {
      items: 30,
      itemChars: 100,
      totalChars: 4000,
    });
    assert.ok(recap.length < 160, `recap stayed short: ${recap.length}`);
    assert.match(recap, /\u2026$/);
  });

  it("stays inside the shipped budget", () => {
    const many = Array.from({ length: 50 }, (_, i) =>
      entry(`t${i}`, "w".repeat(1000)),
    );
    assert.ok(formatEarlierInputs(many).length <= RECAP_LIMITS.totalChars);
  });
});
