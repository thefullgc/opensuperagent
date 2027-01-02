import { createHash } from "node:crypto";
import { z } from "zod";
import type { CliProbeResult, EnvironmentSpec } from "../types.js";

const safePkgName = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[a-zA-Z0-9@][a-zA-Z0-9@._/:+=~^-]*$/, "Invalid package name")
  .refine((v) => !v.includes(".."), "Package name must not contain '..'");

const safeBaseImage = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/@-]*$/, "Invalid OCI image reference")
  .refine((v) => !v.includes(".."), "Image reference must not contain '..'");

const safeDomainPattern = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine(
    (v) =>
      v !== "*" &&
      !/[:/@\s]/.test(v) &&
      /^(\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(
        v,
      ),
    "Invalid domain allowlist entry (use hostnames like api.github.com or *.example.com)",
  );

const safeIpv4Cidr = z
  .string()
  .trim()
  .max(64)
  .refine((v) => {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(v);
    if (!m) return false;
    const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    const prefix = Number(m[5]);
    return octets.every((o) => o >= 0 && o <= 255) && prefix >= 1 && prefix <= 32;
  }, "Invalid IPv4 CIDR (e.g. 10.0.0.0/8; /0 is not permitted)");

export const CliProbeSpecSchema = z.object({
  name: z.string().trim().min(1).max(60),
  command: z.string().trim().min(1).max(400),
  description: z.string().trim().max(240).optional(),
});

const ProviderConfigValueSchema = z.union([
  z.string().max(1000),
  z.number().finite(),
  z.boolean(),
  z.array(z.string().max(500)).max(50),
]);

export const EnvironmentSpecSchema = z.object({
  /** Runtime provider kind (built-in: "docker", "remote"; extensible: "k8s", "microvm", etc.). */
  kind: z
    .string()
    .trim()
    .regex(/^[a-z][a-z0-9_-]{1,31}$/, "Invalid runtime provider kind")
    .default("docker"),
  baseImage: safeBaseImage,
  packages: z
    .object({
      apt: z.array(safePkgName).max(100).default([]),
      pip: z.array(safePkgName).max(100).default([]),
      npm: z.array(safePkgName).max(100).default([]),
    })
    .optional(),
  setupScript: z.string().max(32_000).optional(),
  startupScript: z.string().max(16_000).optional(),
  env: z
    .record(z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/), z.string().max(8000))
    .refine((r) => Object.keys(r).length <= 100, "Too many environment variables (max 100)")
    .optional(),
  cliProbes: z.array(CliProbeSpecSchema).max(30).optional(),
  network: z
    .object({
      policy: z.enum(["none", "egress-allowlist", "intranet", "full"]).default("egress-allowlist"),
      allowDomains: z.array(safeDomainPattern).max(200).optional(),
      allowCidrs: z.array(safeIpv4Cidr).max(50).optional(),
    })
    .default({ policy: "egress-allowlist" }),
  resources: z
    .object({
      cpu: z.number().min(0.25).max(64).default(2),
      memoryMb: z.number().int().min(128).max(131_072).default(1024),
      pidsMax: z.number().int().min(32).max(4096).default(256),
      diskGb: z.number().min(1).max(500).default(10),
    })
    .default({ cpu: 2, memoryMb: 1024, pidsMax: 256, diskGb: 10 }),
  lifecycle: z
    .object({
      mode: z.enum(["ephemeral", "warm-pool", "persistent"]).default("ephemeral"),
      idlePauseSec: z.number().int().min(30).max(86_400).default(300),
      warmPoolSize: z.number().int().min(0).max(10).default(0),
    })
    .default({ mode: "ephemeral", idlePauseSec: 300, warmPoolSize: 0 }),
  workerSelector: z
    .record(z.string().trim().min(1).max(60), z.string().trim().min(1).max(120))
    .refine((r) => Object.keys(r).length <= 32, "Too many workerSelector labels (max 32)")
    .optional(),
  /** Provider-specific options (e.g. Docker runtimeClass=kata/runsc, K8s namespace/serviceAccount/runtimeClassName, MicroVM kernel/virtiofs). */
  providerConfig: z
    .record(
      z.string().trim().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/),
      ProviderConfigValueSchema,
    )
    .refine((r) => Object.keys(r).length <= 32, "Too many providerConfig keys (max 32)")
    .optional(),
});

export const EnvironmentUpsertSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000).default(""),
  spec: EnvironmentSpecSchema,
});

/**
 * Deterministic hash over image-affecting fields (baseImage, packages, setupScript).
 * Changes to env vars, network policy, or resource limits do NOT force an image rebuild.
 */
export function computeEnvironmentHash(spec: EnvironmentSpec): string {
  const canonical = {
    kind: spec.kind,
    baseImage: spec.baseImage,
    apt: [...(spec.packages?.apt ?? [])].sort(),
    pip: [...(spec.packages?.pip ?? [])].sort(),
    npm: [...(spec.packages?.npm ?? [])].sort(),
    setupScript: (spec.setupScript ?? "").trim(),
  };
  return createHash("sha256")
    .update(JSON.stringify(canonical))
    .digest("hex")
    .slice(0, 12);
}

/**
 * Full runtime boot hash (includes image hash + network, env, resources, startupScript, providerConfig)
 * used to invalidate pre-warmed sandbox slots whenever ANY security or runtime policy changes.
 */
