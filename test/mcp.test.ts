import { pizzaHarness, submitResultCall } from "./helpers/pizza.js";
import { ApiServer } from "../src/api/server.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { mcpCommand } from "../src/worker/mcp-command.js";
import { PolicyDeniedError } from "../src/runtime/hooks.js";
import { temporaryApp, httpServer, jsonBody, eventually } from "./helpers/harness.js";

const STDIO_SERVER_SCRIPT = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture-stdio", version: "1.0.0" } }
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          { name: "echo", description: "Echo input", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
          { name: "secret_admin", description: "Blocked by allowlist", inputSchema: { type: "object" } }
        ]
      }
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/call") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [{ type: "text", text: "echo:" + (msg.params?.arguments?.text ?? "") + "|env:" + (process.env.FIXTURE_TAG ?? "") }]
      }
    }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } }) + "\\n");
});
`;

describe("Phase 2 native MCP integration", () => {
  it("connects to stdio MCP servers, enforces allowedTools and Worker scope, honors PolicyGate, and supports idempotent _mcp CLI calls", async () => {
    const h = temporaryApp();
    await h.api.start();
    try {
      const serverScript = join(h.dir, "mcp-stdio-fixture.mjs");
      writeFileSync(serverScript, STDIO_SERVER_SCRIPT);

      const put = await fetch(`${h.api.url}/api/mcp/servers/fixture_stdio`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Fixture Stdio MCP",
          transport: "stdio",
          enabled: true,
          command: process.execPath,
          args: [serverScript],
          env: { FIXTURE_TAG: "secret-tag-1234" },
          allowedTools: ["echo"],
        }),
      });
      assert.equal(put.status, 200);

      // Probe via REST API
      const probeRes = await fetch(
        `${h.api.url}/api/mcp/servers/fixture_stdio/test`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        },
      );
      assert.equal(probeRes.status, 200);
      const probe = (await probeRes.json()) as {
        ok: boolean;
        tools: { name: string }[];
      };
      assert.equal(probe.ok, true);
      assert.deepEqual(
        probe.tools.map((t) => t.name),
        ["echo"],
        "allowedTools must filter out secret_admin",
      );

      // Worker CLI `_mcp` command execution + idempotency
      const session = h.app.sessions.ensureSession("task_mcp_test");
      const cmd = mcpCommand({
        mcp: h.app.mcp,
        store: h.app.store,
        taskId: "task_mcp_test",
        actorId: "owner",
        sessionId: session.id,
        runId: () => "run_mcp_1",
        allowedServerIds: ["fixture_stdio"],
      });

      const listParams = cmd.parseArguments!(["list"]);
      const listRes = await cmd.execute("call-list-1", listParams);
      assert.ok(JSON.stringify(listRes.details).includes("echo"));

      const callParams = cmd.parseArguments!([
        "call",
        "--server",
        "fixture_stdio",
        "--tool",
        "echo",
        "--json",
        '{"text":"hello"}',
      ]);
      const callRes = await cmd.execute("call-echo-1", callParams);
      assert.ok(
        JSON.stringify(callRes.details).includes("echo:hello|env:secret-tag-1234"),
      );

      // Replay with same toolCallId returns cached tool_actions result.
      const replayRes = await cmd.execute("call-echo-1", callParams);
      assert.deepEqual(replayRes.details, callRes.details);

      // Tool outside allowlist is rejected.
      await assert.rejects(
        () =>
          h.app.mcp.callTool({
            serverId: "fixture_stdio",
            toolName: "secret_admin",
            args: {},
            allowedServerIds: ["fixture_stdio"],
          }),
        /allowlist/,
      );

      // Server outside Worker's allowedServerIds is rejected.
      await assert.rejects(
        () =>
          h.app.mcp.callTool({
            serverId: "fixture_stdio",
            toolName: "echo",
            args: {},
            allowedServerIds: ["other_server"],
          }),
        /not permitted/,
      );

      // PolicyGate hook can block calls cleanly (extensibility seam for approvals/RBAC).
      h.app.hooks.policy = {
        evaluate: () => ({
          decision: "require_approval",
          reason: "needs owner approval",
        }),
      };
      await assert.rejects(
        () =>
          h.app.mcp.callTool({
            serverId: "fixture_stdio",
            toolName: "echo",
            args: { text: "blocked" },
            allowedServerIds: ["fixture_stdio"],
            taskId: "task_mcp_test",
          }),
        (err) => err instanceof PolicyDeniedError && err.decision.decision === "require_approval",
      );
      assert.ok(
        h.app.events
          .list("task_mcp_test")
          .some((e) => e.kind === "audit" && e.summary.includes("approval_required")),
      );
    } finally {
      await h.close();
    }
  });

  it("connects to Streamable HTTP MCP servers supporting JSON and SSE responses plus Mcp-Session-Id", async () => {
    let seenSessionHeader: string | null = null;
    const remote = await httpServer(async (req, res) => {
      const body = await jsonBody(req);
      if (req.headers["mcp-session-id"]) {
        seenSessionHeader = String(req.headers["mcp-session-id"]);
      }
      if (body.method === "initialize") {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Mcp-Session-Id": "sess-42",
        });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2025-03-26", capabilities: {} },
          }),
        );
        return;
      }
      if (body.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [{ name: "lookup", description: "Lookup record" }] },
          })}\n\n`,
        );
        return;
      }
      if (body.method === "tools/call") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [{ type: "text", text: `found:${body.params?.arguments?.id}` }],
            },
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });

    const h = temporaryApp();
    try {
      h.app.settings.saveMcpServer({
        id: "http_mcp",
        name: "HTTP MCP",
        transport: "http",
        enabled: true,
        url: `${remote.url}/mcp`,
        headers: { Authorization: "Bearer super-secret-mcp-token" },
      });
      const result = await h.app.mcp.callTool({
        serverId: "http_mcp",
        toolName: "lookup",
        args: { id: "ISSUE-99" },
        allowedServerIds: ["http_mcp"],
      });
      assert.equal(seenSessionHeader, "sess-42");
      assert.deepEqual(result.content, [{ type: "text", text: "found:ISSUE-99" }]);
      // Secret header values must be masked in snapshot() and redacted in redact().
      const snap = h.app.settings.snapshot().mcpServers.find((s) => s.id === "http_mcp")!;
      assert.deepEqual(snap.headerKeys, ["Authorization"]);
      assert.equal(
        h.app.settings.redact("leak Bearer super-secret-mcp-token here"),
        "leak [REDACTED] here",
      );
    } finally {
      await h.close();
      await remote.close();
    }
  });
});

