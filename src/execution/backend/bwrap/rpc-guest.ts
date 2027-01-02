import { mcpSpec, type ParsedMcpArgs, type mcpCommand } from "../../../agent/mcp-command.js";
/**
 * Agent entry inside the long-lived bwrap child.
 * The API key is not in the environment, the spec, or any RPC payload.
 * Model calls go to the loopback forwarder, which splices to the host proxy.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { connect, createServer, type Socket } from "node:net";
import type { EventEmitter } from "node:events";
import type { CliToolInput, ToolDefinition, ToolsOptionEntry } from "@tomsun28/pizza";
import { submitResultCommand } from "../../../agent/commands.js";
import { skillGuide, agentCliGuard } from "../../../session/native-agent-tools.js";
import { TaggingStore, type EventAppendInput } from "../../../session/tagging-store.js";
import { validateToolArguments } from "../../../llm/tool-validation.js";
import { assertGuestSpec, type GuestSpec } from "./guest-spec.js";
import { RpcLink } from "./rpc-link.js";
import {
  GUEST_PROXY_PORT,
  ProtocolError,
  RpcCode,
  helloRequest,
  parsePromptModel,
  type PromptModel,
} from "../protocol.js";

type Pizza = typeof import("@tomsun28/pizza");

interface EventStoreLike {
  append(event: EventAppendInput): unknown;
  appendBatch?(events: EventAppendInput[]): unknown;
  query?(filter: Record<string, unknown>): { payload?: unknown; idempotency_key?: string; sequence: number }[];
  flush?(): Promise<void>;
  head_sequence?: number;
}

const SHELL_ENV: NodeJS.ProcessEnv = {
  PATH: "/usr/bin:/bin",
  LANG: "C.UTF-8",
  HOME: "/tmp",
  TMPDIR: "/tmp",
};

const shells = new Set<ChildProcess>();
let streamSeq = 0;
let activeRunId = "";
let aborted = false;
let yielded = false;
let llmCalls = 0;
let overBudget = false;
let busy = false;
let facade: Awaited<ReturnType<Pizza["createSessionFacade"]>>["facade"] | undefined;
let link: RpcLink | undefined;

function main(): void {
  const spec = assertGuestSpec(JSON.parse(readFileSync(required("OSA_SPEC"), "utf8")));
  const modelSock = required("OSA_MODEL_SOCK");
  const rpcSock = required("OSA_RPC_SOCK");
  const port = Number(process.env.OSA_MODEL_PORT || GUEST_PROXY_PORT);
  const forwarder = createServer((socket) => {
    const upstream = connect(modelSock);
    socket.pipe(upstream);
    upstream.pipe(socket);
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
  });
  forwarder.listen(port, "127.0.0.1", () => {
    void serve(spec, rpcSock).catch((error) => {
      console.error("[guest]", error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
  });
}

async function serve(spec: GuestSpec, rpcSock: string): Promise<void> {
  const socket = await connectRpc(rpcSock);
  link = new RpcLink(
    socket,
    {
      onRequest: (method, params) => onRequest(spec, method, params),
      onProtocolError: () => process.exit(1),
      onClose: () => {
        killShells();
        void facade?.disposeAsync().finally(() => process.exit(0));
      },
    },
    "g",
  );
  link.start();
  await link.request("hello", (helloRequest(spec.taskId).params), 10_000);
}

async function onRequest(spec: GuestSpec, method: string, params: unknown): Promise<unknown> {
  switch (method) {
    case "session.prompt":
      return acceptPrompt(spec, params);
    case "session.abort":
      aborted = true;
      facade?.abort();
      killShells();
      return { accepted: true };
    case "session.close":
      facade?.abort();
      killShells();
      await facade?.disposeAsync();
      setTimeout(() => process.exit(0), 30);
      return { accepted: true };
    default:
      throw new ProtocolError(RpcCode.methodNotFound, `unknown method ${method}`);
  }
}

function acceptPrompt(spec: GuestSpec, params: unknown): { accepted: true } {
  if (!params || typeof params !== "object") {
    throw new ProtocolError(RpcCode.invalidParams, "session.prompt params are invalid");
  }
  const record = params as Record<string, unknown>;
  if ("apiKey" in record || (record.model && typeof record.model === "object" && "apiKey" in record.model)) {
    throw new ProtocolError(RpcCode.invalidParams, "model must not contain apiKey");
  }
  if (typeof record.runId !== "string" || typeof record.text !== "string") {
    throw new ProtocolError(RpcCode.invalidParams, "session.prompt runId and text are required");
  }
  const model = parsePromptModel(record.model);
  if (busy) throw new ProtocolError(RpcCode.invalidRequest, "a prompt is already running");
  busy = true;
  const runId = record.runId;
  const text = record.text;
  void runPrompt(spec, runId, text, model)
    .catch((error) => {
      console.error("[guest]", error instanceof Error ? error.message : String(error));
    })
    .finally(() => {
      busy = false;
    });
  return { accepted: true };
}

async function runPrompt(
  spec: GuestSpec,
  runId: string,
  text: string,
  model: PromptModel,
): Promise<void> {
  aborted = false;
  yielded = false;
  llmCalls = 0;
  overBudget = false;
  activeRunId = runId;
  try {
    const session = await ensureFacade(spec, model);
    applyModel(session, model);
    session.tagging.beginRun(runId);
    const startSequence = session.events.head_sequence ?? 0;
    await session.facade.prompt(text);
    const messages = session.events.query?.({
      types: ["USER_MESSAGE"],
      session_id: spec.sessionId,
      after_sequence: startSequence,
    });
    if (
      messages?.length !== 1 ||
      messages[0]?.idempotency_key !== `run:${runId}` ||
      session.tagging.pendingRunId
    ) {
      throw new Error("Pizza Run has no unique durable submission receipt");
    }
    await session.events.flush?.();
    if (overBudget) throw new Error("Model call budget exceeded (40)");
    const payload = (session.lastMessageEnd(startSequence)?.payload ?? {}) as {
      stop_reason?: string;
      error_message?: string;
    };
    if (!yielded && !aborted && payload.stop_reason !== "stop" && payload.stop_reason !== "aborted") {
      throw new Error(payload.error_message || `Agent turn ended (${payload.stop_reason ?? "without a stop reason"})`);
    }
    await link?.request("session.finished", {
      runId,
      status: aborted ? "aborted" : "completed",
    });
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    try {
      await link?.request("session.finished", {
        runId,
        status: aborted ? "aborted" : "failed",
        error: message,
      });
    } catch {
      /* the host sees the socket close and fails the run */
    }
  }
}

