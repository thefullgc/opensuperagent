import { it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import { connect } from "node:net";
import { PassThrough } from "node:stream";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { DataPaths } from "../src/paths.js";
import type { Task } from "../src/types.js";
import { ModelProxy } from "../src/execution/backend/egress.js";
import {
  buildPromptModel,
  parsePromptModel,
  payloadHasSecret,
  ProtocolError,
  RpcCode,
} from "../src/execution/backend/protocol.js";
import { SandboxStartError } from "../src/execution/backend/types.js";
import { buildSessionArgv } from "../src/execution/backend/bwrap/session-args.js";
import { buildBwrapArgv } from "../src/execution/backend/bwrap/args.js";
import {
  BwrapBackend,
  sessionStaysInProcess,
  type ResolvedBwrap,
} from "../src/execution/backend/bwrap/backend.js";
import { SessionServer } from "../src/execution/backend/bwrap/rpc-host.js";
import { RpcLink } from "../src/execution/backend/bwrap/rpc-link.js";
import type { SpawnLike } from "../src/execution/backend/bwrap/cgroup.js";
import type { InProcessFacadeDeps } from "../src/execution/backend/inprocess.js";

const executable = { isFile: true, mode: 0o755, executable: true };

function shellOptions(overrides: Partial<ResolvedBwrap> = {}): ResolvedBwrap {
  return {
    path: "/usr/bin/bwrap",
    minVersion: "0.12.0",
    runner: "session",
    cgroup: false,
    memoryMax: "512M",
    cpuQuotaPercent: 50,
    pidsMax: 128,
    network: "deny",
    helloTimeoutMs: 400,
    abortGraceMs: 50,
    ...overrides,
  };
}

function hangingChild(): ChildProcess {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const status = new PassThrough();
  const emit = new EventEmitter();
  const child = emit as unknown as ChildProcess;
  child.stdout = stdout;
  child.stderr = stderr;
  child.stdio = [null, stdout, stderr, status];
  child.kill = () => {
    stdout.destroy();
    stderr.destroy();
    status.destroy();
    emit.emit("exit", null, "SIGKILL");
    return true;
  };
  return child;
}

function preflightSpawn(onSession: () => ChildProcess): SpawnLike {
  return (_file, args) => {
    if (args.includes("--disable-userns")) return onSession();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const emit = new EventEmitter();
    const child = emit as unknown as ChildProcess;
    child.stdout = stdout;
    child.stderr = stderr;
    child.stdio = [null, stdout, stderr, new PassThrough()];
    child.kill = () => true;
    setImmediate(() => {
      stdout.end(args[0] === "--version" ? "bubblewrap 0.12.0\n" : "");
      stderr.end();
      emit.emit("close", 0, null);
    });
    return child;
  };
}

it("keeps router and watchdog in-process and puts workers in the session child", () => {
  assert.equal(sessionStaysInProcess("router", "session"), true);
  assert.equal(sessionStaysInProcess("watchdog", "session"), true);
  assert.equal(sessionStaysInProcess("task_1", "session"), false);
  assert.equal(sessionStaysInProcess("task_1", "shell"), true);
});

it("puts --disable-userns only on the long-lived session argv", () => {
  const previous = process.env.OSA_ARGV_PROBE;
  process.env.OSA_ARGV_PROBE = "probe-value-not-in-argv";
  try {
    const argv = buildSessionArgv({
      bwrapPath: "/usr/bin/bwrap",
      workspace: "/real/workspace",
      sessionDir: "/real/session",
      skillsDir: "/real/skills",
      sockDir: "/real/run/sock",
      command: ["/usr/bin/node", "rpc-guest.js"],
    });
    assert.equal(argv.includes("--unshare-user"), true);
    assert.equal(argv.includes("--disable-userns"), true);
    assert.equal(argv.includes("--die-with-parent"), true);
    assert.equal(argv.includes("--new-session"), true);
    assert.equal(argv.includes("--unshare-pid"), true);
    assert.equal(argv.includes("--unshare-net"), true);
    assert.equal(argv.includes("--clearenv"), true);
    assert.equal(argv.includes("--share-net"), false);
    assert.equal(argv.includes("--not-a-security-boundary"), false);
    assert.equal(argv.includes("/sys"), false);
    assert.equal(argv.includes("/run/osa"), true);
    assert.equal(argv.includes("/session"), true);
    assert.equal(argv.includes("/skills"), true);
    assert.equal(argv.includes("probe-value-not-in-argv"), false);
    assert.equal(argv.includes("apiKey"), false);
    assert.deepEqual(argv.slice(-3), ["--", "/usr/bin/node", "rpc-guest.js"]);
    const phase1 = buildBwrapArgv({
      bwrapPath: "/usr/bin/bwrap",
      workspace: "/real/workspace",
      source: "cli",
      command: "true",
    });
    assert.equal(phase1.includes("--disable-userns"), false);
  } finally {
    if (previous === undefined) delete process.env.OSA_ARGV_PROBE;
    else process.env.OSA_ARGV_PROBE = previous;
  }
});

it("rejects an apiKey on session.prompt model and keeps it out of the payload", () => {
  assert.throws(
    () => parsePromptModel({
      provider: "stub",
      protocol: "openai-compatible",
      baseUrl: "https://127.0.0.1:18443/egress/stub",
      model: "m",
      apiKey: "sk-real-proxy-key",
    }),
    /apiKey/,
  );
  const model = buildPromptModel({
    provider: "stub",
    protocol: "openai-compatible",
    baseUrl: "https://127.0.0.1:18443/egress/stub/v1",
    model: "m",
    maxTokens: 32,
    apiKey: "sk-real-proxy-key",
  });
  assert.equal("apiKey" in model, false);
  const payload = {
    jsonrpc: "2.0",
    id: "h1",
    method: "session.prompt",
    params: { runId: "run_1", text: "hello", model },
  };
  assert.equal(payloadHasSecret(payload, "sk-real-proxy-key"), false);
  assert.equal(JSON.stringify(payload).includes("apiKey"), false);
  assert.equal(JSON.stringify(model).includes("sk-real-proxy-key"), false);
});

it("injects the provider key on the ModelProxy request and not on the RPC model", async () => {
  const seen: { authorization?: string; path?: string }[] = [];
  const stub = createServer((req: IncomingMessage, res: ServerResponse) => {
    seen.push({
      authorization: req.headers.authorization,
      path: req.url,
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", () => resolve()));
  const address = stub.address();
  if (!address || typeof address === "string") throw new Error("stub did not bind");
  const dir = mkdtempSync(join(tmpdir(), "osa-proxy-"));
  const proxy = await ModelProxy.start(dir);
  try {
    const secret = "sk-real-proxy-key";
    proxy.register({
      id: "stub",
      protocol: "openai-compatible",
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      apiKey: secret,
    });
    const model = buildPromptModel({
      provider: "stub",
      baseUrl: proxy.guestBaseUrl("stub"),
      model: "stub-model",
      apiKey: secret,
    });
    const rpc = {
      jsonrpc: "2.0",
      method: "session.prompt",
      params: { runId: "run_1", text: "hi", model },
    };
    assert.equal(payloadHasSecret(rpc, secret), false);
    assert.equal(JSON.stringify(rpc).includes("apiKey"), false);
    const response = await postJson(proxy.localBaseUrl("stub") + "/chat/completions", proxy.caPem, {
      authorization: "Bearer unused",
    }, "{}");
    assert.equal(response.status, 200);
    assert.equal(seen[0]?.authorization, `Bearer ${secret}`);
    assert.equal(seen[0]?.path, "/v1/chat/completions");
    const denied = await postJson(
      `https://127.0.0.1:${proxy.port}/egress/other/v1/chat/completions`,
      proxy.caPem,
      {},
      "{}",
    );
    assert.equal(denied.status, 403);
    assert.equal(denied.body.includes(secret), false);
  } finally {
    await proxy.close();
    await new Promise<void>((resolve) => stub.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

it("treats a wrong-version hello as SandboxStartError with no in-process retry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "osa-hello-version-"));
  const sock = join(dir, "rpc.sock");
  let fallback = 0;
  const fatal: string[] = [];
  const server = new SessionServer("task_s", {
    submitResult() {
      fallback += 1;
      return { ok: false, reason: "no" };
    },
    emitJournal() {},
    onFatal(reason) {
      fatal.push(reason);
    },
  });
  await server.listen(sock);
  const socket = connect(sock);
  const link = new RpcLink(socket, {
    onRequest: async () => ({ accepted: true }),
    onProtocolError() {},
  }, "g");
  link.start();
  const hello = server.waitForHello(2_000);
  const response = link.request("hello", {
    protocol: 2,
    backend: "bwrap",
    taskId: "task_s",
  });
  await assert.rejects(hello, (err: unknown) => {
    assert.ok(err instanceof SandboxStartError);
    assert.equal(err.taskId, "task_s");
    assert.match(err.reason, /protocol version 2/);
    return true;
  });
  await assert.rejects(response, (err: unknown) => {
    assert.ok(err instanceof ProtocolError);
    assert.equal(err.rpcCode, RpcCode.protocolMismatch);
    return true;
  });
  assert.equal(fallback, 0);
  assert.ok(fatal.length > 0);
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

it("fails a bad JSON line closed and does not keep the run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "osa-hello-json-"));
  const sock = join(dir, "rpc.sock");
  const fatal: string[] = [];
  const server = new SessionServer("task_s", {
    submitResult() {
      throw new Error("submit should not run");
    },
    emitJournal() {},
    onFatal(reason) {
      fatal.push(reason);
    },
  });
  await server.listen(sock);
  const socket = connect(sock);
  const link = new RpcLink(socket, {
    onRequest: async () => ({ accepted: true }),
    onProtocolError() {},
  }, "g");
  link.start();
  await link.request("hello", { protocol: 1, backend: "bwrap", taskId: "task_s" });
  await server.waitForHello(1_000);
  socket.write("{not-json\n");
  await eventually(() => fatal.some((reason) => /invalid json/i.test(reason)));
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

it("rejects task.submit_result for a run after session.abort", async () => {
  const dir = mkdtempSync(join(tmpdir(), "osa-hello-abort-"));
  const sock = join(dir, "rpc.sock");
  let submits = 0;
  const server = new SessionServer("task_s", {
    submitResult() {
      submits += 1;
      return { ok: true };
    },
    emitJournal() {},
    onFatal() {},
  });
  await server.listen(sock);
  const socket = connect(sock);
  const link = new RpcLink(socket, {
    onRequest: async () => ({ accepted: true }),
    onProtocolError() {},
  }, "g");
  link.start();
  await link.request("hello", { protocol: 1, backend: "bwrap", taskId: "task_s" });
  await server.waitForHello(1_000);
  server.markAborted("run_1");
  await assert.rejects(
    link.request("task.submit_result", {
      runId: "run_1",
      taskId: "task_s",
      sessionId: "sess",
      toolCallId: "call_1",
      outcome: "completed",
      notice: "n",
      summary: "s",
    }),
    (err: unknown) => {
      assert.ok(err instanceof ProtocolError);
      assert.equal(err.rpcCode, RpcCode.cancelled);
      return true;
    },
  );
  await assert.rejects(
    link.request("router.tool", { name: "stop_task" }),
    /router\.tool/,
  );
  assert.equal(submits, 0);
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

it("turns a hello timeout into SandboxStartError and does not open an in-process facade", async () => {
  const root = mkdtempSync(join(tmpdir(), "osa-hello-timeout-"));
  const workspace = join(root, "work");
  mkdirSync(workspace);
  mkdirSync(join(root, "sessions", "task_s", "main"), { recursive: true });
  let inProcess = 0;
  const backend = new BwrapBackend(shellOptions(), {
    platform: "linux",
    stat: () => executable,
    spawn: preflightSpawn(() => hangingChild()),
  });
  const task = {
    id: "task_s",
    workspacePath: workspace,
    definition: {
      id: "w",
      description: "d",
      systemPrompt: "system",
      model: "m",
      tools: ["_read", "_write", "_edit", "_skill"],
      cli: { allowShell: false },
      skills: [],
    },
  } as unknown as Task;
  backend.bindFacadeDeps({
    store: { tasks: { get: () => task } },
    paths: new DataPaths(root),
    routerTools: {},
    workerControls: { submitResult() { throw new Error("submit"); } },
    events: { emit() { return {}; } },
    resolveModel() {
      inProcess += 1;
      throw new Error("in-process facade");
    },
    redact: (message: string) => message,
  } as unknown as InProcessFacadeDeps);
  try {
    await backend.preflight({ required: true });
    await assert.rejects(
      () => backend.facadeFactory()({
        session: {
          id: "sess",
          owner: "task_s",
          eventsPath: join(root, "sessions", "task_s", "main", "events.sqlite"),
          createdAt: new Date().toISOString(),
        },
        cwd: workspace,
        systemPrompt: "system",
      }),
      (err: unknown) => {
        assert.ok(err instanceof SandboxStartError);
        assert.equal(err.code, "SANDBOX_START");
        assert.equal(err.rpcCode, 1001);
        assert.equal(err.taskId, "task_s");
        assert.match(err.reason, /hello timed out/);
        return true;
      },
    );
    assert.equal(inProcess, 0);
  } finally {
    await backend.close();
    rmSync(root, { recursive: true, force: true });
  }
});

function postJson(
  url: string,
  ca: string,
  headers: Record<string, string>,
  body: string,
): Promise<{ status: number; body: string }> {
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: "POST",
        ca,
        headers: { "content-type": "application/json", ...headers },
        rejectUnauthorized: true,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString("utf8"),
        }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

async function eventually(predicate: () => boolean, timeout = 2_000): Promise<void> {
  const until = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > until) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

it("only forwards app commands for a live sandbox run, without guest-supplied grants",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"osa-app-rpc-"));
  const sock=join(dir,"rpc.sock");
  let calls=0;
  const server=new SessionServer("task_s",{
    submitResult(){return {ok:true}},emitJournal(){},onFatal(){},
    async appTool(input){
      calls++;
      assert.deepEqual(input.params,{action:"list",server:"notes"});
      assert.ok(!("allowedServerIds" in input));
      return {ok:true};
    }
  });
  await server.listen(sock);
  const link=new RpcLink(connect(sock),{onRequest:async()=>({}),onProtocolError(){}},"g");
  link.start();
  try{
    await link.request("hello",{protocol:1,backend:"bwrap",taskId:"task_s"});
    const input={runId:"active",toolCallId:"call",params:{action:"list",server:"notes"},allowedServerIds:["other"]};
    await assert.rejects(link.request("task.app",input),/not active/);
    const done=server.expectFinish("active").catch(()=>{});
    assert.deepEqual(await link.request("task.app",input),{ok:true});
    server.markAborted("active");
    await assert.rejects(link.request("task.app",input),/not active/);
    assert.equal(calls,1);
    server.cancelFinish("active",new Error("done"));
    await done;
  }finally{link.close();server.close();rmSync(dir,{recursive:true,force:true})}
});
