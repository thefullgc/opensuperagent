import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { App } from "../app.js";
import { HttpError } from "../channels/http.js";
import { VaultSchema } from "../settings/store.js";
import {
  computeEnvironmentHash,
  EnvironmentSpecSchema,
  EnvironmentUpsertSchema,
  generateDockerfile,
} from "../runtime/spec.js";
import { ENVIRONMENT_PRESETS } from "../runtime/presets.js";
import {
  AgentBlueprintPlanSchema,
  generateAgentBlueprint,
  SCENARIO_BLUEPRINTS,
} from "../runtime/agent-architect.js";

type JsonResponder = (res: ServerResponse, status: number, body: unknown) => void;
type JsonReader = (req: IncomingMessage) => Promise<Record<string, unknown>>;

const LabelsSchema = z
  .record(z.string().trim().min(1).max(60), z.string().trim().min(1).max(120))
  .refine((r) => Object.keys(r).length <= 32, "Too many labels (max 32)");

const MetadataSchema = z
  .record(z.string().max(64), z.unknown())
  .refine((m) => JSON.stringify(m).length <= 8_192, "Metadata too large (max 8KB)");

const SandboxStatusQuerySchema = z.enum([
  "provisioning",
  "running",
  "paused",
  "stopped",
  "failed",
  "destroyed",
]);

function isSafeMemoryPath(p: string): boolean {
  if (!/^[a-zA-Z0-9._/-]{1,200}$/.test(p)) return false;
  if (p.startsWith("/") || p.endsWith("/")) return false;
  return !p.split("/").some((seg) => !seg || seg === "." || seg === "..");
}

function assertWorkerOwnership(
  worker: { id: string; mode: string; metadata: Record<string, unknown> } | null,
  tokenRecord: { id: string } | null,
): void {
  if (!worker) throw new HttpError(404, "Worker not registered");
  if (!tokenRecord) return; // Admin/session token has full access
  if (worker.mode === "local") {
    throw new HttpError(403, "Worker token cannot operate on local runtime worker");
  }
  const ownerTokenId =
    typeof worker.metadata._tokenId === "string" ? worker.metadata._tokenId : null;
  if (!ownerTokenId || ownerTokenId !== tokenRecord.id) {
    throw new HttpError(403, "Worker does not belong to this join token");
  }
}

/**
 * Worker-facing pull queue endpoints.
 * Authenticated via Worker Join Token (`Bearer osaw_...`), independent of owner cookies.
 * Returns true if the request matched a worker protocol route.
 */