export function computeRuntimeBootHash(spec: EnvironmentSpec): string {
  const canonical = {
    specHash: computeEnvironmentHash(spec),
    network: {
      policy: spec.network.policy,
      allowDomains: [...(spec.network.allowDomains ?? [])].sort(),
      allowCidrs: [...(spec.network.allowCidrs ?? [])].sort(),
    },
    env: Object.entries(spec.env ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    resources: spec.resources,
    startupScript: (spec.startupScript ?? "").trim(),
    providerConfig: Object.entries(spec.providerConfig ?? {}).sort(([a], [b]) =>
      a.localeCompare(b),
    ),
  };
  return createHash("sha256")
    .update(JSON.stringify(canonical))
    .digest("hex")
    .slice(0, 16);
}

export function imageTagForEnvironment(envId: string, specHash: string): string {
  const safeId = envId.toLowerCase().replace(/[^a-z0-9._-]/g, "-");
  return `osa-env/${safeId}:${specHash}`;
}

export function needsImageBuild(spec: EnvironmentSpec): boolean {
  const pkgs = spec.packages;
  return Boolean(
    pkgs?.apt?.length ||
      pkgs?.pip?.length ||
      pkgs?.npm?.length ||
      spec.setupScript?.trim(),
  );
}

/** Generate a deterministic Dockerfile from an EnvironmentSpec. */
export function generateDockerfile(rawSpec: EnvironmentSpec): string {
  const spec = EnvironmentSpecSchema.parse(rawSpec);
  const lines: string[] = [
    `# Auto-generated by OpenSuperAgent Environment Builder`,
    `FROM ${spec.baseImage}`,
    `ENV DEBIAN_FRONTEND=noninteractive`,
  ];

  const apt = spec.packages?.apt ?? [];
  if (apt.length > 0) {
    const joined = apt.map(shellQuote).join(" ");
    lines.push(
      `RUN if command -v apt-get >/dev/null 2>&1; then ` +
        `apt-get update && apt-get install -y --no-install-recommends -- ${joined} && rm -rf /var/lib/apt/lists/*; ` +
        `elif command -v apk >/dev/null 2>&1; then ` +
        `apk add --no-cache -- ${joined}; ` +
        `else echo "No supported system package manager (apt-get/apk)" >&2 && exit 1; fi`,
    );
  }

  const pip = spec.packages?.pip ?? [];
  if (pip.length > 0) {
    const joined = pip.map(shellQuote).join(" ");
    lines.push(
      `RUN if ! (command -v pip3 || command -v pip) >/dev/null 2>&1; then ` +
        `if command -v apk >/dev/null 2>&1; then apk add --no-cache python3 py3-pip; ` +
        `elif command -v apt-get >/dev/null 2>&1; then apt-get update && apt-get install -y --no-install-recommends python3-pip && rm -rf /var/lib/apt/lists/*; fi; ` +
        `fi && ` +
        `(pip3 install --no-cache-dir --break-system-packages -- ${joined} 2>/dev/null || ` +
        `pip3 install --no-cache-dir -- ${joined} || pip install --no-cache-dir -- ${joined})`,
    );
  }

  const npm = spec.packages?.npm ?? [];
  if (npm.length > 0) {
    const joined = npm.map(shellQuote).join(" ");
    lines.push(`RUN npm install -g --no-audit --no-fund -- ${joined}`);
  }

  if (spec.setupScript?.trim()) {
    const scriptB64 = Buffer.from(spec.setupScript, "utf8").toString("base64");
    lines.push(
      `RUN printf '%s' ${shellQuote(scriptB64)} | base64 -d > /tmp/osa-setup.sh && ` +
        `chmod +x /tmp/osa-setup.sh && sh /tmp/osa-setup.sh && rm -f /tmp/osa-setup.sh`,
    );
  }

  lines.push(`RUN mkdir -p /work /home/agent /run/secrets`);
  lines.push(`WORKDIR /work`);
  return `${lines.join("\n")}\n`;
}

export function formatRuntimeCapabilitiesPrompt(input: {
  environmentName: string;
  environmentId: string;
  providerKind?: string;
  providerName?: string;
  isolationLevel?: string;
  networkPolicy: string;
  allowDomains?: string[];
  readOnlyWorkspace?: boolean;
  isRemote?: boolean;
  probes: readonly CliProbeResult[];
  secretFiles?: readonly string[];
  proxyEnvVars?: readonly string[];
}): string {
  const modeLabel = input.providerName
    ? `${input.providerName}${input.isolationLevel ? ` (${input.isolationLevel})` : ""}${input.isRemote ? " — use _remote_read/_remote_write/_remote_edit or shell inside /work" : ""}`
    : input.isRemote
      ? "remote HA worker (use _remote_read/_remote_write/_remote_edit or shell inside /work)"
      : "local isolated Docker sandbox";
  const parts: string[] = [
    `\n\n## Isolated Runtime Environment`,
    `- Environment: ${input.environmentName} (${input.environmentId})`,
    `- Runtime provider: ${modeLabel}`,
    `- Workspace mount: ${input.readOnlyWorkspace ? "read-only (/work mounted :ro — edits are kernel-blocked)" : "read-write (/work)"}`,
    `- Network policy: ${input.networkPolicy}${input.allowDomains?.length ? ` (allowed: ${input.allowDomains.join(", ")})` : ""}`,
  ];
  if (input.probes.length > 0) {
    parts.push("- Verified CLIs in this environment:");
    for (const p of input.probes) {
      const status = p.available ? `available (${p.output.slice(0, 120) || "ok"})` : "unavailable";
      parts.push(`  - ${p.name}: ${status}${p.description ? ` — ${p.description}` : ""}`);
    }
  }
  if (input.proxyEnvVars?.length) {
    parts.push(
      `- Scoped proxy-backed credentials injected as env vars: ${input.proxyEnvVars.join(", ")} (real keys are substituted only at the egress boundary for allowed domains).`,
    );
  }
  if (input.secretFiles?.length) {
    parts.push(
      `- Read-only secret files mounted under /run/secrets/: ${input.secretFiles.join(", ")}`,
    );
  }
  return parts.join("\n");
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
