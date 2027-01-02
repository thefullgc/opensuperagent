import { Tabs } from "radix-ui";
import { useConfirm } from "@/components/ui/form-context";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  ArrowClockwiseIcon,
  CubeIcon,
  HardDrivesIcon,
  PauseIcon,
  PencilSimpleIcon,
  PlayIcon,
  PlusIcon,
  RobotIcon,
  TerminalWindowIcon,
  TrashIcon,
  WrenchIcon,
  CopyIcon,
  BrainIcon,
  CodeIcon,
  MagnifyingGlassIcon,
} from "@phosphor-icons/react";
import {
  api,
  type CliProbeSpec,
  type EnvironmentInfo,
  type EnvironmentPreset,
  type EnvironmentSpec,
  type MemoryEntryInfo,
  type Overview,
  type RuntimeHealthInfo,
  type RuntimeProviderDescriptorInfo,
  type RuntimeWorkerInfo,
  type SandboxInfo,
  type WorkerTokenInfo,
} from "../api";
import { t as tr, useLocale } from "../i18n";
import { time } from "../lib/presentation";
import { PageHeading, EmptyState, SectionTitle } from "../components/shared";
import { Button } from "../components/ui/button";
import { Select } from "../components/ui/select";
import { Checkbox } from "../components/ui/checkbox";
import { EditorDialog } from "../components/ui/editor-dialog";

type SubTab = "environments" | "sandboxes" | "workers" | "memory";

function defaultSpec(): EnvironmentSpec {
  return {
    kind: "docker",
    baseImage: "node:22-bookworm-slim",
    packages: { apt: ["ca-certificates", "git", "curl", "jq", "ripgrep"], pip: [], npm: [] },
    setupScript: "",
    startupScript: "",
    env: {},
    cliProbes: [{ name: "git", command: "git --version", description: "Git CLI" }],
    network: { policy: "egress-allowlist", allowDomains: ["api.github.com", "github.com"], allowCidrs: [] },
    resources: { cpu: 2, memoryMb: 1024, pidsMax: 256, diskGb: 10 },
    lifecycle: { mode: "ephemeral", idlePauseSec: 300, warmPoolSize: 0 },
    workerSelector: {},
  };
}