export async function handleWorkerProtocolRoutes(ctx: {
  app: App;
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  json: JsonResponder;
  readJson: JsonReader;
}): Promise<boolean> {
  const { app, req, res, path, json, readJson } = ctx;
  const method = req.method ?? "GET";
  if (
    method !== "POST" ||
    !(
      path === "/api/runtime/workers/register" ||
      /^\/api\/runtime\/workers\/[a-zA-Z0-9_-]+\/(heartbeat|poll)$/.test(path) ||
      /^\/api\/runtime\/work\/[a-zA-Z0-9_-]+\/(complete|fail|renew)$/.test(path)
    )
  ) {
    return false;
  }

  const header = req.headers.authorization ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const adminToken = app.config.console.admin_token;
  const tokenRecord = app.settings.verifyWorkerToken(token);
  const isAdmin =
    Boolean(token && app.settings.validSession(token)) ||
    Boolean(adminToken && token === adminToken);
  if (!tokenRecord && !isAdmin) {
    json(res, 401, { error: "Invalid worker token" });
    return true;
  }

  if (path === "/api/runtime/workers/register") {
    const body = z
      .object({
        id: z.string().regex(/^[a-zA-Z0-9_-]{1,60}$/).optional(),
        name: z.string().trim().min(1).max(100),
        labels: LabelsSchema.default({}),
        capacity: z.number().int().min(1).max(128).default(4),
        metadata: MetadataSchema.default({}),
      })
      .parse(await readJson(req));

    if (body.id) {
      if (body.id.startsWith("local-")) {
        throw new HttpError(403, "Reserved local worker id");
      }
      const existing = app.store.runtimeWorkers.getWorker(body.id);
      if (existing && tokenRecord) {
        assertWorkerOwnership(existing, tokenRecord);
      }
    }

    // Token-enforced labels always take precedence over worker-supplied labels.
    const mergedLabels = {
      ...body.labels,
      ...(tokenRecord?.labels ?? {}),
    };
    const safeMetadata: Record<string, unknown> = { ...body.metadata };
    delete safeMetadata._tokenId;
    if (tokenRecord) {
      safeMetadata._tokenId = tokenRecord.id;
    }

    const worker = app.store.runtimeWorkers.registerWorker({
      id: body.id,
      name: body.name,
      mode: "remote",
      labels: mergedLabels,
      capacity: body.capacity,
      metadata: safeMetadata,
    });
    app.events.emit({
      scope: "system",
      kind: "runtime",
      summary: `Remote worker ${worker.name} (${worker.id}) registered`,
      payload: { workerId: worker.id, labels: worker.labels },
    });
    json(res, 200, { worker });
    return true;
  }

  const workerMatch = /^\/api\/runtime\/workers\/([a-zA-Z0-9_-]+)\/(heartbeat|poll)$/.exec(
    path,
  );
  if (workerMatch) {
    const [, workerId, action] = workerMatch;
    const existing = app.store.runtimeWorkers.getWorker(workerId!);
    assertWorkerOwnership(existing, tokenRecord);
    const body = await readJson(req);
    if (action === "heartbeat") {
      const parsed = z
        .object({
          activeLeases: z.number().int().min(0).max(1024).optional(),
          metadata: MetadataSchema.optional(),
        })
        .parse(body);
      let safeMeta: Record<string, unknown> | undefined;
      if (parsed.metadata) {
        safeMeta = { ...parsed.metadata };
        if (typeof existing!.metadata._tokenId === "string") {
          safeMeta._tokenId = existing!.metadata._tokenId;
        } else {
          delete safeMeta._tokenId;
        }
      }
      const updated = app.store.runtimeWorkers.heartbeatWorker(
        workerId!,
        parsed.activeLeases,
        safeMeta,
      );
      if (!updated) throw new HttpError(404, "Worker not registered");
      json(res, 200, { ok: true, worker: updated });
      return true;
    }
    const parsed = z
      .object({ waitMs: z.number().int().min(0).max(30_000).default(15_000) })
      .parse(body);
    app.store.runtimeWorkers.heartbeatWorker(workerId!);
    const ac = new AbortController();
    const onClose = () => ac.abort();
    req.once("close", onClose);
    res.once("close", onClose);
    try {
      const item = await app.runtime.workQueue.poll(
        workerId!,
        parsed.waitMs,
        undefined,
        ac.signal,
      );
      if (!res.writableEnded) {
        json(res, 200, { item });
      }
    } finally {
      req.off("close", onClose);
      res.off("close", onClose);
    }
    return true;
  }

  const workMatch = /^\/api\/runtime\/work\/([a-zA-Z0-9_-]+)\/(complete|fail|renew)$/.exec(
    path,
  );
  if (workMatch) {
    const [, workId, action] = workMatch;
    const item = app.store.runtimeWorkers.getWorkItem(workId!);
    if (!item) throw new HttpError(404, "Work item not found");
    const body = await readJson(req);
    const bodyWorkerId = typeof body.workerId === "string" ? body.workerId : undefined;
    if (tokenRecord) {
      if (!item.workerId) {
        throw new HttpError(409, "Work item is not leased to any worker");
      }
      if (bodyWorkerId && bodyWorkerId !== item.workerId) {
        throw new HttpError(403, "Work item belongs to another worker");
      }
      const ownerWorker = app.store.runtimeWorkers.getWorker(item.workerId);
      assertWorkerOwnership(ownerWorker, tokenRecord);
    }
    const enforcedWorkerId = tokenRecord ? item.workerId! : bodyWorkerId;

    if (action === "complete") {
      const resultObj =
        body.result && typeof body.result === "object"
          ? body.result
          : body.result !== undefined
            ? { value: body.result }
            : {};
      const ok = app.runtime.workQueue.complete(workId!, resultObj, enforcedWorkerId);
      json(res, ok ? 200 : 409, { ok });
      return true;
    }
    if (action === "fail") {
      const msg = typeof body.error === "string" ? body.error : "Worker failed work item";
      const ok = app.runtime.workQueue.fail(workId!, msg, enforcedWorkerId);
      json(res, ok ? 200 : 409, { ok });
      return true;
    }
    const workerId = enforcedWorkerId ?? String(body.workerId ?? "");
    const ok = app.runtime.workQueue.renewLease(workId!, workerId);
    json(res, ok ? 200 : 409, { ok });
    return true;
  }

  return false;
}

