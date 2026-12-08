import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROJECT_CONTEXT_LIMITS,
  readProjectContext,
} from "../src/worker/project-context.js";

function workspace(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "osa-project-context-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("worker project context", () => {
  it("returns nothing when the workspace has no PROJECT.md", (t) => {
    assert.equal(readProjectContext(workspace(t)), null);
  });

  it("returns nothing for an empty file", (t) => {
    const dir = workspace(t);
    writeFileSync(join(dir, "PROJECT.md"), "   \n\n");
    assert.equal(readProjectContext(dir), null);
  });

  it("reads and trims the project brief", (t) => {
    const dir = workspace(t);
    writeFileSync(
      join(dir, "PROJECT.md"),
      "\n# Shop service\n\nRun `npm test` before committing.\n",
    );
    assert.deepEqual(readProjectContext(dir), {
      file: "PROJECT.md",
      text: "# Shop service\n\nRun `npm test` before committing.",
      truncated: false,
    });
  });

  it("truncates instead of spending the whole prompt budget", (t) => {
    const dir = workspace(t);
    writeFileSync(join(dir, "PROJECT.md"), "x".repeat(1000));
    const brief = readProjectContext(dir, {
      files: ["PROJECT.md"],
      chars: 100,
    });
    assert.equal(brief?.truncated, true);
    assert.equal(brief?.text.length, 100);
  });

  it("stays inside the shipped budget", (t) => {
    const dir = workspace(t);
    writeFileSync(join(dir, "PROJECT.md"), "y".repeat(10_000));
    const brief = readProjectContext(dir);
    assert.equal(brief?.text.length, PROJECT_CONTEXT_LIMITS.chars);
    assert.equal(brief?.truncated, true);
  });

  it("uses the first non-empty candidate", (t) => {
    const dir = workspace(t);
    writeFileSync(join(dir, "EMPTY.md"), "");
    writeFileSync(join(dir, "AGENTS.md"), "keep me");
    const brief = readProjectContext(dir, {
      files: ["EMPTY.md", "AGENTS.md"],
      chars: 4000,
    });
    assert.equal(brief?.file, "AGENTS.md");
    assert.equal(brief?.text, "keep me");
  });
});
