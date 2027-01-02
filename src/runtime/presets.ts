import type { EnvironmentSpec } from "../types.js";

export interface EnvironmentPreset {
  id: string;
  name: string;
  description: string;
  spec: EnvironmentSpec;
}

/** Built-in production-ready Environment templates for one-click setup in Console. */
export const ENVIRONMENT_PRESETS: EnvironmentPreset[] = [
  {
    id: "github-review",
    name: "GitHub PR Review",
    description:
      "Hardened isolated container for reviewing GitHub PRs with git, ripgrep, jq, curl, and gh CLI. Mounts repo read-only for read-only review agents.",
    spec: {
      kind: "docker",
      baseImage: "alpine:3.20",
      packages: {
        apt: ["ca-certificates", "git", "curl", "jq", "ripgrep", "github-cli"],
        pip: [],
        npm: [],
      },
      env: { TZ: "UTC", GH_PAGER: "cat" },
      cliProbes: [
        { name: "git", command: "git --version", description: "Git CLI" },
        { name: "rg", command: "rg --version | head -n 1", description: "Fast code search" },
        { name: "gh", command: "gh --version | head -n 1", description: "GitHub CLI" },
        { name: "jq", command: "jq --version", description: "JSON processor" },
      ],
      network: {
        policy: "egress-allowlist",
        allowDomains: ["api.github.com", "github.com"],
      },
      resources: { cpu: 1, memoryMb: 768, pidsMax: 128, diskGb: 5 },
      lifecycle: { mode: "ephemeral", idlePauseSec: 300, warmPoolSize: 0 },
    },
  },
  {
    id: "minimal",
    name: "Minimal Shell",
    description: "Lightweight isolated container with git, ripgrep, jq, and curl.",
    spec: {
      kind: "docker",
      baseImage: "debian:bookworm-slim",
      packages: {
        apt: ["ca-certificates", "git", "curl", "jq", "ripgrep"],
        pip: [],
        npm: [],
      },
      env: { TZ: "UTC" },
      cliProbes: [
        { name: "git", command: "git --version", description: "Version control" },
        { name: "rg", command: "rg --version | head -n 1", description: "Fast code search" },
        { name: "jq", command: "jq --version", description: "JSON processor" },
      ],
      network: {
        policy: "egress-allowlist",
        allowDomains: ["api.github.com", "github.com"],
      },
      resources: { cpu: 1, memoryMb: 512, pidsMax: 128, diskGb: 5 },
      lifecycle: { mode: "ephemeral", idlePauseSec: 300, warmPoolSize: 0 },
    },
  },
  {
    id: "coding-polyglot",
    name: "Coding Polyglot",
    description: "Isolated engineering container with Node.js 22, Python 3, git, ripgrep, and build tools.",
    spec: {
      kind: "docker",
      baseImage: "node:22-bookworm-slim",
      packages: {
        apt: ["ca-certificates", "git", "curl", "jq", "ripgrep", "python3", "python3-pip", "openssh-client"],
        pip: ["pytest"],
        npm: ["tsx"],
      },
      env: {
        NODE_ENV: "development",
        PIP_DISABLE_PIP_VERSION_CHECK: "1",
      },
      cliProbes: [
        { name: "node", command: "node -v", description: "Node.js runtime" },
        { name: "npm", command: "npm -v", description: "Node package manager" },
        { name: "python3", command: "python3 --version", description: "Python runtime" },
        { name: "git", command: "git --version", description: "Git CLI" },
        { name: "rg", command: "rg --version | head -n 1", description: "Ripgrep" },
      ],
      network: {
        policy: "egress-allowlist",
        allowDomains: [
          "api.github.com",
          "github.com",
          "registry.npmjs.org",
          "pypi.org",
          "files.pythonhosted.org",
        ],
      },
      resources: { cpu: 2, memoryMb: 2048, pidsMax: 256, diskGb: 15 },
      lifecycle: { mode: "ephemeral", idlePauseSec: 300, warmPoolSize: 0 },
    },
  },
  {
    id: "data-python",
    name: "Data & Analytics (Python)",
    description: "Python 3.12 runtime with pandas, duckdb, httpx, and PostgreSQL client for data analysis.",
    spec: {
      kind: "docker",
      baseImage: "python:3.12-slim-bookworm",
      packages: {
        apt: ["ca-certificates", "git", "curl", "jq", "postgresql-client"],
        pip: ["pandas", "duckdb", "httpx", "openpyxl"],
        npm: [],
      },
      env: {
        PYTHONUNBUFFERED: "1",
        PIP_DISABLE_PIP_VERSION_CHECK: "1",
      },
      cliProbes: [
        { name: "python3", command: "python3 --version", description: "Python 3.12" },
        { name: "psql", command: "psql --version", description: "PostgreSQL CLI" },
        {
          name: "pandas",
          command: "python3 -c 'import pandas, duckdb; print(f\"pandas {pandas.__version__}, duckdb {duckdb.__version__}\")'",
          description: "Data libraries",
        },
      ],
      network: {
        policy: "egress-allowlist",
        allowDomains: ["pypi.org", "files.pythonhosted.org"],
      },
      resources: { cpu: 2, memoryMb: 2048, pidsMax: 256, diskGb: 15 },
      lifecycle: { mode: "persistent", idlePauseSec: 600, warmPoolSize: 0 },
    },
  },
  {
    id: "ops-sre",
    name: "Ops & Diagnostics",
    description: "SRE environment with network diagnostics, SSH, jq, and optional intranet/VPC access.",
    spec: {
      kind: "docker",
      baseImage: "ubuntu:24.04",
      packages: {
        apt: ["ca-certificates", "curl", "jq", "dnsutils", "iputils-ping", "openssh-client", "git"],
        pip: [],
        npm: [],
      },
      env: { TZ: "UTC" },
      cliProbes: [
        { name: "curl", command: "curl --version | head -n 1", description: "HTTP diagnostics" },
        { name: "dig", command: "dig -v 2>&1 | head -n 1", description: "DNS lookup" },
        { name: "jq", command: "jq --version", description: "JSON processor" },
      ],
      network: {
        policy: "intranet",
        allowDomains: ["api.github.com"],
        allowCidrs: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"],
      },
      resources: { cpu: 1, memoryMb: 1024, pidsMax: 128, diskGb: 10 },
      lifecycle: { mode: "persistent", idlePauseSec: 600, warmPoolSize: 0 },
    },
  },
];
