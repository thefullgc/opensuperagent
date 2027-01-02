import { parseArgs } from "node:util";
import type { CliCommandDefinition } from "@tomsun28/pizza/sdk";
import type { Store } from "../storage/index.js";

export type ParsedMemoryArgs =
  | { action: "list"; namespace?: string }
  | { action: "read"; namespace: string; path: string }
  | { action: "write"; namespace: string; path: string; content: string }
  | { action: "history"; namespace: string; path: string };

function parseMemoryArgs(args: string[], heredoc?: string): ParsedMemoryArgs {
  const [sub, ...rest] = args;
  if (sub === "list") {
    const { values } = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: false,
      options: { namespace: { type: "string" } },
    });
    return { action: "list", namespace: values.namespace };
  }
  if (sub === "read" || sub === "history") {
    const { values } = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: false,
      options: {
        namespace: { type: "string" },
        path: { type: "string" },
      },
    });
    if (!values.namespace || !values.path) {
      throw new Error(`_memory ${sub} requires --namespace NS --path PATH`);
    }
    return { action: sub, namespace: values.namespace, path: values.path };
  }
  if (sub === "write") {
    const { values } = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: false,
      options: {
        namespace: { type: "string" },
        path: { type: "string" },
        content: { type: "string" },
      },
    });
    const content = heredoc ?? values.content;
    if (!values.namespace || !values.path || content === undefined) {
      throw new Error(
        "_memory write requires --namespace NS --path PATH and --content TEXT (or heredoc)",
      );
    }
    return {
      action: "write",
      namespace: values.namespace,
      path: values.path,
      content,
    };
  }
  throw new Error(
    "_memory requires subcommand 'list', 'read', 'write', or 'history'. Run `_memory --help`.",
  );
}

/**
 * Cross-session versioned Memory Store command (`_memory`).
 * Survives ephemeral sandbox destruction so agents retain team knowledge,
 * architecture notes, and operational discoveries across sessions.
 */
export function memoryCommand(input: {
  store: Store;
  taskId: string;
  agentId: string;
  allowedNamespaces: readonly string[];
  redact?: (text: string) => string;
}): CliCommandDefinition<ParsedMemoryArgs> {
  const allowed = new Set(input.allowedNamespaces);
  const MAX_CONTENT_BYTES = 200_000;
  return {
    name: "_memory",
    description:
      "Read and write persistent, versioned cross-session team memory.",
    help: [
      "_memory list [--namespace NS]",
      "_memory read --namespace NS --path notes/foo.md",
      "_memory write --namespace NS --path notes/foo.md <<'EOF'\n...\nEOF",
      "_memory history --namespace NS --path notes/foo.md",
      `Allowed namespaces: ${[...allowed].join(", ")}`,
    ].join("\n"),
    parseArguments: parseMemoryArgs,
    async execute(_toolCallId, params) {
      if (params.action === "list") {
        if (params.namespace !== undefined && (!params.namespace || !allowed.has(params.namespace))) {
          throw new Error(`Memory namespace not permitted: ${params.namespace || "(empty)"}`);
        }
        const entries = params.namespace
          ? input.store.memory.listLatest(params.namespace)
          : [...allowed].flatMap((ns) => input.store.memory.listLatest(ns));
        const summary = entries.map((e) => ({
          namespace: e.namespace,
          path: e.path,
          version: e.version,
          updatedBy: e.updatedBy,
          createdAt: e.createdAt,
        }));
        return {
          details: { result: summary },
          content: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
        };
      }

      if (!allowed.has(params.namespace)) {
        throw new Error(`Memory namespace not permitted: ${params.namespace}`);
      }
      if (
        !/^[a-zA-Z0-9._/-]{1,200}$/.test(params.path) ||
        params.path.startsWith("/") ||
        params.path.endsWith("/") ||
        params.path.split("/").some((seg) => !seg || seg === "." || seg === "..")
      ) {
        throw new Error(`Invalid memory path: ${params.path}`);
      }

      if (params.action === "read") {
        const entry = input.store.memory.getLatest(params.namespace, params.path);
        if (!entry) {
          return {
            details: { result: null },
            content: [{ type: "text", text: `Not found: ${params.namespace}/${params.path}` }],
          };
        }
        return {
          details: { result: entry },
          content: [
            {
              type: "text",
              text: `# ${entry.namespace}/${entry.path} (v${entry.version}, updated ${entry.createdAt})\n\n${entry.content}`,
            },
          ],
        };
      }

      if (params.action === "history") {
        const entries = input.store.memory.history(params.namespace, params.path, 10);
        return {
          details: { result: entries },
          content: [{ type: "text", text: JSON.stringify(entries, null, 2) }],
        };
      }

      if (Buffer.byteLength(params.content, "utf8") > MAX_CONTENT_BYTES) {
        throw new Error(`Memory content exceeds limit (${MAX_CONTENT_BYTES} bytes)`);
      }
      const safeContent = input.redact ? input.redact(params.content) : params.content;
      const saved = input.store.memory.put({
        namespace: params.namespace,
        path: params.path,
        content: safeContent,
        updatedBy: `${input.agentId}:${input.taskId}`,
      });
      return {
        details: { result: saved },
        content: [
          {
            type: "text",
            text: `Saved ${saved.namespace}/${saved.path} as v${saved.version}`,
          },
        ],
      };
    },
  };
}
