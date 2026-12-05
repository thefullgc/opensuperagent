import type { Trigger } from "../types.js";

/** One already-processed input, reduced to what the recap needs. */
export interface EarlierInput {
  id: string;
  source: string;
  text: string;
}

/**
 * The live session already holds earlier turns, so this recap only exists as a
 * safety net for a resumed or compacted context. Keep it small: every run pays
 * for these tokens again, and the old 32k-character cap cost up to ~32k tokens
 * per run of already-seen material.
 */
export const RECAP_LIMITS = {
  /** Newest items considered before the character budget cuts in. */
  items: 30,
  /** Characters kept from one input before it is truncated. */
  itemChars: 400,
  /** Characters for the whole recap. */
  totalChars: 4000,
} as const;

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function clip(text: string, limit: number): string {
  const flat = oneLine(text);
  return flat.length <= limit ? flat : `${flat.slice(0, Math.max(0, limit - 1))}\u2026`;
}

/**
 * Render processed inputs oldest-first so the recap reads in order. The newest
 * entries win the budget: older ones are dropped once the total is exhausted,
 * which keeps the part closest to the new inputs.
 */
export function formatEarlierInputs(
  entries: readonly EarlierInput[],
  limits: { items: number; itemChars: number; totalChars: number } = RECAP_LIMITS,
): string {
  const kept: string[] = [];
  let used = 0;
  for (const entry of [...entries].slice(-limits.items).reverse()) {
    const line = `- earlier input ${entry.id} (${entry.source}): ${clip(entry.text, limits.itemChars)}`;
    if (used + line.length + 1 > limits.totalChars) continue;
    kept.push(line);
    used += line.length + 1;
  }
  return kept.reverse().join("\n");
}

/** Shape a stored trigger into the recap entry the worker loop builds. */
export function earlierInputFromTrigger(
  trigger: Trigger,
  text: string,
): EarlierInput {
  return { id: trigger.id, source: trigger.source, text };
}
