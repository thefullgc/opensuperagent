import { parseArgs } from "node:util";
import type { CliCommandDefinition } from "@tomsun28/pizza/sdk";
import type { RuntimeManager } from "../runtime/manager.js";
import type { Task } from "../types.js";

/**
 * Remote filesystem proxy commands (`_remote_read`, `_remote_write`, `_remote_edit`) for Tasks executing
 * on a remote `osa-worker` node where `/work` does not live on the Control Plane host.
 * Prefixed to avoid colliding with Pizza's reserved built-in command names (`_read`/`_write`/`_edit`).
 */
export function remoteFsCommands(input: {
  runtime: RuntimeManager;
  task: Task;
  allowedTools: readonly string[];
}): CliCommandDefinition<Record<string, unknown>>[] {
  const out: CliCommandDefinition<Record<string, unknown>>[] = [];

  if (input.allowedTools.includes("_read")) {
    out.push({
      name: "_remote_read",
      description: "Read a file from the remote sandbox workspace (/work).",
      help: "_remote_read <path> [--offset LINE] [--limit LINES]",
      parseArguments(args) {
        const { values, positionals } = parseArgs({
          args,
          strict: false,
          allowPositionals: true,
          options: {
            offset: { type: "string" },
            limit: { type: "string" },
            path: { type: "string" },
          },
        });
        const path = (values.path as string | undefined) ?? positionals[0];
        if (!path) throw new Error("_remote_read requires a file path");
        const offset = values.offset !== undefined ? Number(values.offset) : 1;
        const limit = values.limit !== undefined ? Number(values.limit) : 500;
        if (!Number.isFinite(offset) || offset < 1) {
          throw new Error("_remote_read --offset must be a positive integer");
        }
        if (!Number.isFinite(limit) || limit < 1) {
          throw new Error("_remote_read --limit must be a positive integer");
        }
        return {
          path,
          offset: Math.floor(offset),
          limit: Math.min(2000, Math.floor(limit)),
        };
      },
      async execute(_id, params) {
        const sbx = await input.runtime.ensureTaskSandbox(input.task);
        if (!sbx) throw new Error("Remote sandbox unavailable");
        const res = await input.runtime.remoteFs(sbx, "fs_read", params);
        const content = String((res as { content?: string }).content ?? "");
        return {
          details: { result: res },
          content: [{ type: "text", text: content }],
        };
      },
    });
  }

  if (input.allowedTools.includes("_write")) {
    out.push({
      name: "_remote_write",
      description: "Write a file in the remote sandbox workspace (/work).",
      help: "_remote_write <path> <<'EOF'\n...\nEOF",
      parseArguments(args, heredoc) {
        const { values, positionals } = parseArgs({
          args,
          strict: false,
          allowPositionals: true,
          options: {
            path: { type: "string" },
            content: { type: "string" },
          },
        });
        const pathFromFlag = values.path as string | undefined;
        const path = pathFromFlag ?? positionals[0];
        const positionalContent = pathFromFlag ? positionals.join(" ") : positionals.slice(1).join(" ");
        const content = heredoc ?? (values.content as string | undefined) ?? positionalContent;
        if (!path) throw new Error("_remote_write requires a file path");
        return { path, content };
      },
      async execute(_id, params) {
        const sbx = await input.runtime.ensureTaskSandbox(input.task);
        if (!sbx) throw new Error("Remote sandbox unavailable");
        const res = await input.runtime.remoteFs(sbx, "fs_write", params);
        return {
          details: { result: res },
          content: [{ type: "text", text: `Wrote ${String(params.path)} in remote sandbox` }],
        };
      },
    });
  }

  if (input.allowedTools.includes("_edit")) {
    out.push({
      name: "_remote_edit",
      description: "Edit a file in the remote sandbox workspace (/work) by replacing old text.",
      help: "_remote_edit <path> --old TEXT --new TEXT",
      parseArguments(args, heredoc) {
        const { values, positionals } = parseArgs({
          args,
          strict: false,
          allowPositionals: true,
          options: {
            path: { type: "string" },
            old: { type: "string" },
            new: { type: "string" },
          },
        });
        const path = (values.path as string | undefined) ?? positionals[0];
        const oldText = (values.old as string | undefined) ?? positionals[1];
        const newText = (values.new as string | undefined) ?? heredoc ?? positionals[2] ?? "";
        if (!path || !oldText) throw new Error("_remote_edit requires <path> --old TEXT --new TEXT");
        return { path, oldText, newText };
      },
      async execute(_id, params) {
        const sbx = await input.runtime.ensureTaskSandbox(input.task);
        if (!sbx) throw new Error("Remote sandbox unavailable");
        const res = await input.runtime.remoteFs(sbx, "fs_edit", params);
        return {
          details: { result: res },
          content: [{ type: "text", text: `Edited ${String(params.path)} in remote sandbox` }],
        };
      },
    });
  }

  return out;
}