interface GuestSession {
  facade: NonNullable<typeof facade>;
  tagging: TaggingStore;
  events: EventStoreLike;
  registry: ReturnType<Pizza["ModelRegistry"]["inMemory"]>;
  auth: ReturnType<Pizza["AuthStorage"]["inMemory"]>;
  lastMessageEnd(afterSequence: number): { payload?: unknown } | undefined;
}

let opening: Promise<GuestSession> | undefined;

function ensureFacade(spec: GuestSpec, model: PromptModel): Promise<GuestSession> {
  opening ??= openFacade(spec, model);
  return opening;
}

async function openFacade(spec: GuestSpec, model: PromptModel): Promise<GuestSession> {
  const pizza = await import("@tomsun28/pizza");
  mkdirSync(spec.agentDir, { recursive: true });
  const skills = pizza.loadSkillsFromDir({ dir: spec.skillsDir, source: "task" });
  const checkCli = agentCliGuard(spec.workspace, skills.skills, spec.allowShell);
  const auth = pizza.AuthStorage.inMemory();
  const registry = pizza.ModelRegistry.inMemory(auth);
  registry.registerProvider(model.provider, {
    baseUrl: model.baseUrl,
    apiKey: "unused",
    api: model.protocol === "anthropic" ? "anthropic-messages" : "openai-completions",
    models: [
      {
        id: model.model,
        name: model.model,
        reasoning: false,
        input: ["text"],
        contextWindow: 128000,
        maxTokens: model.maxTokens ?? 8192,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  });
  auth.setRuntimeApiKey(model.provider, "unused");
  const initial = registry.find(model.provider, model.model);
  if (!initial) throw new Error(`Model ${model.provider}/${model.model} unavailable`);
  const settings = pizza.SettingsManager.inMemory();
  settings.applyOverrides({ gitCommitCoAuthor: false });
  let activeFacade: GuestSession["facade"];
  const controlTools: ToolDefinition[] = [];
  const tools: ToolsOptionEntry[] = [
    ...(spec.tools as ToolsOptionEntry[]),
    ...(spec.allowShell ? ["shell" as const] : []),
    ...(spec.mcpServers?.length ? [pizza.defineCliCommand({
      ...mcpSpec(spec.mcpServers),
      async execute(toolCallId: string, params: ParsedMcpArgs) {
        if (!link || aborted || yielded) throw new Error("Run is no longer active");
        return await link.request("task.app", { runId: activeRunId, toolCallId, params }, 310_000) as
          Awaited<ReturnType<ReturnType<typeof mcpCommand>["execute"]>>;
      },
    })] : []),
    pizza.defineCliCommand(submitResultCommand({
      controls: {
        submitResult: async (input) => {
          if (aborted || input.runId !== activeRunId) {
            return { ok: false, reason: "run was aborted" };
          }
          const result = await link?.request("task.submit_result", input) as
            | { ok: true; deliveryId?: string }
            | { ok: false; reason: string }
            | undefined;
          if (result?.ok) {
            yielded = true;
            activeFacade?.abort();
          }
          return result ?? { ok: false, reason: "host did not answer submit_result" };
        },
      },
      taskId: spec.taskId,
      sessionId: spec.sessionId,
      runId: () => activeRunId,
    })),
  ];
  const created = await createSessionWithCleanup(pizza, {
    cwd: spec.workspace,
    agentDir: spec.agentDir,
    storagePath: spec.eventsPath,
    workspaceId: "opensuperagent",
    sessionId: spec.sessionId,
    authStorage: auth,
    modelRegistry: registry,
    settingsManager: settings,
    shell: spec.allowShell
      ? { operations: { exec: (command, workspace, options) => execShell(command, workspace, options) } }
      : undefined,
    resourceLoaderOptions: {
      systemPrompt: spec.systemPrompt + (spec.tools.includes("_skill") ? skillGuide(skills.skills) : ""),
      noExtensions: true,
      noBuiltinExtensions: true,
      noSkills: true,
      skillsOverride: () => skills,
      noBuiltinSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    },
    model: initial,
    thinkingLevel: "off",
    tools,
    customTools: controlTools,
    safeModeDefault: false,
    approvalUi: false,
    isMainAgent: false,
  });
  activeFacade = created.facade;
  facade = created.facade;
  const cli = created.facade.getToolDefinition("cli");
  if (!cli?.resolve) {
    await created.facade.disposeAsync();
    throw new Error("Pizza Agent CLI is unavailable");
  }
  const resolve = cli.resolve;
  const execute = cli.execute;
  cli.execute = (...args) => {
    const runId = activeRunId;
    const execution = Promise.resolve().then(async () => {
      args[2]?.throwIfAborted();
      if (runId !== activeRunId) throw new Error("Tool belongs to an earlier Run");
      if (aborted) throw new Error("Run is no longer active");
      const invalid = validateToolArguments(args[1], cli.parameters);
      if (invalid) throw new Error(`Invalid tool arguments: ${invalid}`);
      checkCli((args[1] as CliToolInput).command, resolve(args[1], args[0])?.command);
      const result = await execute(...args);
      if (llmCalls >= 40) {
        overBudget = true;
        created.facade.abort();
      }
      return result;
    });
    return execution;
  };
  const events = ((
    created.runtime as unknown as { rawStore?: EventStoreLike }
  ).rawStore ?? (created.runtime.store as unknown as EventStoreLike));
  const tagging = new TaggingStore({
    append: events.append.bind(events),
    appendBatch: events.appendBatch?.bind(events),
  });
  events.append = (event: EventAppendInput) => tagging.append(event);
  if (typeof events.appendBatch === "function") {
    events.appendBatch = (batch: EventAppendInput[]) => tagging.appendBatch(batch);
  }
  created.facade.subscribe((event) => {
    const payload = (event as { payload?: Record<string, unknown> }).payload ?? {};
    const kind = journalKind(event.type);
    if (!kind) return;
    if (event.type === "LLM_CALL_REQUESTED" && ++llmCalls > 40) {
      overBudget = true;
      queueMicrotask(() => created.facade.abort());
      return;
    }
    const summary = journalSummary(event.type, payload);
    const command = (payload.details as {command?:{name:string;args:unknown}}|undefined)?.command;
    const details = command?.name === "_skill" ? {command:{name:command.name,args:command.args}} : undefined;
    void link?.request("journal.emit", {
      scope: spec.taskId,
      kind,
      summary: summary.slice(0, 500),
      payload: { runId: activeRunId, tool: payload.tool_name, isError: payload.is_error, details },
    }).catch(() => undefined);
  });
  return {
    facade: created.facade,
    tagging,
    events,
    registry,
    auth,
    lastMessageEnd(afterSequence: number) {
      return events.query?.({
        after_sequence: afterSequence,
        session_id: spec.sessionId,
        types: ["AGENT_MESSAGE_END"],
        reverse: true,
        limit: 1,
      })?.[0];
    },
  };
}

function applyModel(session: GuestSession, model: PromptModel): void {
  session.registry.registerProvider(model.provider, {
    baseUrl: model.baseUrl,
    apiKey: "unused",
    api: model.protocol === "anthropic" ? "anthropic-messages" : "openai-completions",
    models: [
      {
        id: model.model,
        name: model.model,
        reasoning: false,
        input: ["text"],
        contextWindow: 128000,
        maxTokens: model.maxTokens ?? 8192,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  });
  session.auth.setRuntimeApiKey(model.provider, "unused");
  const found = session.registry.find(model.provider, model.model);
  if (!found) throw new Error(`Model ${model.provider}/${model.model} unavailable`);
  session.facade.setModel(found, "off");
}

function execShell(
  command: string,
  cwd: string,
  options: { onData: (data: Buffer) => void; signal?: AbortSignal; timeout?: number },
): Promise<{ exitCode: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["-c", command], {
      cwd,
      env: SHELL_ENV,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    shells.add(child);
    const streamId = `s${streamSeq += 1}`;
    let settled = false;
    const finish = (error?: Error, exitCode: number | null = null) => {
      if (settled) return;
      settled = true;
      shells.delete(child);
      link?.notify("shell.exit", { streamId, exitCode });
      if (error) reject(error);
      else resolve({ exitCode });
    };
    const forward = (chunk: Buffer) => {
      options.onData(chunk);
      link?.notify("shell.stdout", {
        runId: activeRunId,
        streamId,
        data: chunk.toString("base64"),
      });
    };
    child.stdout?.on("data", (chunk: Buffer) => forward(chunk));
    child.stderr?.on("data", (chunk: Buffer) => forward(chunk));
    child.once("error", (error) => finish(error));
    child.once("exit", (code) => finish(undefined, code));
    const kill = () => {
      if (typeof child.pid === "number") {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch {
          /* the process group is already gone */
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        /* already exited */
      }
    };
    if (options.timeout !== undefined && options.timeout > 0) {
      setTimeout(() => {
        kill();
        finish(new Error(`timeout:${options.timeout}`));
      }, options.timeout);
    }
    if (options.signal?.aborted) kill();
    else options.signal?.addEventListener("abort", () => {
      kill();
      finish(new Error("aborted"));
    }, { once: true });
  });
}

function killShells(): void {
  for (const child of shells) {
    if (typeof child.pid !== "number") continue;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already exited */
      }
    }
  }
  shells.clear();
}

function journalKind(type: string): string | undefined {
  switch (type) {
    case "AGENT_MESSAGE_END":
      return "assistant";
    case "TOOL_EXECUTION_START":
      return "tool";
    case "TOOL_EXECUTION_END":
      return "tool_result";
    case "AGENT_ERROR":
      return "error";
    default:
      return undefined;
  }
}

function journalSummary(type: string, payload: Record<string, unknown>): string {
  if (type === "AGENT_MESSAGE_END") return textOf(payload.content).slice(0, 240);
  if (type === "TOOL_EXECUTION_START") return String(payload.tool_name ?? "tool");
  if (type === "TOOL_EXECUTION_END") return String(payload.tool_name ?? "tool");
  if (type === "AGENT_ERROR") return String(payload.error ?? "agent error").slice(0, 240);
  return type;
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: string; text?: string } => !!part && part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n")
    .trim();
}

function isPizzaLockListener(listener: Function): boolean {
  const source = String(listener);
  if (["onSignal", "onExit"].includes(listener.name) && /release\(\)/.test(source)) return true;
  return listener.name === "release" && /process\.off\("exit", release\)/.test(source);
}

let sessionSetup: Promise<unknown> = Promise.resolve();

function createSessionWithCleanup(
  pizza: Pizza,
  options: Parameters<Pizza["createSessionFacade"]>[0],
) {
  const setup = sessionSetup.then(async () => {
    const processHooks: EventEmitter = process;
    const signals = ["exit", "SIGINT", "SIGTERM", "SIGHUP"] as const;
    const before = new Map(signals.map((signal) => [signal, new Set(processHooks.listeners(signal))]));
    const added = () =>
      signals.flatMap((signal) =>
        processHooks.listeners(signal)
          .filter((listener) => !before.get(signal)!.has(listener) && isPizzaLockListener(listener))
          .map((listener) => ({ signal, listener })),
      );
    try {
      const created = await pizza.createSessionFacade(options);
      const hooks = added();
      created.facade.addDisposer(() => {
        for (const { signal, listener } of hooks) {
          processHooks.removeListener(signal, listener as (...args: unknown[]) => void);
        }
      });
      return created;
    } catch (error) {
      for (const { signal, listener } of added()) {
        processHooks.removeListener(signal, listener as (...args: unknown[]) => void);
      }
      throw error;
    }
  });
  sessionSetup = setup.catch(() => undefined);
  return setup;
}

function connectRpc(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    let attempts = 0;
    const tryOnce = () => {
      const socket = connect(path);
      const fail = (error: Error) => {
        socket.destroy();
        attempts += 1;
        if (attempts >= 50) reject(error);
        else setTimeout(tryOnce, 100);
      };
      socket.once("connect", () => {
        socket.off("error", fail);
        resolve(socket);
      });
      socket.once("error", fail);
    };
    tryOnce();
  });
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
}

if (isEntryPoint()) main();