it("assigns app access explicitly, rolls back invalid edits and revokes dormant grants on removal", async () => {
  const h = temporaryApp();
  await h.api.start();
  try {
    const catalog = h.app.store.catalog;
    const [worker] = catalog.listActiveDefinitions();
    assert.ok(worker);
    const url = h.api.url + "/api/mcp/servers/fixture";
    const save = (workerIds?: string[]) => fetch(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Example", transport: "http", url: "https://example.com/mcp", workerIds }),
    });
    const assigned = () => catalog.getDefinition(worker.id)?.mcpServers?.includes("fixture");
    assert.equal((await save([worker.id])).status, 200);
    assert.equal((await save()).status, 200);
    assert.equal(assigned(), true);
    assert.equal((await save(["missing"])).status, 400);
    assert.equal(assigned(), true);
    assert.equal((await save([])).status, 200);
    assert.equal(assigned(), false);
    assert.equal((await save([worker.id])).status, 200);
    catalog.setActive(worker.id, false);
    assert.equal((await fetch(url, { method: "DELETE" })).status, 200);
    assert.equal(assigned(), false);
    assert.equal(catalog.listActiveDefinitions().some(d => d.id === worker.id), false);
  } finally {
    await h.close();
  }
});

it("preserves masked app tokens only at the original endpoint", async () => {
  const h = temporaryApp();
  try {
    const config = { id: "example", name: "Example", transport: "http", url: "https://example.com/mcp" };
    const settings = h.app.settings;
    settings.saveMcpServer({ ...config, headers: { Authorization: "Bearer test" } });
    const edit = { ...config, headers: { Authorization: "" } };
    assert.equal(settings.saveMcpServer(edit).headers.Authorization, "Bearer test");
    assert.throws(() => settings.saveMcpServer({ ...edit, url: "https://other.example.com/mcp" }), /Re-enter/);
    assert.equal(settings.mcpServer(config.id)?.url, config.url);
  } finally {
    await h.close();
  }
});

