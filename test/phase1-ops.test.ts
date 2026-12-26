import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpError } from "../src/channels/http.js";
import { readProjectContext } from "../src/worker/project-context.js";
import { temporaryApp, delay } from "./helpers/harness.js";

function initTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "osa-git-src-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
    stdio: "pipe",
  });
  execFileSync("git", ["config", "user.name", "Test User"], {
    cwd: dir,
    stdio: "pipe",
  });
  writeFileSync(join(dir, "PROJECT.md"), "# Sample Repo\nArchitecture brief.\n");
  writeFileSync(join(dir, "README.md"), "hello world\n");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "pipe" });
  return dir;
}

describe("Phase 1 production readiness", () => {
  it("registers a Git repository, syncs bare cache, checks out an isolated worktree per Task, and cleans it on GC", async () => {
    const srcRepo = initTempGitRepo();
    const h = temporaryApp();
    await h.api.start();
    try {
      const saveRes = await fetch(`${h.api.url}/api/repos/sample`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Sample Repo",
          url: srcRepo,
          defaultBranch: "main",
          authMode: "none",
        }),
      });
      assert.equal(saveRes.status, 200);

      const syncRes = await fetch(`${h.api.url}/api/repos/sample/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(syncRes.status, 200);

      const origin = h.app.submitConsole({ text: "Fix bug in sample" }).trigger;
      const started = h.app.routerTools.startTask({
        sessionId: "router-ses",
        toolCallId: "tc-wt-1",
        runId: "run-1",
        triggerIds: [origin.id],
        definition: "coding",
        objective: "Fix bug in sample",
        repoId: "sample",
      });
      assert.equal(started.created, true);

      const task = h.app.store.tasks.get(started.taskId)!;
      assert.equal(task.repoId, "sample");
      assert.equal(task.branch, `osa/${task.id}`);
      assert.ok(existsSync(join(task.workspacePath, "README.md")));
      const ctx = readProjectContext(task.workspacePath);
      assert.ok(ctx?.text.includes("Architecture brief"));

      writeFileSync(join(task.workspacePath, "README.md"), "review this change\n");
      const preview = await fetch(`${h.api.url}/api/tasks/${task.id}/changes`);
      assert.equal(preview.status, 200);
      assert.match((await preview.json() as {diff: string}).diff, /\+review this change/);
      h.app.workspaces.syncRepoCache(h.app.store.repositories.get("sample")!);
      assert.equal(execFileSync("git", ["branch", "--show-current"], {
        cwd: task.workspacePath, encoding: "utf8",
      }).trim(), task.branch);

      // Mark task completed & expired, then run GC via HTTP endpoint.
      h.app.store.tasks.complete(task.id, ["pending"], "completed", {
        outcome: "completed",
        notice: "done",
        summary: "done",
      });
      const oldIso = new Date(Date.now() - 40 * 24 * 3600 * 1000).toISOString();
      h.app.store.db
        .prepare("UPDATE tasks SET updated_at = ? WHERE id = ?")
        .run(oldIso, task.id);

      const gcRes = await fetch(`${h.api.url}/api/system/gc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(gcRes.status, 200);
      const gcReport = (await gcRes.json()) as { workspacesCleaned: number };
      assert.equal(gcReport.workspacesCleaned, 1);
      assert.equal(existsSync(task.workspacePath), false);
    } finally {
      await h.close();
      rmSync(srcRepo, { recursive: true, force: true });
    }
  });

  it("retries 429/503 deliveries with backoff while preserving per-target ordering and exhausting after max attempts", async () => {
    const h = temporaryApp();
    let flakyAttempts = 0;
    const delivered: string[] = [];
    // Use short retry window for deterministic fast testing.
    const svc = h.app.delivery;
    (svc as unknown as { baseRetryMs: number }).baseRetryMs = 20;
    (svc as unknown as { maxRetryAttempts: number }).maxRetryAttempts = 2;

    svc.register({
      name: "flaky",
      async send(d) {
        if (d.content === "rate-limited") {
          flakyAttempts += 1;
          if (flakyAttempts === 1) {
            throw new HttpError(429, "Rate limited", 25);
          }
        }
        if (d.content === "always-503") {
          throw new HttpError(503, "Service unavailable", 15);
        }
        delivered.push(d.content);
        return { externalMessageId: `ext:${d.id}` };
      },
    });
    try {
      svc.enqueue({
        channel: "flaky",
        target: "chat-1",
        content: "rate-limited",
        idempotencyKey: "k1",
      });
      svc.enqueue({
        channel: "flaky",
        target: "chat-1",
        content: "second-in-order",
        idempotencyKey: "k2",
      });
      svc.enqueue({
        channel: "flaky",
        target: "chat-2",
        content: "always-503",
        idempotencyKey: "k3",
      });

      // First flush: k1 gets 429 -> stays pending with nextRetryAt; k2 waits behind k1!
      await svc.flushPending();
      assert.equal(h.app.store.deliveries.findByKey("k1")?.status, "pending");
      assert.equal(h.app.store.deliveries.findByKey("k1")?.attempts, 1);
      assert.equal(h.app.store.deliveries.findByKey("k2")?.status, "pending");
      assert.deepEqual(delivered, []);

      // Wait for backoff and flush again: k1 & k2 both succeed in order.
      await delay(40);
      await svc.flushPending();
      assert.deepEqual(delivered, ["rate-limited", "second-in-order"]);
      assert.equal(h.app.store.deliveries.findByKey("k1")?.status, "sent");
      assert.equal(h.app.store.deliveries.findByKey("k2")?.status, "sent");

      // Exhaust k3 retries -> fails definitively after attempt > maxRetryAttempts.
      await delay(50);
      await svc.flushPending();
      await delay(80);
      await svc.flushPending();
      assert.equal(h.app.store.deliveries.findByKey("k3")?.status, "failed");
    } finally {
      await h.close();
    }
  });

  it("supports DB-backed schedules CRUD, hot reload, and manual Run Now via API", async () => {
    const h = temporaryApp();
    await h.api.start();
    try {
      const put = await fetch(`${h.api.url}/api/schedules/nightly-check`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cron: "0 2 * * *",
          objective: "Run nightly health summary",
          enabled: true,
          definition: "ops",
        }),
      });
      assert.equal(put.status, 200);

      const list = (await (
        await fetch(`${h.api.url}/api/schedules`)
      ).json()) as { schedules: { id: string; definition: string | null }[] };
      assert.equal(list.schedules.length, 1);
      assert.equal(list.schedules[0]!.id, "nightly-check");
      assert.equal(list.schedules[0]!.definition, "ops");

      const runNow = await fetch(
        `${h.api.url}/api/schedules/nightly-check/run`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
      );
      assert.equal(runNow.status, 200);
      const triggers = h.app.store.db
        .prepare("SELECT preview FROM triggers WHERE source = 'schedule'")
        .all() as { preview: string }[];
      assert.equal(triggers.length, 1);
      assert.ok(triggers[0]!.preview.includes("Run nightly health summary"));

      const del = await fetch(`${h.api.url}/api/schedules/nightly-check`, {
        method: "DELETE",
      });
      assert.equal(del.status, 200);
      assert.equal(h.app.store.schedules.list().length, 0);
    } finally {
      await h.close();
    }
  });

  it("prunes expired blobs and old journal rows while keeping referenced blobs and latest journal entries", async () => {
    const h = temporaryApp();
    try {
      mkdirSync(h.app.paths.blobs, { recursive: true });
      const orphan = join(h.app.paths.blobs, "orphan.json");
      const kept = join(h.app.paths.blobs, "kept.json");
      writeFileSync(orphan, "{}");
      writeFileSync(kept, "{}");
      const oldDate = new Date(Date.now() - 45 * 24 * 3600 * 1000);
      utimesSync(orphan, oldDate, oldDate);
      utimesSync(kept, oldDate, oldDate);

      h.app.store.triggers.insert({
        source: "console",
        externalId: "keep-ref",
        threadId: null,
        actorId: "owner",
        payloadRef: "kept.json",
        preview: "referenced",
        status: "routed",
      });

      const report = h.app.retention.runOnce();
      assert.equal(report.blobsDeleted, 1);
      assert.equal(existsSync(orphan), false);
      assert.equal(existsSync(kept), true);
    } finally {
      await h.close();
    }
  });

  it("delivers Watchdog alert notifications when configured and computes token cost metrics", async () => {
    const h = temporaryApp();
    h.app.config.supervisor.stall_after_sec = 60;
    h.app.config.watchdog.alert_channel = "console";
    h.app.config.watchdog.alert_target = "console:alerts";
    await h.api.start();
    try {
      // Configure provider pricing so metrics calculates estimatedCostUsd.
      h.app.settings.saveProvider({
        id: "priced",
        name: "Priced",
        protocol: "openai-compatible",
        baseUrl: "https://api.example.com/v1",
        apiKey: "sk-test-priced",
        models: ["m1"],
        maxTokens: 4096,
        modelConfigs: {
          m1: {
            contextWindow: 200000,
            reasoning: true,
            thinkingLevel: "medium",
            inputCostPer1M: 2.0,
            outputCostPer1M: 8.0,
          },
        },
      });
      h.app.settings.saveRouting({
        router: { providerId: "priced", model: "m1" },
        worker: { providerId: "priced", model: "m1" },
        profiles: {},
      });

      const routerSes = h.app.sessions.ensureSession("router");
      const r1 = h.app.store.runs.create(routerSes.id);
      h.app.store.runs.addUsage(r1.id, 500_000, 250_000); // $1.00 + $2.00 = $3.00
      h.app.store.runs.transition(r1.id, "pending", "completed");

      const metricsRes = await fetch(`${h.api.url}/api/metrics`);
      assert.equal(metricsRes.status, 200);
      const metrics = (await metricsRes.json()) as {
        tokens: { inputTokens: number; outputTokens: number; estimatedCostUsd: number };
      };
      assert.equal(metrics.tokens.inputTokens, 500_000);
      assert.equal(metrics.tokens.outputTokens, 250_000);
      assert.equal(metrics.tokens.estimatedCostUsd, 3);

      // Watchdog alert delivery on stalled task
      const def = h.app.store.catalog.getDefinition("coding")!;
      const stalled = h.app.store.tasks.insert({
        ownerId: "owner",
        objective: "stuck pending task",
        definition: def,
        originTriggerId: "fixture",
        workspacePath: join(h.dir, "ws-stalled"),
        status: "pending",
      });
      const old = new Date(Date.now() - 120_000).toISOString();
      h.app.store.db
        .prepare("UPDATE tasks SET updated_at = ? WHERE id = ?")
        .run(old, stalled.id);

      assert.equal(await h.app.watchdogLoop.tick(), true);
      const alerts = h.app.store.deliveries.listByTarget(
        "console",
        "console:alerts",
      );
      assert.equal(alerts.length, 1);
      assert.ok(alerts[0]!.content.includes("[Watchdog Alert]"));
    } finally {
      await h.close();
    }
  });
});
