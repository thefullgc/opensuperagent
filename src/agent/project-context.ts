import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A Task works inside its own checkout, so a `PROJECT.md` at the root of that
 * workspace is the cheapest way to hand a new Task the context its predecessors
 * built up. Keep it small and stable: the text becomes part of the system
 * prompt, and every turn pays for it again.
 */
export const PROJECT_CONTEXT_LIMITS = {
  /** Checked in order; the first non-empty file wins. */
  files: ["PROJECT.md"],
  /** Characters kept from the file before it is truncated. */
  chars: 4000,
} as const;

export interface ProjectContext {
  /** File name relative to the workspace root, e.g. "PROJECT.md". */
  file: string;
  /** Trimmed text, cut to `limits.chars`. */
  text: string;
  truncated: boolean;
}

/**
 * Read the project brief for a Task workspace. Returns null when the workspace
 * has no such file, or when the file is empty, so callers can leave the prompt
 * untouched.
 */
export function readProjectContext(
  workspacePath: string,
  limits: { files: readonly string[]; chars: number } = PROJECT_CONTEXT_LIMITS,
): ProjectContext | null {
  if (!workspacePath) return null;
  for (const file of limits.files) {
    let raw: string;
    try {
      raw = readFileSync(join(workspacePath, file), "utf8");
    } catch {
      continue;
    }
    const text = raw.trim();
    if (!text) continue;
    const truncated = text.length > limits.chars;
    return {
      file,
      text: truncated ? text.slice(0, limits.chars) : text,
      truncated,
    };
  }
  return null;
}