it("runs a Worker with an API-mounted skill and app through the native Pizza CLI", async () => {
  let round = 0;
  const cli = (command: string) => ({ name: "cli", args: { command } });
  const h = await pizzaHarness(() => {
    round++;
    if (round === 1) return {calls:[cli("_skill load --name project-notes"), cli("_mcp list --server notes")]};
    if (round === 2) return {calls:[cli(`_mcp call --server notes --tool echo --json '{"text":"verified"}'`)]};
    return {calls:[submitResultCall({outcome:"completed",notice:"Verified",summary:"Used notes"})]};
  });
  h.config.console.listen = "127.0.0.1:0";
  const api=new ApiServer(h.app);
  await api.start();
  try {
    const put = async (path:string, body:unknown) => {
      const res=await fetch(api.url+"/api/"+path,{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
      assert.equal(res.status,200,await res.text());
    };
    const script=join(h.dir,"echo.mjs");
    writeFileSync(script,STDIO_SERVER_SCRIPT);
    await put("skills/project-notes",{description:"Collect verified project notes",body:"Use the notes service for evidence."});
    await put("mcp/servers/notes",{name:"Team notebook",transport:"stdio",command:process.execPath,args:[script],allowedTools:["echo"]});
    const spec={...h.app.store.catalog.getDefinition("docs")!,tools:["_read"],skills:["project-notes"],mcpServers:["notes"]};
    await put("definitions/docs",spec);
    const sent=await fetch(api.url+"/api/tasks",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({text:"Verify project notes",definition:"docs"})});
    assert.equal(sent.status,201);
    const result=await sent.json() as {decision:{taskIds:string[]}};
    const id=result.decision.taskIds[0]!;
    assert.equal(h.app.store.tasks.get(id)?.definition.id,"docs");
    assert.equal(h.app.store.inbox.listPending("router").length,0);
    await eventually(()=>h.app.events.list(id).filter(e=>e.kind==="tool_result").length===4);
    const events=h.app.events.list(id).filter(e=>e.kind==="tool_result").map(e=>e.payload as any);
    assert.equal(events.length,4);
    assert.ok(events.every(e=>!e.isError),JSON.stringify(events.filter(e=>e.isError)).slice(0,700));
    assert.match(JSON.stringify(h.requests[1].messages),/Use the notes service for evidence/);
    assert.match(JSON.stringify(h.requests[2].messages),/echo:verified/);
    assert.doesNotMatch(JSON.stringify(h.requests),/secret_admin/);
    assert.equal(h.app.store.tasks.get(id)?.status,"completed");
    assert.ok(h.app.events.list(id).some(e=>e.kind==="audit"&&(e.payload as any).target==="notes/echo"));
    assert.match(JSON.stringify(h.requests[0].messages),/Collect verified project notes/);
    assert.match(h.app.routerPrompt(),/project-notes/);
    assert.match(h.app.routerPrompt(),/Team notebook/);
    assert.match(JSON.stringify(h.requests[0].messages),/Team notebook/);
  }finally{await api.stop();await h.close()}
});

it("applies reverse skill assignments, protects snapshots, and revokes live app access", async()=>{
 const h=temporaryApp();
 await h.api.start();
 try{
  const {store,settings}=h.app;
  const change=(path:string,body?:unknown)=>fetch(h.api.url+"/api/"+path,{
    method:body?"PUT":"DELETE",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)
  });
  const def=store.catalog.getDefinition("docs")!;
  const skill={description:"Notes: weekly",body:"Original content",workerIds:["docs"]};
  assert.equal((await change("skills/notes",skill)).status,200);
  const worker=store.catalog.getDefinition("docs")!;
  assert.ok(worker.skills.includes("notes"));
  assert.equal((await change("skills/notes",{...skill,workerIds:["invalid"]})).status,400);
  assert.ok(store.catalog.getDefinition("docs")!.skills.includes("notes"));
  assert.equal((await change("definitions/docs",{...worker,mcpServers:["missing"]})).status,400);
  assert.equal((await change("definitions/docs",{...worker,skills:["missing"]})).status,400);
  settings.saveMcpServer({id:"notes",name:"Notes",transport:"http",url:"https://example.com/mcp"});
  assert.equal((await change("definitions/docs",{...worker,mcpServers:["notes"]})).status,200);
  const task=h.app.submitConsole({text:"Read notes",definition:"docs"}).decision;
  assert.ok(task?.kind==="tasks");
  const taskId=task.taskIds[0]!;
  assert.equal((await change("skills/notes")).status,200);
  assert.deepEqual(store.catalog.getDefinition("docs")!.skills,def.skills);
  assert.ok(store.tasks.get(taskId)!.definition.skills.includes("notes"));
  const cmd=mcpCommand({mcp:h.app.mcp,store,taskId,sessionId:"fixture",runId:()=>"fixture",allowedServerIds:["notes"]});
  assert.equal((await change("definitions/docs",def)).status,200);
  await assert.rejects(cmd.execute("revoked",{action:"list",server:"notes"}),/not permitted/);
  assert.doesNotMatch(h.app.resolveRun({owner:taskId}).systemPrompt,/MCP servers mounted/);
 }finally{await h.close()}
});

it("refreshes Router capabilities when a service is mounted during a session", async()=>{
  const h=await pizzaHarness(()=>({text:"Checking roles"}));
  try{
    h.app.submitConsole({text:"Check available roles"});
    await h.app.routerLoop.tick();
    const def=h.app.store.catalog.getDefinition("docs")!;
    h.app.settings.saveMcpServer({id:"project",name:"Team notebook",transport:"http",url:"https://example.com/mcp"});
    h.app.store.catalog.upsertDefinition({...def,mcpServers:["project"]});
    h.app.submitConsole({text:"Check the updated roles"});
    await h.app.routerLoop.tick();
    assert.match(JSON.stringify(h.requests.at(-1).messages),/Team notebook/);
  }finally{await h.close()}
});