/**
 * Console/admin routes for Environments, Vaults, Sandboxes, Workers & Memory Store.
 */
export async function handleRuntimeRoutes(ctx: {
  app: App;
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  url: URL;
  json: JsonResponder;
  readJson: JsonReader;
}): Promise<boolean> {
  const { app, req, res, path, url, json, readJson } = ctx;
  const method = req.method ?? "GET";

  // --- Environments ---
  if (method === "GET" && path === "/api/environments") {
    json(res, 200, {
      environments: app.store.environments.list(),
      presets: ENVIRONMENT_PRESETS,
      health: app.runtime.health(),
    });
    return true;
  }
  if (method === "PUT" && /^\/api\/environments\/[a-zA-Z0-9_-]{1,60}$/.test(path)) {
    const id = path.split("/")[3]!;
    const raw = await readJson(req);
    const body = EnvironmentUpsertSchema.parse(raw);
    const agentIds = Array.isArray(raw.agentIds)
      ? raw.agentIds.filter((v): v is string => typeof v === "string")
      : undefined;
    const specHash = computeEnvironmentHash(body.spec);
    const environment = app.store.transaction(() => {
      const saved = app.store.environments.upsert({
        id,
        name: body.name,
        description: body.description,
        spec: body.spec,
        specHash,
      });
      if (agentIds) {
        assignEnvironmentToAgents(app, id, agentIds);
      }
      return saved;
    });
    app.events.emit({
      scope: "system",
      kind: "settings",
      summary: `Environment ${id} saved`,
    });
    await app.runtime.evictWarmPoolForEnv(id);
    json(res, 200, {
      environment,
      environments: app.store.environments.list(),
    });
    return true;
  }
  if (method === "DELETE" && /^\/api\/environments\/[a-zA-Z0-9_-]{1,60}$/.test(path)) {
    const id = path.split("/")[3]!;
    const live = app.store.sandboxes
      .listLive()
      .find((s) => s.environmentId === id);
    if (live) {
      throw new HttpError(409, `Environment ${id} has active sandbox ${live.id}`);
    }
    const ok = app.store.transaction(() => {
      assignEnvironmentToAgents(app, id, [], true);
      return app.store.environments.delete(id);
    });
    if (!ok) {
      json(res, 404, { error: "Environment not found" });
      return true;
    }
    await app.runtime.evictWarmPoolForEnv(id).catch(() => {});
    app.events.emit({
      scope: "system",
      kind: "settings",
      summary: `Environment ${id} deleted`,
    });
    json(res, 200, { ok: true, environments: app.store.environments.list() });
    return true;
  }
  if (method === "POST" && /^\/api\/environments\/[a-zA-Z0-9_-]{1,60}\/build$/.test(path)) {
    const id = path.split("/")[3]!;
    const body = await readJson(req);
    const force = body.force === true;
    const environment = await app.runtime.buildEnvironment(id, { force });
    json(res, 200, { environment });
    return true;
  }
  if (method === "GET" && /^\/api\/environments\/[a-zA-Z0-9_-]{1,60}\/dockerfile$/.test(path)) {
    const id = path.split("/")[3]!;
    const env = app.store.environments.get(id);
    if (!env) {
      json(res, 404, { error: "Environment not found" });
      return true;
    }
    json(res, 200, { dockerfile: generateDockerfile(env.spec) });
    return true;
  }

  // --- Vaults ---
  if (method === "GET" && path === "/api/vaults") {
    json(res, 200, { vaults: app.settings.snapshot().vaults });
    return true;
  }
  if (method === "PUT" && /^\/api\/vaults\/[a-zA-Z0-9_-]{1,60}$/.test(path)) {
    const id = path.split("/")[3]!;
    const raw = await readJson(req);
    const agentIds = Array.isArray(raw.agentIds)
      ? raw.agentIds.filter((v): v is string => typeof v === "string")
      : undefined;
    const parsed = VaultSchema.parse({ ...raw, id });
    app.store.transaction(() => {
      app.settings.saveVault(parsed);
      if (agentIds) assignVaultToAgents(app, id, agentIds);
    });
    app.events.emit({
      scope: "system",
      kind: "settings",
      summary: `Vault ${id} saved`,
    });
    json(res, 200, { vaults: app.settings.snapshot().vaults });
    return true;
  }
  if (method === "DELETE" && /^\/api\/vaults\/[a-zA-Z0-9_-]{1,60}$/.test(path)) {
    const id = path.split("/")[3]!;
    app.store.transaction(() => {
      assignVaultToAgents(app, id, [], true);
      app.settings.deleteVault(id);
    });
    app.events.emit({
      scope: "system",
      kind: "settings",
      summary: `Vault ${id} deleted`,
    });
    json(res, 200, { ok: true, vaults: app.settings.snapshot().vaults });
    return true;
  }

  // --- Sandboxes ---
  if (method === "GET" && path === "/api/sandboxes") {
    const rawStatus = url.searchParams.get("status");
    const status = rawStatus ? SandboxStatusQuerySchema.parse(rawStatus) : undefined;
    const environmentId = url.searchParams.get("environmentId") ?? undefined;
    json(res, 200, {
      sandboxes: app.store.sandboxes.list({
        status,
        environmentId,
      }),
      health: app.runtime.health(),
    });
    return true;
  }
  if (
    method === "POST" &&
    /^\/api\/sandboxes\/[a-zA-Z0-9_-]+\/(pause|resume|destroy|exec)$/.test(path)
  ) {
    const [, , , id, action] = path.split("/");
    const body = await readJson(req);
    const existing = app.store.sandboxes.get(id!);
    if (!existing) throw new HttpError(404, "Sandbox not found");
    if (action === "pause") {
      const sandbox = await app.runtime.pauseSandbox(id!);
      json(res, 200, { sandbox });
      return true;
    }
    if (action === "resume") {
      const sandbox = await app.runtime.resumeSandbox(id!);
      json(res, 200, { sandbox });
      return true;
    }
    if (action === "destroy") {
      await app.runtime.destroySandbox(id!, "manual_destroy");
      json(res, 200, { ok: true });
      return true;
    }
    // Diagnostic exec
    if (existing.status === "destroyed" || existing.status === "failed" || !existing.instanceRef) {
      throw new HttpError(409, `Sandbox ${existing.id} is not executable (status=${existing.status})`);
    }
    const command = z.string().trim().min(1).max(4000).parse(body.command);
    const result = await app.runtime.execInSandbox(existing, {
      command,
      timeoutMs: 30_000,
    });
    json(res, 200, {
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      output: app.settings.redact(result.output),
    });
    return true;
  }
  if (method === "GET" && /^\/api\/sandboxes\/[a-zA-Z0-9_-]+\/delta$/.test(path)) {
    const id = path.split("/")[3]!;
    const delta = await app.runtime.inspectSandboxDelta(id);
    json(res, 200, delta);
    return true;
  }
  if (method === "POST" && /^\/api\/sandboxes\/[a-zA-Z0-9_-]+\/promote$/.test(path)) {
    const id = path.split("/")[3]!;
    const sbx = app.store.sandboxes.get(id);
    if (!sbx) throw new HttpError(404, "Sandbox not found");
    const env = app.store.environments.get(sbx.environmentId);
    if (!env) throw new HttpError(404, `Environment ${sbx.environmentId} not found`);
    const body = z
      .object({
        packages: z
          .object({
            apt: z.array(z.string().trim().min(1).max(120)).max(50).default([]),
            pip: z.array(z.string().trim().min(1).max(120)).max(50).default([]),
            npm: z.array(z.string().trim().min(1).max(120)).max(50).default([]),
          })
          .optional(),
        setupSnippet: z.string().trim().max(8_000).optional(),
        rebuild: z.boolean().default(false),
      })
      .parse(await readJson(req));

    const prevPkgs = env.spec.packages ?? { apt: [], pip: [], npm: [] };
    const nextSetup = body.setupSnippet
      ? [env.spec.setupScript?.trim(), body.setupSnippet].filter(Boolean).join("\n")
      : env.spec.setupScript;
    const nextSpec = EnvironmentSpecSchema.parse({
      ...env.spec,
      packages: {
        apt: [...new Set([...(prevPkgs.apt ?? []), ...(body.packages?.apt ?? [])])],
        pip: [...new Set([...(prevPkgs.pip ?? []), ...(body.packages?.pip ?? [])])],
        npm: [...new Set([...(prevPkgs.npm ?? []), ...(body.packages?.npm ?? [])])],
      },
      ...(nextSetup ? { setupScript: nextSetup } : {}),
    });
    const specHash = computeEnvironmentHash(nextSpec);
    let updated = app.store.environments.upsert({
      id: env.id,
      name: env.name,
      description: env.description,
      spec: nextSpec,
      specHash,
    });
    app.events.emit({
      scope: "system",
      kind: "settings",
      summary: `Promoted sandbox ${sbx.id} changes into environment ${env.id}`,
    });
    let buildError: string | null = null;
    if (body.rebuild && app.runtime.supportsArtifactBuild(updated.spec.kind)) {
      try {
        updated = await app.runtime.buildEnvironment(updated.id, { force: false });
      } catch (err) {
        buildError = app.settings.redact(err instanceof Error ? err.message : String(err));
      }
    }
    json(res, 200, {
      environment: updated,
      dockerfile: generateDockerfile(updated.spec),
      ...(buildError ? { buildError } : {}),
    });
    return true;
  }

  // --- AI Agent Architect (Natural-Language & Scenario Blueprint Provisioning) ---
  if (method === "GET" && path === "/api/agents/blueprints") {
    json(res, 200, {
      blueprints: SCENARIO_BLUEPRINTS,
      providers: app.runtime.listProviders(),
    });
    return true;
  }
  if (method === "POST" && path === "/api/agents/architect/plan") {
    const body = z
      .object({
        prompt: z.string().trim().max(4000).default(""),
        blueprintId: z.string().trim().min(1).max(80).optional(),
        locale: z.enum(["en", "zh"]).optional(),
        currentPlan: AgentBlueprintPlanSchema.optional(),
      })
      .refine((v) => Boolean(v.blueprintId || v.prompt.length >= 2), {
        message: "Either prompt (min 2 chars) or blueprintId is required",
      })
      .parse(await readJson(req));
    const result = await generateAgentBlueprint({
      prompt: body.prompt,
      blueprintId: body.blueprintId,
      locale: body.locale,
      currentPlan: body.currentPlan,
      ctx: {
        settings: app.settings,
        existingEnvironments: app.store.environments.list(),
        existingVaultIds: app.settings.snapshot().vaults.map((v) => v.id),
        existingAgentIds: app.store.catalog.listDefinitions().map((d) => d.spec.id),
        existingSkills: app.store.catalog.listSkills().map((s) => s.name),
        providers: app.runtime.listProviders(),
      },
    });
    json(res, 200, result);
    return true;
  }
  if (method === "POST" && path === "/api/agents/architect/apply") {
    const body = z
      .object({
        plan: AgentBlueprintPlanSchema,
        buildImage: z.boolean().default(false),
        overwrite: z.boolean().default(false),
      })
      .parse(await readJson(req));
    const { plan, overwrite } = body;

    // 0. Validate model reference and pre-check ID collisions before mutating any state
    const validProfiles = new Set(["agent", "agent-fast", "agent-strong"]);
    if (!validProfiles.has(plan.agent.model)) {
      const [provId, ...modelRest] = plan.agent.model.split("/");
      const modelId = modelRest.join("/");
      const provider = app.settings.snapshot().providers.find((p) => p.id === provId);
      if (!provider || !modelId || !provider.models.includes(modelId)) {
        throw new HttpError(400, `Unknown agent model: ${plan.agent.model}`);
      }
    }

    const existingVaultIds = new Set(app.settings.snapshot().vaults.map((v) => v.id));
    if (!overwrite) {
      if (app.store.catalog.getDefinition(plan.agent.id)) {
        throw new HttpError(409, `Agent "${plan.agent.id}" already exists`);
      }
      if (
        plan.environment &&
        plan.environment.mode === "create" &&
        app.store.environments.get(plan.environment.id)
      ) {
        throw new HttpError(
          409,
          `Environment "${plan.environment.id}" already exists (choose a new ID or set mode="reuse")`,
        );
      }
      if (
        plan.skill &&
        app.store.catalog.listSkills().some((s) => s.name === plan.skill!.name)
      ) {
        throw new HttpError(409, `Skill "${plan.skill.name}" already exists`);
      }
    }

    // 1. Pre-validate ALL Vaults before writing any to settings.json (prevents partial orphans)
    const attachedVaultIds: string[] = [];
    const skippedVaults: string[] = [];
    const vaultsToSave: Array<ReturnType<typeof VaultSchema.parse>> = [];
    for (const v of plan.vaults) {
      if (v.mode === "reuse" && existingVaultIds.has(v.id)) {
        attachedVaultIds.push(v.id);
        continue;
      }
      const populatedCreds = v.credentials.filter((c) => Boolean(c.value && c.value.trim()));
      if (populatedCreds.length === 0) {
        if (existingVaultIds.has(v.id)) {
          attachedVaultIds.push(v.id);
        } else {
          skippedVaults.push(v.id);
        }
        continue;
      }
      if (!overwrite && existingVaultIds.has(v.id)) {
        throw new HttpError(
          409,
          `Vault "${v.id}" already exists (choose a new ID or set mode="reuse")`,
        );
      }
      const parsedVault = VaultSchema.parse({
        id: v.id,
        name: v.name,
        description: v.description,
        scope: v.scope,
        credentials: populatedCreds.map((c) => ({
          id: c.id,
          name: c.name,
          kind: c.kind,
          envVar: c.kind === "secret_file" ? undefined : c.envVar,
          fileName: c.kind === "secret_file" ? c.fileName : undefined,
          allowDomains: c.allowDomains,
          value: c.value ?? "",
        })),
      });
      vaultsToSave.push(parsedVault);
      attachedVaultIds.push(v.id);
    }

    // 2. Atomically upsert Environment + Skill + Agent Definition first, then persist validated Vaults
    let savedEnvId: string | undefined;
    let savedSkillName: string | undefined;
    app.store.transaction(() => {
      if (plan.environment) {
        savedEnvId = plan.environment.id;
        if (
          plan.environment.mode === "create" ||
          !app.store.environments.get(plan.environment.id)
        ) {
          const specHash = computeEnvironmentHash(plan.environment.spec);
          app.store.environments.upsert({
            id: plan.environment.id,
            name: plan.environment.name,
            description: plan.environment.description,
            spec: plan.environment.spec,
            specHash,
          });
        }
      }

      if (plan.skill) {
        savedSkillName = plan.skill.name;
        const existingFiles = app.store.catalog.getSkillFiles(plan.skill.name);
        const skillMd =
          `---\nname: ${plan.skill.name}\ndescription: ${JSON.stringify(plan.skill.description)}\n---\n\n` +
          plan.skill.body.replace(/^\n+/, "");
        const files = [
          { path: "SKILL.md", content: Buffer.from(skillMd, "utf8"), mode: 0o644 },
          ...existingFiles.filter((f) => f.path !== "SKILL.md"),
        ];
        app.store.catalog.upsertSkill(plan.skill.name, plan.skill.description);
        app.store.catalog.replaceSkillFiles(plan.skill.name, files);
      }

      const skills = savedSkillName ? [savedSkillName] : [];
      const tools =
        skills.length && !plan.agent.tools.includes("_skill")
          ? [...plan.agent.tools, "_skill"]
          : [...plan.agent.tools];

      app.store.catalog.upsertDefinition(
        {
          id: plan.agent.id,
          description: plan.agent.description,
          systemPrompt: plan.agent.systemPrompt,
          model: plan.agent.model,
          tools,
          skills,
          cli: plan.agent.cli,
          ...(plan.agent.canSpawnSubtasks ? { canSpawnSubtasks: true } : {}),
          ...(savedEnvId ? { environmentId: savedEnvId } : {}),
          ...(attachedVaultIds.length ? { vaultIds: [...new Set(attachedVaultIds)] } : {}),
          ...(plan.agent.env && Object.keys(plan.agent.env).length ? { env: plan.agent.env } : {}),
          ...(plan.agent.memoryNamespaces.length
            ? { memoryNamespaces: [...new Set(plan.agent.memoryNamespaces)] }
            : {}),
        },
        true,
      );
    });
    for (const v of vaultsToSave) {
      app.settings.saveVault(v);
    }

    app.events.emit({
      scope: "system",
      kind: "settings",
      summary: `AI Architect provisioned agent ${plan.agent.id}${savedEnvId ? ` (env: ${savedEnvId})` : ""}`,
    });

    let buildStatus: string | null = null;
    let buildError: string | null = null;
    if (body.buildImage && savedEnvId) {
      const env = app.store.environments.get(savedEnvId);
      if (env && app.runtime.supportsArtifactBuild(env.spec.kind)) {
        try {
          const built = await app.runtime.buildEnvironment(savedEnvId, { force: false });
          buildStatus = built.buildStatus;
        } catch (err) {
          buildStatus = "failed";
          buildError = app.settings.redact(err instanceof Error ? err.message : String(err));
        }
      }
    }

    json(res, 201, {
      ok: true,
      agentId: plan.agent.id,
      environmentId: savedEnvId ?? null,
      skillName: savedSkillName ?? null,
      attachedVaultIds,
      skippedVaults,
      buildStatus,
      buildError,
    });
    return true;
  }

  // --- Runtime Providers (Pluggable SPI Discovery) ---
  if (method === "GET" && path === "/api/runtime/providers") {
    json(res, 200, {
      providers: app.runtime.listProviders(),
    });
    return true;
  }

  // --- Runtime Workers & Join Tokens ---
  if (method === "GET" && path === "/api/runtime/workers") {
    json(res, 200, {
      workers: app.store.runtimeWorkers.listWorkers(),
      tokens: app.settings.listWorkerTokens(),
      health: app.runtime.health(),
    });
    return true;
  }
  if (method === "POST" && path === "/api/runtime/worker-tokens") {
    const body = z
      .object({
        name: z.string().trim().min(1).max(100),
        labels: LabelsSchema.default({}),
      })
      .parse(await readJson(req));
    const created = app.settings.createWorkerToken(body.name, body.labels);
    app.events.emit({
      scope: "system",
      kind: "settings",
      summary: `Worker join token ${created.record.name} created`,
    });
    json(res, 201, created);
    return true;
  }
  if (method === "DELETE" && /^\/api\/runtime\/worker-tokens\/[a-zA-Z0-9_-]+$/.test(path)) {
    const id = path.split("/")[4]!;
    app.settings.revokeWorkerToken(id);
    json(res, 200, { ok: true, tokens: app.settings.listWorkerTokens() });
    return true;
  }
  if (method === "DELETE" && /^\/api\/runtime\/workers\/[a-zA-Z0-9_-]+$/.test(path)) {
    const id = path.split("/")[4]!;
    const ok = app.store.runtimeWorkers.deleteWorker(id);
    json(res, ok ? 200 : 404, ok ? { ok: true } : { error: "Worker not found" });
    return true;
  }

  // --- Cross-Session Memory Store ---
  if (method === "GET" && path === "/api/memory") {
    const ns = url.searchParams.get("namespace") ?? undefined;
    json(res, 200, { entries: app.store.memory.listLatest(ns) });
    return true;
  }
  if (method === "PUT" && path === "/api/memory") {
    const body = z
      .object({
        namespace: z.string().trim().regex(/^[a-zA-Z0-9:_-]{1,80}$/),
        path: z.string().trim().min(1).max(200),
        content: z.string().max(200_000),
      })
      .parse(await readJson(req));
    if (!isSafeMemoryPath(body.path)) throw new HttpError(400, "Invalid memory path");
    const entry = app.store.memory.put({
      namespace: body.namespace,
      path: body.path,
      content: body.content,
      updatedBy: "owner",
    });
    json(res, 200, { entry });
    return true;
  }
  if (method === "DELETE" && path === "/api/memory") {
    const body = z
      .object({
        namespace: z.string().trim().regex(/^[a-zA-Z0-9:_-]{1,80}$/),
        path: z.string().trim().min(1).max(200),
      })
      .parse(await readJson(req));
    if (!isSafeMemoryPath(body.path)) throw new HttpError(400, "Invalid memory path");
    const ok = app.store.memory.deletePath(body.namespace, body.path);
    json(res, ok ? 200 : 404, ok ? { ok: true } : { error: "Memory entry not found" });
    return true;
  }

  return false;
}