function parseKvLines(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

function formatKvLines(map?: Record<string, string>): string {
  if (!map) return "";
  return Object.entries(map)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

function parseList(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function EnvironmentsPage({
  data,
  notify,
  onChanged,
  onAgent,
  onTask,
}: {
  data: Overview;
  notify: (message: string, error?: boolean) => void;
  onChanged: () => void;
  onAgent: (id: string) => void;
  onTask: (id: string) => void;
}) {
  useLocale();
  const ask = useConfirm();
  const [subTab, setSubTab] = useState<SubTab>("environments");
  const [envs, setEnvs] = useState<EnvironmentInfo[]>([]);
  const [presets, setPresets] = useState<EnvironmentPreset[]>([]);
  const [health, setHealth] = useState<RuntimeHealthInfo | null>(null);
  const [sandboxes, setSandboxes] = useState<SandboxInfo[]>([]);
  const [workers, setWorkers] = useState<RuntimeWorkerInfo[]>([]);
  const [tokens, setTokens] = useState<WorkerTokenInfo[]>([]);
  const [memoryEntries, setMemoryEntries] = useState<MemoryEntryInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [expanded, setExpanded] = useState("");
  const [editing, setEditing] = useState<{
    env?: EnvironmentInfo;
    preset?: EnvironmentPreset;
  } | null>(null);
  const [execTarget, setExecTarget] = useState<string>("");
  const [execCmd, setExecCmd] = useState("uname -a && env | sort | head -n 30");
  const [execOutput, setExecOutput] = useState<{
    exitCode: number | null;
    output: string;
  } | null>(null);
  const [dockerfiles, setDockerfiles] = useState<Record<string, string>>({});
  const [deltaView, setDeltaView] = useState<{
    sandboxId: string;
    installedBins: string[];
    diffSummary: string[];
  } | null>(null);
  const [promoteApt, setPromoteApt] = useState("");
  const [promotePip, setPromotePip] = useState("");
  const [promoteNpm, setPromoteNpm] = useState("");
  const [promoteRebuild, setPromoteRebuild] = useState(true);
  const [tokenName, setTokenName] = useState("");
  const [tokenLabels, setTokenLabels] = useState("zone=vpc");
  const [createdToken, setCreatedToken] = useState<{ token: string; labels: string } | null>(null);
  const [memNs, setMemNs] = useState("global");
  const [memPath, setMemPath] = useState("");
  const [memContent, setMemContent] = useState("");

  const loadAll = useCallback(async () => {
    try {
      const [envRes, sbxRes, wrkRes, memRes] = await Promise.all([
        api.environments(),
        api.sandboxes(),
        api.runtimeWorkers(),
        api.memory(),
      ]);
      setEnvs(envRes.environments);
      setPresets(envRes.presets);
      setHealth(envRes.health);
      setSandboxes(sbxRes.sandboxes);
      setWorkers(wrkRes.workers);
      setTokens(wrkRes.tokens);
      setMemoryEntries(memRes.entries);
    } catch (e) {
      notify(String(e), true);
    } finally {
      setLoading(false);
    }
  }, [notify]);

  useEffect(() => {
    void Promise.resolve().then(loadAll);
  }, [loadAll, data.generatedAt]);

  async function buildEnv(id: string, force = false) {
    setBusy(id);
    try {
      const res = await api.buildEnvironment(id, force);
      notify(tr("runtime.buildReady", { v0: res.environment.builtImage ?? id }));
      await loadAll();
      setExpanded(id);
    } catch (e) {
      notify(String(e), true);
      await loadAll();
    } finally {
      setBusy("");
    }
  }

  async function deleteEnv(env: EnvironmentInfo) {
    if (
      !(await ask({
        message: tr("runtime.deleteEnvConfirm", { v0: env.name }),
        action: tr("ui.remove"),
        danger: true,
      }))
    )
      return;
    setBusy(env.id);
    try {
      await api.deleteEnvironment(env.id);
      notify(tr("runtime.envDeleted"));
      await loadAll();
      onChanged();
    } catch (e) {
      notify(String(e), true);
    } finally {
      setBusy("");
    }
  }

  async function sandboxAction(
    id: string,
    action: "pause" | "resume" | "destroy",
  ) {
    if (action === "destroy") {
      if (
        !(await ask({
          message: tr("runtime.confirmDestroy", { v0: id }),
          action: tr("runtime.destroy"),
          danger: true,
        }))
      )
        return;
    }
    setBusy(id);
    try {
      if (action === "pause") await api.pauseSandbox(id);
      else if (action === "resume") await api.resumeSandbox(id);
      else {
        await api.destroySandbox(id);
        if (execTarget === id) {
          setExecTarget("");
          setExecOutput(null);
        }
        if (deltaView?.sandboxId === id) setDeltaView(null);
      }
      notify(tr("runtime.sandboxUpdated"));
      await loadAll();
    } catch (e) {
      notify(String(e), true);
    } finally {
      setBusy("");
    }
  }

  async function runDiagnosticExec(e: FormEvent) {
    e.preventDefault();
    if (!execTarget || !execCmd.trim()) return;
    setBusy("exec");
    try {
      const res = await api.execSandbox(execTarget, execCmd.trim());
      setExecOutput({ exitCode: res.exitCode, output: res.output });
    } catch (err) {
      notify(String(err), true);
    } finally {
      setBusy("");
    }
  }

  async function mintWorkerToken(e: FormEvent) {
    e.preventDefault();
    if (!tokenName.trim()) return;
    setBusy("token");
    try {
      const parsedLabels = parseKvLines(tokenLabels.replace(/,/g, "\n"));
      const res = await api.createWorkerToken(tokenName.trim(), parsedLabels);
      const canonicalLabels = Object.entries(parsedLabels)
        .map(([k, v]) => `${k}=${v}`)
        .join(",");
      setCreatedToken({ token: res.token, labels: canonicalLabels });
      setTokenName("");
      notify(tr("runtime.tokenCreated"));
      await loadAll();
    } catch (err) {
      notify(String(err), true);
    } finally {
      setBusy("");
    }
  }

  async function saveMemory(e: FormEvent) {
    e.preventDefault();
    if (!memNs.trim() || !memPath.trim()) return;
    setBusy("memory");
    try {
      await api.saveMemory({
        namespace: memNs.trim(),
        path: memPath.trim(),
        content: memContent,
      });
      setMemPath("");
      setMemContent("");
      notify(tr("runtime.memorySaved"));
      await loadAll();
    } catch (err) {
      notify(String(err), true);
    } finally {
      setBusy("");
    }
  }

  const unconfiguredPresets = presets.filter(
    (p) => !envs.some((e) => e.id === p.id),
  );
  const workerJoinCommand = createdToken
    ? `OPENSUPERAGENT_WORKER_TOKEN='${createdToken.token}' opensuperagent worker --server '${location.origin}'${
        createdToken.labels ? ` --labels '${createdToken.labels}'` : ""
      }`
    : "";

  return (
    <>
      <PageHeading
        eyebrow="RUNTIME / ISOLATION & HA"
        title={tr("runtime.title")}
        description={tr("runtime.description")}
        action={
          <span className="heading-actions">
            {health && (
              <span className="subtle-tag">
                <HardDrivesIcon size={15} />
                {(() => {
                  const ready = health.providers.filter((p) => p.health.available);
                  if (ready.length === 0) return tr("runtime.providersUnavailable");
                  const summary = ready
                    .map((p) => `${p.displayName}${p.health.version ? ` ${p.health.version}` : ""}`)
                    .join(" · ");
                  return `${summary} · ${health.activeSandboxes} ${tr("runtime.running")}`;
                })()}
              </span>
            )}
            <Button
              variant="outline"
              size="sm"
              onClick={() => void loadAll()}
              disabled={!!busy}
            >
              <ArrowClockwiseIcon />
              {tr("shell.refresh")}
            </Button>
            <Button
              disabled={!!busy}
              onClick={() => setEditing({})}
            >
              <PlusIcon />
              {tr("runtime.addEnv")}
            </Button>
          </span>
        }
      />

      <section className="panel">
        <div className="list-toolbar app-toolbar">
          <div className="app-filters">
            {(
              [
                ["environments", tr("runtime.tabEnvs") + ` ${envs.length}`],
                ["sandboxes", tr("runtime.tabSandboxes") + ` ${sandboxes.length}`],
                ["workers", tr("runtime.tabWorkers") + ` ${workers.length}`],
                ["memory", tr("runtime.tabMemory") + ` ${memoryEntries.length}`],
              ] as [SubTab, string][]
            ).map(([key, label]) => (
              <button
                key={key}
                aria-pressed={subTab === key}
                onClick={() => setSubTab(key)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {loading ? (
          <EmptyState title={tr("shell.loading")} />
        ) : subTab === "environments" ? (
          <div className="skills-list">
            {envs.map((env) => {
              const agents = data.definitions.filter(
                (d) => d.environmentId === env.id,
              );
              const open = expanded === env.id;
              return (
                <div key={env.id}>
                  <div className="skill-row app-row">
                    <button
                      className="skill-main"
                      aria-expanded={open}
                      onClick={() => setExpanded(open ? "" : env.id)}
                    >
                      <span className="object-icon teal">
                        <CubeIcon size={24} />
                      </span>
                      <span>
                        <strong>{env.name}</strong>
                        <small className={"app-state " + (env.buildStatus === "ready" ? "connected" : env.buildStatus === "failed" ? "failed" : "idle")}>
                          {env.spec.kind} · {env.buildStatus} · {env.spec.network.policy}
                        </small>
                        <p>
                          {env.description || env.spec.baseImage}
                        </p>
                      </span>
                    </button>
                    <div className="skill-references">
                      <small>
                        {agents.length
                          ? tr("extensions.boundAgents")
                          : tr("apps.unassigned")}
                      </small>
                      <div>
                        {agents.map((a) => (
                          <button key={a.id} onClick={() => onAgent(a.id)}>
                            <RobotIcon />
                            {a.id}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="app-actions">
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={!!busy}
                        onClick={async () => {
                          setExpanded(env.id);
                          try {
                            const res = await api.environmentDockerfile(env.id);
                            setDockerfiles((prev) => ({ ...prev, [env.id]: res.dockerfile }));
                          } catch (err) {
                            notify(String(err), true);
                          }
                        }}
                      >
                        <CodeIcon />
                        Dockerfile
                      </Button>
                      {(() => {
                        const envProvider = health?.providers.find((p) => p.kind === env.spec.kind);
                        const canBuild = envProvider ? envProvider.capabilities.supportsImageBuild : true;
                        return canBuild ? (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={!!busy}
                            onClick={() => void buildEnv(env.id)}
                          >
                            <WrenchIcon />
                            {busy === env.id ? tr("runtime.building") : tr("runtime.build")}
                          </Button>
                        ) : null;
                      })()}
                      <Button
                        size="icon"
                        variant="ghost"
                        disabled={!!busy}
                        aria-label={tr("extensions.edit") + " " + env.name}
                        onClick={() => setEditing({ env })}
                      >
                        <PencilSimpleIcon />
                      </Button>
                      <Button
                        size="icon"
                        variant="ghost"
                        disabled={!!busy}
                        aria-label={tr("skills.delete") + " " + env.name}
                        onClick={() => void deleteEnv(env)}
                      >
                        <TrashIcon />
                      </Button>
                    </div>
                  </div>
                  {open && (
                    <div className="app-details">
                      <code>
                        id={env.id} · image={env.builtImage ?? env.spec.baseImage} · lifecycle={env.spec.lifecycle.mode} · cpu={env.spec.resources.cpu} · mem={env.spec.resources.memoryMb}MB
                      </code>
                      {!!env.spec.network.allowDomains?.length && (
                        <p>
                          {tr("runtime.allowDomains")}: {env.spec.network.allowDomains.join(", ")}
                        </p>
                      )}
                      {env.buildLog && (
                        <details className="tool-info">
                          <summary>{tr("runtime.buildLog")}</summary>
                          <pre>{env.buildLog}</pre>
                        </details>
                      )}
                      {dockerfiles[env.id] && (
                        <details className="tool-info" open>
                          <summary>Dockerfile</summary>
                          <pre>{dockerfiles[env.id]}</pre>
                        </details>
                      )}
                    </div>
                  )}
                </div>
              );
            })}

            {unconfiguredPresets.length > 0 && (
              <>
                <div className="app-details">
                  <strong>{tr("runtime.presetsHeading")}</strong>
                </div>
                {unconfiguredPresets.map((preset) => (
                  <div className="skill-row app-row" key={"preset-" + preset.id}>
                    <button
                      className="skill-main"
                      onClick={() => setEditing({ preset })}
                    >
                      <span className="object-icon">
                        <CubeIcon size={24} />
                      </span>
                      <span>
                        <strong>{preset.name}</strong>
                        <small className="app-state idle">
                          {preset.spec.baseImage} · {preset.spec.network.policy}
                        </small>
                        <p>{preset.description}</p>
                      </span>
                    </button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setEditing({ preset })}
                    >
                      <PlusIcon />
                      {tr("apps.configure")}
                    </Button>
                  </div>
                ))}
              </>
            )}
          </div>
        ) : subTab === "sandboxes" ? (
          <div className="skills-list">
            {sandboxes.length === 0 ? (
              <EmptyState title={tr("runtime.noSandboxes")} />
            ) : (
              sandboxes.map((sbx) => (
                <div key={sbx.id}>
                  <div className="skill-row app-row">
                    <div className="skill-main">
                      <span className="object-icon teal">
                        <TerminalWindowIcon size={24} />
                      </span>
                      <span>
                        <strong>{sbx.id}</strong>
                        <small
                          className={
                            "app-state " +
                            (sbx.status === "running"
                              ? "connected"
                              : sbx.status === "failed"
                                ? "failed"
                                : "idle")
                          }
                        >
                          {sbx.status} · {sbx.environmentId} · {sbx.provider}
                          {sbx.restartCount > 0 ? ` · healed ×${sbx.restartCount}` : ""}
                        </small>
                        <p>
                          {sbx.image ?? "-"} · {tr("runtime.lastActive")}: {time(sbx.lastActiveAt, true)}
                        </p>
                      </span>
                    </div>
                    <div className="app-actions">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => onTask(sbx.taskId)}
                      >
                        {sbx.taskId.slice(0, 14)}
                      </Button>
                      {(() => {
                        const sbxProvider = health?.providers.find((p) => p.kind === sbx.provider);
                        const supportsDelta = Boolean(sbxProvider?.capabilities.supportsDeltaInspect);
                        const supportsPause = sbxProvider?.capabilities.supportsPauseResume ?? true;
                        return (
                          <>
                            {sbx.status === "running" && (
                              <>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  disabled={!!busy}
                                  onClick={() => {
                                    setExecTarget(sbx.id);
                                    setExecOutput(null);
                                  }}
                                >
                                  <TerminalWindowIcon />
                                  Exec
                                </Button>
                                {supportsPause && (
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    disabled={!!busy}
                                    onClick={() => void sandboxAction(sbx.id, "pause")}
                                  >
                                    <PauseIcon />
                                    {tr("runtime.pause")}
                                  </Button>
                                )}
                              </>
                            )}
                            {(sbx.status === "running" || sbx.status === "paused") &&
                              supportsDelta && (
                                <Button
                                  variant="outline"
                                  size="sm"
                                  disabled={!!busy}
                                  onClick={async () => {
                                    setBusy(sbx.id);
                                    try {
                                      const delta = await api.sandboxDelta(sbx.id);
                                      setDeltaView({ sandboxId: sbx.id, ...delta });
                                    } catch (err) {
                                      notify(String(err), true);
                                    } finally {
                                      setBusy("");
                                    }
                                  }}
                                >
                                  <MagnifyingGlassIcon />
                                  {tr("runtime.inspectDelta")}
                                </Button>
                              )}
                            {sbx.status === "paused" && supportsPause && (
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={!!busy}
                                onClick={() => void sandboxAction(sbx.id, "resume")}
                              >
                                <PlayIcon />
                                {tr("runtime.resume")}
                              </Button>
                            )}
                          </>
                        );
                      })()}
                      {sbx.status !== "destroyed" && (
                        <Button
                          variant="ghost"
                          size="icon"
                          disabled={!!busy}
                          aria-label={tr("runtime.destroy")}
                          onClick={() => void sandboxAction(sbx.id, "destroy")}
                        >
                          <TrashIcon />
                        </Button>
                      )}
                    </div>
                  </div>
                  {(sbx.capabilities.length > 0 || sbx.lastError) && (
                    <div className="app-details">
                      {sbx.lastError && <p role="alert">{sbx.lastError}</p>}
                      {sbx.capabilities.length > 0 && (
                        <code>
                          {sbx.capabilities
                            .map((c) => `${c.name}:${c.available ? "ok" : "missing"}`)
                            .join(" · ")}
                        </code>
                      )}
                    </div>
                  )}
                </div>
              ))
            )}
            {execTarget && (
              <div className="app-details">
                <SectionTitle
                  title={`${tr("runtime.diagnosticExec")} · ${execTarget}`}
                  action={
                    <Button variant="ghost" size="sm" onClick={() => setExecTarget("")}>
                      ×
                    </Button>
                  }
                />
                <form onSubmit={(e) => void runDiagnosticExec(e)} className="settings-form">
                  <label>
                    Command
                    <input
                      value={execCmd}
                      onChange={(e) => setExecCmd(e.target.value)}
                      placeholder="sh -c ..."
                    />
                  </label>
                  <div className="heading-actions">
                    <Button type="submit" disabled={busy === "exec"}>
                      {tr("runtime.runCmd")}
                    </Button>
                  </div>
                </form>
                {execOutput && (
                  <pre>
                    {`exit=${execOutput.exitCode}\n${execOutput.output}`}
                  </pre>
                )}
              </div>
            )}
            {deltaView && (
              <div className="app-details">
                <SectionTitle
                  title={`${tr("runtime.inspectDelta")} · ${deltaView.sandboxId}`}
                  action={
                    <Button variant="ghost" size="sm" onClick={() => setDeltaView(null)}>
                      ×
                    </Button>
                  }
                />
                <p>
                  <strong>{tr("runtime.installedBins")}:</strong>{" "}
                  {deltaView.installedBins.length > 0 ? (
                    <span className="tag-list" style={{ display: "inline-flex", marginLeft: 6 }}>
                      {deltaView.installedBins.slice(0, 20).map((bin) => (
                        <button
                          key={bin}
                          type="button"
                          className="tag"
                          style={{ cursor: "pointer" }}
                          title={tr("runtime.clickToAddPkg")}
                          onClick={() =>
                            setPromoteApt((prev) =>
                              prev
                                ? prev.split(/[,\s]+/).includes(bin)
                                  ? prev
                                  : `${prev}, ${bin}`
                                : bin,
                            )
                          }
                        >
                          + {bin}
                        </button>
                      ))}
                    </span>
                  ) : (
                    <code>-</code>
                  )}
                </p>
                {deltaView.diffSummary.length > 0 && (
                  <details className="tool-info" open>
                    <summary>{tr("runtime.fsDelta")} ({deltaView.diffSummary.length})</summary>
                    <pre>{deltaView.diffSummary.join("\n")}</pre>
                  </details>
                )}
                <form
                  className="settings-form"
                  style={{ marginTop: 12 }}
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const apt = parseList(promoteApt);
                    const pip = parseList(promotePip);
                    const npm = parseList(promoteNpm);
                    if (!apt.length && !pip.length && !npm.length) return;
                    setBusy("promote");
                    try {
                      const res = await api.promoteSandboxDelta(deltaView.sandboxId, {
                        packages: { apt, pip, npm },
                        rebuild: promoteRebuild,
                      });
                      setPromoteApt("");
                      setPromotePip("");
                      setPromoteNpm("");
                      setDockerfiles((prev) => ({
                        ...prev,
                        [res.environment.id]: res.dockerfile,
                      }));
                      notify(
                        res.buildError
                          ? `${tr("runtime.promoteSaved", { v0: res.environment.id })} (${res.buildError})`
                          : tr("runtime.promoteSaved", { v0: res.environment.id }),
                        Boolean(res.buildError),
                      );
                      await loadAll();
                    } catch (err) {
                      notify(String(err), true);
                    } finally {
                      setBusy("");
                    }
                  }}
                >
                  <strong>{tr("runtime.promoteTitle")}</strong>
                  <div className="form-columns">
                    <label>
                      APT / APK
                      <input
                        value={promoteApt}
                        onChange={(e) => setPromoteApt(e.target.value)}
                        placeholder="jq, ripgrep"
                      />
                    </label>
                    <label>
                      pip
                      <input
                        value={promotePip}
                        onChange={(e) => setPromotePip(e.target.value)}
                        placeholder="duckdb"
                      />
                    </label>
                    <label>
                      npm
                      <input
                        value={promoteNpm}
                        onChange={(e) => setPromoteNpm(e.target.value)}
                        placeholder="tsx"
                      />
                    </label>
                  </div>
                  <div className="heading-actions">
                    <label className="check-row" style={{ marginRight: "auto" }}>
                      <Checkbox
                        checked={promoteRebuild}
                        onChange={(e) => setPromoteRebuild(e.target.checked)}
                      />
                      <span>{tr("runtime.promoteRebuild")}</span>
                    </label>
                    <Button
                      type="submit"
                      size="sm"
                      disabled={
                        busy === "promote" ||
                        (!promoteApt.trim() && !promotePip.trim() && !promoteNpm.trim())
                      }
                    >
                      {tr("runtime.promoteAction")}
                    </Button>
                  </div>
                </form>
              </div>
            )}
          </div>
        ) : subTab === "workers" ? (
          <div className="skills-list">
            {workers.length === 0 ? (
              <EmptyState title={tr("runtime.noWorkers")} />
            ) : (
              workers.map((w) => (
                <div className="skill-row app-row" key={w.id}>
                  <div className="skill-main">
                    <span className="object-icon teal">
                      <HardDrivesIcon size={24} />
                    </span>
                    <span>
                      <strong>{w.name}</strong>
                      <small className={"app-state " + (w.status === "online" ? "connected" : "failed")}>
                        {w.status} · {w.mode} · {w.activeLeases}/{w.capacity}
                      </small>
                      <p>
                        {Object.entries(w.labels)
                          .map(([k, v]) => `${k}=${v}`)
                          .join(" · ") || "-"}{" "}
                        · {time(w.lastHeartbeatAt, true)}
                      </p>
                    </span>
                  </div>
                  {w.mode === "remote" && (
                    <Button
                      variant="ghost"
                      size="icon"
                      disabled={!!busy}
                      aria-label={tr("ui.remove")}
                      onClick={async () => {
                        if (
                          !(await ask({
                            message: tr("runtime.confirmDeleteWorker", { v0: w.name }),
                            action: tr("ui.remove"),
                            danger: true,
                          }))
                        )
                          return;
                        setBusy(w.id);
                        try {
                          await api.deleteWorker(w.id);
                          await loadAll();
                        } catch (e) {
                          notify(String(e), true);
                        } finally {
                          setBusy("");
                        }
                      }}
                    >
                      <TrashIcon />
                    </Button>
                  )}
                </div>
              ))
            )}
            <div className="app-details">
              <SectionTitle title={tr("runtime.addRemoteWorker")} />
              <p>{tr("runtime.addRemoteWorkerHint")}</p>
              <form onSubmit={(e) => void mintWorkerToken(e)} className="settings-form">
                <div className="form-columns">
                  <label>
                    {tr("runtime.tokenName")}
                    <input
                      required
                      placeholder="vpc-prod-node"
                      value={tokenName}
                      onChange={(e) => setTokenName(e.target.value)}
                    />
                  </label>
                  <label>
                    {tr("runtime.workerLabels")}
                    <input
                      placeholder="zone=vpc,gpu=true"
                      value={tokenLabels}
                      onChange={(e) => setTokenLabels(e.target.value)}
                    />
                  </label>
                </div>
                <div className="heading-actions">
                  <Button type="submit" disabled={busy === "token"}>
                    <PlusIcon />
                    {tr("runtime.mintToken")}
                  </Button>
                </div>
              </form>
              {workerJoinCommand && (
                <div className="tool-info">
                  <p>{tr("runtime.tokenOnceHint")}</p>
                  <pre>{workerJoinCommand}</pre>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={async () => {
                      try {
                        if (!navigator.clipboard) throw new Error("Clipboard API unavailable");
                        await navigator.clipboard.writeText(workerJoinCommand);
                        notify(tr("runtime.copied"));
                      } catch {
                        notify(tr("runtime.copyFailed"), true);
                      }
                    }}
                  >
                    <CopyIcon />
                    {tr("runtime.copyCmd")}
                  </Button>
                </div>
              )}
              {tokens.length > 0 && (
                <div className="skills-list">
                  {tokens.map((tok) => (
                    <div className="skill-row" key={tok.id}>
                      <span>
                        <strong>{tok.name}</strong> · <code>{tok.tokenPrefix}…</code>
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={!!busy}
                        aria-label={tr("ui.remove") + " " + tok.name}
                        onClick={async () => {
                          if (
                            !(await ask({
                              message: tr("runtime.confirmRevokeToken", { v0: tok.name }),
                              action: tr("ui.remove"),
                              danger: true,
                            }))
                          )
                            return;
                          setBusy(tok.id);
                          try {
                            await api.deleteWorkerToken(tok.id);
                            await loadAll();
                          } catch (e) {
                            notify(String(e), true);
                          } finally {
                            setBusy("");
                          }
                        }}
                      >
                        <TrashIcon />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="skills-list">
            <div className="app-details">
              <SectionTitle title={tr("runtime.memoryAddTitle")} />
              <form onSubmit={(e) => void saveMemory(e)} className="settings-form">
                <div className="form-columns">
                  <label>
                    {tr("runtime.memoryNamespace")}
                    <input
                      required
                      value={memNs}
                      onChange={(e) => setMemNs(e.target.value)}
                      placeholder="global"
                    />
                  </label>
                  <label>
                    {tr("runtime.memoryPath")}
                    <input
                      required
                      value={memPath}
                      onChange={(e) => setMemPath(e.target.value)}
                      placeholder="notes/deploy-checklist.md"
                    />
                  </label>
                </div>
                <label>
                  {tr("runtime.memoryContent")}
                  <textarea
                    rows={4}
                    value={memContent}
                    onChange={(e) => setMemContent(e.target.value)}
                    placeholder={tr("runtime.memoryContentPlaceholder")}
                  />
                </label>
                <div className="heading-actions">
                  <Button type="submit" disabled={busy === "memory"}>
                    <BrainIcon />
                    {tr("runtime.saveMemory")}
                  </Button>
                </div>
              </form>
            </div>
            {memoryEntries.length === 0 ? (
              <EmptyState title={tr("runtime.noMemory")} />
            ) : (
              memoryEntries.map((m) => (
                <div className="skill-row app-row" key={m.id}>
                  <div className="skill-main">
                    <span className="object-icon">
                      <BrainIcon size={22} />
                    </span>
                    <span>
                      <strong>
                        {m.namespace}/{m.path}
                      </strong>
                      <small className="app-state idle">
                        v{m.version} · {m.updatedBy ?? "system"} · {time(m.createdAt, true)}
                      </small>
                      <p>{m.content.slice(0, 180)}</p>
                    </span>
                  </div>
                  <div className="heading-actions">
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={tr("extensions.edit")}
                      onClick={() => {
                        setMemNs(m.namespace);
                        setMemPath(m.path);
                        setMemContent(m.content);
                      }}
                    >
                      <PencilSimpleIcon />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      disabled={!!busy}
                      aria-label={tr("ui.remove")}
                      onClick={async () => {
                        if (
                          !(await ask({
                            message: tr("runtime.confirmDeleteMemory", { v0: `${m.namespace}/${m.path}` }),
                            action: tr("ui.remove"),
                            danger: true,
                          }))
                        )
                          return;
                        setBusy(m.id);
                        try {
                          await api.deleteMemory({ namespace: m.namespace, path: m.path });
                          await loadAll();
                        } catch (e) {
                          notify(String(e), true);
                        } finally {
                          setBusy("");
                        }
                      }}
                    >
                      <TrashIcon />
                    </Button>
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </section>

      {editing && (
        <EnvironmentEditor
          env={editing.env}
          preset={editing.preset}
          definitions={data.definitions}
          providers={health?.providers ?? []}
          onClose={() => setEditing(null)}
          onSaved={async () => {
            const savedId = editing.env?.id ?? editing.preset?.id;
            setEditing(null);
            if (savedId) {
              setDockerfiles((prev) => {
                const next = { ...prev };
                delete next[savedId];
                return next;
              });
            }
            notify(tr("runtime.envSaved"));
            await loadAll();
            onChanged();
          }}
        />
      )}
    </>
  );
}

function EnvironmentEditor({
  env,
  preset,
  definitions,
  providers,
  onClose,
  onSaved,
}: {
  env?: EnvironmentInfo;
  preset?: EnvironmentPreset;
  definitions: Overview["definitions"];
  providers: RuntimeProviderDescriptorInfo[];
  onClose: () => void;
  onSaved: () => void;
}) {
  useLocale();
  const initialSpec = env?.spec ?? preset?.spec ?? defaultSpec();
  const [tab, setTab] = useState("image");
  const [id, setId] = useState(env?.id ?? preset?.id ?? "");
  const [name, setName] = useState(env?.name ?? preset?.name ?? "");
  const [description, setDescription] = useState(
    env?.description ?? preset?.description ?? "",
  );
  const [kind, setKind] = useState<string>(initialSpec.kind);
  const [baseImage, setBaseImage] = useState(initialSpec.baseImage);
  const [aptPkgs, setAptPkgs] = useState((initialSpec.packages?.apt ?? []).join(", "));
  const [pipPkgs, setPipPkgs] = useState((initialSpec.packages?.pip ?? []).join(", "));
  const [npmPkgs, setNpmPkgs] = useState((initialSpec.packages?.npm ?? []).join(", "));
  const [setupScript, setSetupScript] = useState(initialSpec.setupScript ?? "");
  const [startupScript, setStartupScript] = useState(initialSpec.startupScript ?? "");
  const [envText, setEnvText] = useState(formatKvLines(initialSpec.env));
  const [networkPolicy, setNetworkPolicy] = useState(initialSpec.network.policy);
  const [allowDomains, setAllowDomains] = useState(
    (initialSpec.network.allowDomains ?? []).join("\n"),
  );
  const [allowCidrs, setAllowCidrs] = useState(
    (initialSpec.network.allowCidrs ?? []).join("\n"),
  );
  const [cpu, setCpu] = useState(String(initialSpec.resources.cpu ?? 2));
  const [memoryMb, setMemoryMb] = useState(String(initialSpec.resources.memoryMb ?? 1024));
  const [pidsMax, setPidsMax] = useState(String(initialSpec.resources.pidsMax ?? 256));
  const [lifecycleMode, setLifecycleMode] = useState(initialSpec.lifecycle.mode);
  const [idlePauseSec, setIdlePauseSec] = useState(
    String(initialSpec.lifecycle.idlePauseSec ?? 300),
  );
  const [warmPoolSize, setWarmPoolSize] = useState(
    String(Math.max(1, initialSpec.lifecycle.warmPoolSize || 1)),
  );
  const [cliProbes, setCliProbes] = useState<CliProbeSpec[]>(() =>
    initialSpec.cliProbes?.map((p) => ({ ...p })) ?? [],
  );
  const [workerSelector, setWorkerSelector] = useState(
    formatKvLines(initialSpec.workerSelector),
  );
  const [providerConfigText, setProviderConfigText] = useState(
    formatKvLines(
      initialSpec.providerConfig
        ? Object.fromEntries(
            Object.entries(initialSpec.providerConfig).map(([k, v]) => [
              k,
              Array.isArray(v) ? v.join(",") : String(v),
            ]),
          )
        : undefined,
    ),
  );
  const [agentIds, setAgentIds] = useState<string[]>(() =>
    env
      ? definitions.filter((d) => d.environmentId === env.id).map((d) => d.id)
      : [],
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const providerOptions = (() => {
    const base =
      providers.length > 0
        ? providers.map((p) => ({
            value: p.kind,
            label: `${p.displayName} (${p.capabilities.isolationLevel})`,
          }))
        : [
            { value: "docker", label: "Local Docker / OCI (container)" },
            { value: "remote", label: "Remote HA Worker Pool (remote-cluster)" },
          ];
    if (!base.some((o) => o.value === kind)) {
      base.push({ value: kind, label: kind });
    }
    return base;
  })();
  const selectedProvider = providers.find((p) => p.kind === kind);
  const usesWorkerSelector =
    selectedProvider?.capabilities.isolationLevel === "remote-cluster" ||
    kind === "remote";

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!/^[a-zA-Z0-9_-]{1,60}$/.test(id.trim())) {
      setTab("image");
      setError(tr("runtime.invalidId"));
      return;
    }
    if (!baseImage.trim()) {
      setTab("image");
      setError(`${tr("runtime.fieldBaseImage")} is required`);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const rawProviderConfig = parseKvLines(providerConfigText);
      const parsedProviderConfig: Record<string, string | number | boolean | string[]> = {};
      for (const [k, rawVal] of Object.entries(rawProviderConfig)) {
        const trimmed = rawVal.trim();
        if (trimmed === "true") parsedProviderConfig[k] = true;
        else if (trimmed === "false") parsedProviderConfig[k] = false;
        else if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) parsedProviderConfig[k] = Number(trimmed);
        else if (trimmed.includes(",")) {
          parsedProviderConfig[k] = trimmed
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        } else {
          parsedProviderConfig[k] = trimmed;
        }
      }
      const spec: EnvironmentSpec = {
        kind,
        baseImage: baseImage.trim(),
        packages: {
          apt: parseList(aptPkgs),
          pip: parseList(pipPkgs),
          npm: parseList(npmPkgs),
        },
        setupScript: setupScript.trim() || undefined,
        startupScript: startupScript.trim() || undefined,
        env: parseKvLines(envText),
        cliProbes: cliProbes
          .filter((p) => p.name.trim() && p.command.trim())
          .map((p) => ({
            name: p.name.trim(),
            command: p.command.trim(),
            ...(p.description?.trim() ? { description: p.description.trim() } : {}),
          })),
        network: {
          policy: networkPolicy,
          allowDomains: networkPolicy === "none" ? [] : parseList(allowDomains),
          allowCidrs: networkPolicy === "intranet" ? parseList(allowCidrs) : [],
        },
        resources: {
          cpu: Number(cpu) || 2,
          memoryMb: Number(memoryMb) || 1024,
          pidsMax: Number(pidsMax) || 256,
          diskGb: initialSpec.resources.diskGb ?? 10,
        },
        lifecycle: {
          mode: lifecycleMode,
          idlePauseSec: Number(idlePauseSec) || 300,
          warmPoolSize: lifecycleMode === "warm-pool" ? Math.max(1, Number(warmPoolSize) || 1) : 0,
        },
        workerSelector: usesWorkerSelector ? parseKvLines(workerSelector) : {},
        ...(Object.keys(parsedProviderConfig).length > 0
          ? { providerConfig: parsedProviderConfig }
          : {}),
      };
      await api.saveEnvironment(id.trim(), {
        name: name.trim() || id.trim(),
        description: description.trim(),
        spec,
        agentIds,
      });
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <EditorDialog
      className="agent-editor"
      open
      close={onClose}
      title={env ? `${tr("runtime.editEnv")} · ${env.id}` : tr("runtime.addEnv")}
      description={tr("runtime.editorDesc")}
      icon={<CubeIcon size={21} />}
      busy={busy}
      error={error}
      saveLabel={tr("runtime.saveEnv")}
      onSubmit={save}
    >
      <Tabs.Root className="ui-editor-tabs" value={tab} onValueChange={setTab}>
        <Tabs.List>
          <Tabs.Trigger value="image">{tr("runtime.tabImage")}</Tabs.Trigger>
          <Tabs.Trigger value="network">{tr("runtime.tabEnvNet")}</Tabs.Trigger>
          <Tabs.Trigger value="ha">{tr("runtime.tabHa")}</Tabs.Trigger>
        </Tabs.List>

        <Tabs.Content value="image">
          <div className="form-columns">
            <label>
              ID
              <input
                required
                disabled={!!env}
                value={id}
                onChange={(e) => setId(e.target.value)}
                placeholder="coding-polyglot"
              />
            </label>
            <label>
              {tr("runtime.fieldName")}
              <input
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Coding Polyglot"
              />
            </label>
          </div>
          <label>
            {tr("agents.field.description")}
            <input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </label>
          <div className="form-columns">
            <label>
              {tr("runtime.fieldKind")}
              <Select
                value={kind}
                onValueChange={(v) => setKind(v)}
                options={providerOptions}
              />
            </label>
            <label>
              {tr("runtime.fieldBaseImage")}
              <input
                required
                value={baseImage}
                onChange={(e) => setBaseImage(e.target.value)}
                placeholder="node:22-bookworm-slim"
              />
            </label>
          </div>
          <label>
            APT / APK Packages
            <input
              value={aptPkgs}
              onChange={(e) => setAptPkgs(e.target.value)}
              placeholder="git, ripgrep, jq, curl"
            />
          </label>
          <div className="form-columns">
            <label>
              Python (pip) Packages
              <input
                value={pipPkgs}
                onChange={(e) => setPipPkgs(e.target.value)}
                placeholder="pytest, httpx"
              />
            </label>
            <label>
              Node (npm -g) Packages
              <input
                value={npmPkgs}
                onChange={(e) => setNpmPkgs(e.target.value)}
                placeholder="tsx, typescript"
              />
            </label>
          </div>
          <label>
            {tr("runtime.setupScript")}
            <textarea
              rows={3}
              value={setupScript}
              onChange={(e) => setSetupScript(e.target.value)}
              placeholder="# Runs once during image build"
            />
          </label>
          <label>
            {tr("runtime.startupScript")}
            <textarea
              rows={2}
              value={startupScript}
              onChange={(e) => setStartupScript(e.target.value)}
              placeholder="# Runs on every sandbox boot & resume"
            />
          </label>
          <fieldset className="agent-checks">
            <legend>
              {tr("runtime.cliProbes")} · {cliProbes.length}
            </legend>
            {cliProbes.map((probe, idx) => (
              <div className="form-columns" key={idx}>
                <input
                  placeholder="gh"
                  value={probe.name}
                  onChange={(e) =>
                    setCliProbes(
                      cliProbes.map((p, i) =>
                        i === idx ? { ...p, name: e.target.value } : p,
                      ),
                    )
                  }
                />
                <input
                  placeholder="gh --version"
                  value={probe.command}
                  onChange={(e) =>
                    setCliProbes(
                      cliProbes.map((p, i) =>
                        i === idx ? { ...p, command: e.target.value } : p,
                      ),
                    )
                  }
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setCliProbes(cliProbes.filter((_, i) => i !== idx))}
                >
                  <TrashIcon />
                </Button>
              </div>
            ))}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() =>
                setCliProbes([...cliProbes, { name: "", command: "" }])
              }
            >
              <PlusIcon />
              {tr("runtime.addProbe")}
            </Button>
          </fieldset>
        </Tabs.Content>

        <Tabs.Content value="network">
          <label>
            {tr("runtime.envVars")}
            <small>{tr("runtime.envVarsHint")}</small>
            <textarea
              rows={4}
              value={envText}
              onChange={(e) => setEnvText(e.target.value)}
              placeholder={"NODE_ENV=development\nTZ=Asia/Shanghai"}
            />
          </label>
          <label>
            {tr("runtime.networkPolicy")}
            <Select
              value={networkPolicy}
              onValueChange={(v) => setNetworkPolicy(v as EnvironmentSpec["network"]["policy"])}
              options={[
                { value: "egress-allowlist", label: tr("runtime.netAllowlist") },
                { value: "none", label: tr("runtime.netNone") },
                { value: "intranet", label: tr("runtime.netIntranet") },
                { value: "full", label: tr("runtime.netFull") },
              ]}
            />
          </label>
          <label>
            {tr("runtime.allowDomains")}
            <textarea
              rows={3}
              value={allowDomains}
              onChange={(e) => setAllowDomains(e.target.value)}
              placeholder={"api.github.com\nregistry.npmjs.org\npypi.org"}
            />
          </label>
          {networkPolicy === "intranet" && (
            <label>
              {tr("runtime.allowCidrs")}
              <textarea
                rows={2}
                value={allowCidrs}
                onChange={(e) => setAllowCidrs(e.target.value)}
                placeholder={"10.0.0.0/8\n192.168.0.0/16"}
              />
            </label>
          )}
        </Tabs.Content>

        <Tabs.Content value="ha">
          <div className="form-columns">
            <label>
              CPU Cores
              <input type="number" step="0.25" min="0.25" value={cpu} onChange={(e) => setCpu(e.target.value)} />
            </label>
            <label>
              Memory (MB)
              <input type="number" min="128" value={memoryMb} onChange={(e) => setMemoryMb(e.target.value)} />
            </label>
          </div>
          <div className="form-columns">
            <label>
              PIDs Max
              <input type="number" min="32" value={pidsMax} onChange={(e) => setPidsMax(e.target.value)} />
            </label>
            <label>
              {tr("runtime.idlePauseSec")}
              <input
                type="number"
                min="30"
                value={idlePauseSec}
                onChange={(e) => setIdlePauseSec(e.target.value)}
              />
            </label>
          </div>
          <div className="form-columns">
            <label>
              {tr("runtime.lifecycleMode")}
              <Select
                value={lifecycleMode}
                onValueChange={(v) => setLifecycleMode(v as EnvironmentSpec["lifecycle"]["mode"])}
                options={[
                  { value: "ephemeral", label: tr("runtime.modeEphemeral") },
                  { value: "persistent", label: tr("runtime.modePersistent") },
                  ...((selectedProvider?.capabilities.supportsWarmPool ?? true) ||
                  lifecycleMode === "warm-pool"
                    ? [{ value: "warm-pool", label: tr("runtime.modeWarmPool") }]
                    : []),
                ]}
              />
            </label>
            {lifecycleMode === "warm-pool" && (
              <label>
                {tr("runtime.warmPoolSize")}
                <input
                  type="number"
                  min="1"
                  max="10"
                  value={warmPoolSize}
                  onChange={(e) => setWarmPoolSize(e.target.value)}
                />
              </label>
            )}
          </div>
          {usesWorkerSelector && (
            <label>
              {tr("runtime.workerSelector")}
              <textarea
                rows={2}
                value={workerSelector}
                onChange={(e) => setWorkerSelector(e.target.value)}
                placeholder={"zone=prod-vpc\ngpu=true"}
              />
            </label>
          )}
          <label>
            {tr("runtime.providerConfig")}
            <small>{tr("runtime.providerConfigHint")}</small>
            <textarea
              rows={2}
              value={providerConfigText}
              onChange={(e) => setProviderConfigText(e.target.value)}
              placeholder={"runtimeClass=kata\nnamespace=osa-sandboxes"}
            />
          </label>
          <fieldset className="agent-checks">
            <legend>{tr("extensions.boundAgents")}</legend>
            <div className="check-list">
              {definitions.map((d) => (
                <label className="check-row" key={d.id}>
                  <Checkbox
                    checked={agentIds.includes(d.id)}
                    onChange={(e) =>
                      setAgentIds(
                        e.target.checked
                          ? [...agentIds, d.id]
                          : agentIds.filter((v) => v !== d.id),
                      )
                    }
                  />
                  <span className="check-name">{d.id}</span>
                  <small>{tr(d.description)}</small>
                </label>
              ))}
            </div>
          </fieldset>
        </Tabs.Content>
      </Tabs.Root>
    </EditorDialog>
  );
}