function assignEnvironmentToAgents(
  app: App,
  envId: string,
  agentIds: string[],
  removing = false,
): void {
  const requested = new Set(agentIds);
  for (const { spec, active } of app.store.catalog.listDefinitions()) {
    if (!active && !removing) continue;
    const grant = requested.delete(spec.id);
    if (grant && spec.environmentId !== envId) {
      app.store.catalog.upsertDefinition({ ...spec, environmentId: envId }, active);
    } else if (!grant && spec.environmentId === envId) {
      const next = { ...spec };
      delete next.environmentId;
      app.store.catalog.upsertDefinition(next, active);
    }
  }
}

function assignVaultToAgents(
  app: App,
  vaultId: string,
  agentIds: string[],
  removing = false,
): void {
  const requested = new Set(agentIds);
  for (const { spec, active } of app.store.catalog.listDefinitions()) {
    if (!active && !removing) continue;
    const grant = requested.delete(spec.id);
    const current = spec.vaultIds ?? [];
    if (current.includes(vaultId) === grant) continue;
    const nextVaults = grant
      ? [...current, vaultId]
      : current.filter((v) => v !== vaultId);
    const next = { ...spec };
    if (nextVaults.length) next.vaultIds = nextVaults;
    else delete next.vaultIds;
    app.store.catalog.upsertDefinition(next, active);
  }
}
