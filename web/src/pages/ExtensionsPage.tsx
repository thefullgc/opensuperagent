import { t as tr, useLocale } from "../i18n";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  ArrowClockwiseIcon,
  ClockIcon,
  GitBranchIcon,
  PlugsConnectedIcon,
  PlayIcon,
  PlusIcon,
  TrashIcon,
} from "@phosphor-icons/react";
import {
  api,
  type McpServerInfo,
  type McpServerLiveStatus,
  type Overview,
  type RepositoryInfo,
  type ScheduleInfo,
} from "../api";
import { Button } from "../components/ui/button";
import { EmptyState, PageHeading } from "../components/shared";

type Tab = "mcp" | "repos" | "schedules";

export function ExtensionsPage({
  data,
  notify,
  onChanged,
}: {
  data: Overview;
  notify: (text: string, error?: boolean) => void;
  onChanged: () => void;
}) {
  useLocale();
  const [tab, setTab] = useState<Tab>("mcp");
  const [mcpServers, setMcpServers] = useState<McpServerInfo[]>([]);
  const [mcpStatus, setMcpStatus] = useState<McpServerLiveStatus[]>([]);
  const [repos, setRepos] = useState<RepositoryInfo[]>([]);
  const [schedules, setSchedules] = useState<ScheduleInfo[]>([]);
  const [busy, setBusy] = useState(false);

  // MCP form
  const [mcpId, setMcpId] = useState("");
  const [mcpName, setMcpName] = useState("");
  const [mcpTransport, setMcpTransport] = useState<"stdio" | "http">("stdio");
  const [mcpCommand, setMcpCommand] = useState("");
  const [mcpArgs, setMcpArgs] = useState("");
  const [mcpUrl, setMcpUrl] = useState("");
  const [mcpAllowedTools, setMcpAllowedTools] = useState("");

  // Repo form
  const [repoId, setRepoId] = useState("");
  const [repoName, setRepoName] = useState("");
  const [repoUrl, setRepoUrl] = useState("");
  const [repoBranch, setRepoBranch] = useState("main");
  const [repoAuthMode, setRepoAuthMode] = useState<"none" | "token" | "ssh">("none");
  const [repoSecret, setRepoSecret] = useState("");

  // Schedule form
  const [schedId, setSchedId] = useState("");
  const [schedCron, setSchedCron] = useState("0 9 * * 1-5");
  const [schedObjective, setSchedObjective] = useState("");
  const [schedDef, setSchedDef] = useState("");
  const [schedRepo, setSchedRepo] = useState("");

  const loadAll = useCallback(async () => {
    try {
      const [m, r, s] = await Promise.all([
        api.mcpServers(),
        api.repos(),
        api.schedules(),
      ]);
      setMcpServers(m.servers);
      setMcpStatus(m.status);
      setRepos(r.repositories);
      setSchedules(s.schedules);
    } catch (err) {
      notify(String(err), true);
    }
  }, [notify]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([api.mcpServers(), api.repos(), api.schedules()])
      .then(([m, r, s]) => {
        if (cancelled) return;
        setMcpServers(m.servers);
        setMcpStatus(m.status);
        setRepos(r.repositories);
        setSchedules(s.schedules);
      })
      .catch((err) => {
        if (!cancelled) notify(String(err), true);
      });
    return () => {
      cancelled = true;
    };
  }, [notify]);

  const saveMcp = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api.saveMcpServer(mcpId.trim(), {
        name: mcpName.trim() || mcpId.trim(),
        transport: mcpTransport,
        enabled: true,
        ...(mcpTransport === "stdio"
          ? {
              command: mcpCommand.trim(),
              args: mcpArgs
                .split(/\s+/)
                .map((s) => s.trim())
                .filter(Boolean),
            }
          : { url: mcpUrl.trim() }),
        allowedTools: mcpAllowedTools
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      });
      setMcpId("");
      setMcpName("");
      setMcpCommand("");
      setMcpArgs("");
      setMcpUrl("");
      setMcpAllowedTools("");
      notify(tr("extensions.mcpSaved"));
      await loadAll();
      onChanged();
    } catch (err) {
      notify(String(err), true);
    } finally {
      setBusy(false);
    }
  };

  const saveRepo = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api.saveRepo(repoId.trim(), {
        name: repoName.trim() || repoId.trim(),
        url: repoUrl.trim(),
        defaultBranch: repoBranch.trim() || "main",
        authMode: repoAuthMode,
        ...(repoSecret ? { secret: repoSecret } : {}),
      });
      setRepoId("");
      setRepoName("");
      setRepoUrl("");
      setRepoSecret("");
      notify(tr("extensions.repoSaved"));
      await loadAll();
      onChanged();
    } catch (err) {
      notify(String(err), true);
    } finally {
      setBusy(false);
    }
  };

  const saveSchedule = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api.saveSchedule(schedId.trim(), {
        cron: schedCron.trim(),
        objective: schedObjective.trim(),
        enabled: true,
        definition: schedDef || null,
        repoId: schedRepo || null,
      });
      setSchedId("");
      setSchedObjective("");
      notify(tr("extensions.scheduleSaved"));
      await loadAll();
      onChanged();
    } catch (err) {
      notify(String(err), true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeading
        eyebrow="AUTOMATION & INTEGRATIONS"
        title={tr("extensions.title")}
        description={tr("extensions.description")}
      />
      <div className="tab-strip" style={{ marginBottom: 16 }}>
        <button
          type="button"
          className={tab === "mcp" ? "active" : ""}
          onClick={() => setTab("mcp")}
        >
          <PlugsConnectedIcon size={15} /> {tr("extensions.tabMcp")} ({mcpServers.length})
        </button>
        <button
          type="button"
          className={tab === "repos" ? "active" : ""}
          onClick={() => setTab("repos")}
        >
          <GitBranchIcon size={15} /> {tr("extensions.tabRepos")} ({repos.length})
        </button>
        <button
          type="button"
          className={tab === "schedules" ? "active" : ""}
          onClick={() => setTab("schedules")}
        >
          <ClockIcon size={15} /> {tr("extensions.tabSchedules")} ({schedules.length})
        </button>
      </div>

      {tab === "mcp" && (
        <div className="settings-grid">
          <section className="panel settings-panel">
            <h2>
              <PlugsConnectedIcon /> {tr("extensions.mcpAdd")}
            </h2>
            <form className="settings-form" onSubmit={saveMcp}>
              <label>
                {tr("extensions.fieldId")}
                <input
                  required
                  pattern="[a-zA-Z0-9_-]+"
                  placeholder="jira"
                  value={mcpId}
                  onChange={(e) => setMcpId(e.target.value)}
                />
              </label>
              <label>
                {tr("extensions.fieldName")}
                <input
                  placeholder="Jira MCP"
                  value={mcpName}
                  onChange={(e) => setMcpName(e.target.value)}
                />
              </label>
              <label>
                {tr("extensions.mcpTransport")}
                <select
                  value={mcpTransport}
                  onChange={(e) =>
                    setMcpTransport(e.target.value as "stdio" | "http")
                  }
                >
                  <option value="stdio">stdio</option>
                  <option value="http">http (Streamable HTTP)</option>
                </select>
              </label>
              {mcpTransport === "stdio" ? (
                <>
                  <label>
                    {tr("extensions.mcpCommand")}
                    <input
                      required
                      placeholder="npx"
                      value={mcpCommand}
                      onChange={(e) => setMcpCommand(e.target.value)}
                    />
                  </label>
                  <label>
                    {tr("extensions.mcpArgs")}
                    <input
                      placeholder="-y @modelcontextprotocol/server-filesystem /path"
                      value={mcpArgs}
                      onChange={(e) => setMcpArgs(e.target.value)}
                    />
                  </label>
                </>
              ) : (
                <label>
                  URL
                  <input
                    required
                    placeholder="https://mcp.internal.example/mcp"
                    value={mcpUrl}
                    onChange={(e) => setMcpUrl(e.target.value)}
                  />
                </label>
              )}
              <label>
                {tr("extensions.mcpAllowedTools")}
                <input
                  placeholder="search_issues, get_issue"
                  value={mcpAllowedTools}
                  onChange={(e) => setMcpAllowedTools(e.target.value)}
                />
              </label>
              <Button type="submit" disabled={busy}>
                <PlusIcon /> {tr("extensions.save")}
              </Button>
            </form>
          </section>
          <section className="panel settings-panel">
            <h2>{tr("extensions.mcpList")}</h2>
            {!mcpServers.length && (
              <EmptyState title={tr("extensions.mcpEmpty")} />
            )}
            {mcpServers.map((s) => {
              const live = mcpStatus.find((st) => st.id === s.id);
              return (
                <div className="list-row" key={s.id} style={{ padding: "10px 0", borderBottom: "1px solid var(--border)" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                    <div>
                      <strong>{s.name}</strong> <code>{s.id}</code>{" "}
                      <span className="tag">{s.transport}</span>{" "}
                      <span className="tag">{live?.state ?? "idle"}</span>
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          void api
                            .testMcpServer(s.id)
                            .then((r) => {
                              notify(
                                tr("extensions.mcpTestOk", {
                                  v0: r.tools.length,
                                  v1: r.latencyMs,
                                }),
                              );
                              void loadAll();
                            })
                            .catch((err) => notify(String(err), true));
                        }}
                      >
                        <ArrowClockwiseIcon size={14} /> {tr("extensions.test")}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          void api
                            .deleteMcpServer(s.id)
                            .then(() => {
                              void loadAll();
                              onChanged();
                            })
                            .catch((err) => notify(String(err), true));
                        }}
                      >
                        <TrashIcon size={14} />
                      </Button>
                    </div>
                  </div>
                  <small className="muted">
                    {s.transport === "stdio"
                      ? `${s.command ?? ""} ${s.args.join(" ")}`
                      : s.url}
                  </small>
                  {live && live.tools.length > 0 && (
                    <div className="tag-list" style={{ marginTop: 6 }}>
                      {live.tools.slice(0, 8).map((t) => (
                        <span className="tag" key={t.name}>
                          {t.name}
                        </span>
                      ))}
                    </div>
                  )}
                  {live?.lastError && (
                    <p className="muted" style={{ color: "var(--danger)" }}>
                      {live.lastError}
                    </p>
                  )}
                </div>
              );
            })}
          </section>
        </div>
      )}

      {tab === "repos" && (
        <div className="settings-grid">
          <section className="panel settings-panel">
            <h2>
              <GitBranchIcon /> {tr("extensions.repoAdd")}
            </h2>
            <form className="settings-form" onSubmit={saveRepo}>
              <label>
                {tr("extensions.fieldId")}
                <input
                  required
                  pattern="[a-zA-Z0-9_-]+"
                  placeholder="backend"
                  value={repoId}
                  onChange={(e) => setRepoId(e.target.value)}
                />
              </label>
              <label>
                {tr("extensions.fieldName")}
                <input
                  placeholder="Backend Service"
                  value={repoName}
                  onChange={(e) => setRepoName(e.target.value)}
                />
              </label>
              <label>
                {tr("extensions.repoUrl")}
                <input
                  required
                  placeholder="https://github.com/org/repo.git"
                  value={repoUrl}
                  onChange={(e) => setRepoUrl(e.target.value)}
                />
              </label>
              <label>
                {tr("extensions.repoBranch")}
                <input
                  value={repoBranch}
                  onChange={(e) => setRepoBranch(e.target.value)}
                />
              </label>
              <label>
                {tr("extensions.repoAuth")}
                <select
                  value={repoAuthMode}
                  onChange={(e) =>
                    setRepoAuthMode(e.target.value as "none" | "token" | "ssh")
                  }
                >
                  <option value="none">none</option>
                  <option value="token">token (HTTPS PAT)</option>
                  <option value="ssh">ssh (Private Key / Path)</option>
                </select>
              </label>
              {repoAuthMode !== "none" && (
                <label>
                  {tr("extensions.repoSecret")}
                  <input
                    type="password"
                    value={repoSecret}
                    onChange={(e) => setRepoSecret(e.target.value)}
                  />
                </label>
              )}
              <Button type="submit" disabled={busy}>
                <PlusIcon /> {tr("extensions.save")}
              </Button>
            </form>
          </section>
          <section className="panel settings-panel">
            <h2>{tr("extensions.repoList")}</h2>
            {!repos.length && <EmptyState title={tr("extensions.repoEmpty")} />}
            {repos.map((r) => (
              <div key={r.id} style={{ padding: "10px 0", borderBottom: "1px solid var(--border)" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                  <div>
                    <strong>{r.name}</strong> <code>{r.id}</code>{" "}
                    <span className="tag">{r.defaultBranch}</span>
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        void api
                          .syncRepo(r.id)
                          .then((res) =>
                            notify(
                              tr("extensions.repoSyncOk", { v0: res.latencyMs }),
                            ),
                          )
                          .catch((err) => notify(String(err), true));
                      }}
                    >
                      <ArrowClockwiseIcon size={14} /> {tr("extensions.sync")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        void api
                          .deleteRepo(r.id)
                          .then(() => {
                            void loadAll();
                            onChanged();
                          })
                          .catch((err) => notify(String(err), true));
                      }}
                    >
                      <TrashIcon size={14} />
                    </Button>
                  </div>
                </div>
                <small className="muted">{r.url}</small>
              </div>
            ))}
          </section>
        </div>
      )}

      {tab === "schedules" && (
        <div className="settings-grid">
          <section className="panel settings-panel">
            <h2>
              <ClockIcon /> {tr("extensions.scheduleAdd")}
            </h2>
            <form className="settings-form" onSubmit={saveSchedule}>
              <label>
                {tr("extensions.fieldId")}
                <input
                  required
                  pattern="[a-zA-Z0-9_-]+"
                  placeholder="daily-deps"
                  value={schedId}
                  onChange={(e) => setSchedId(e.target.value)}
                />
              </label>
              <label>
                Cron (UTC)
                <input
                  required
                  placeholder="0 9 * * 1-5"
                  value={schedCron}
                  onChange={(e) => setSchedCron(e.target.value)}
                />
              </label>
              <label>
                {tr("extensions.scheduleObjective")}
                <textarea
                  required
                  rows={3}
                  value={schedObjective}
                  onChange={(e) => setSchedObjective(e.target.value)}
                />
              </label>
              <div className="form-columns">
                <label>
                  Worker
                  <select
                    value={schedDef}
                    onChange={(e) => setSchedDef(e.target.value)}
                  >
                    <option value="">{tr("extensions.autoRoute")}</option>
                    {data.definitions.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.id}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Repository
                  <select
                    value={schedRepo}
                    onChange={(e) => setSchedRepo(e.target.value)}
                  >
                    <option value="">{tr("extensions.none")}</option>
                    {repos.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.id}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <Button type="submit" disabled={busy}>
                <PlusIcon /> {tr("extensions.save")}
              </Button>
            </form>
          </section>
          <section className="panel settings-panel">
            <h2>{tr("extensions.scheduleList")}</h2>
            {!schedules.length && (
              <EmptyState title={tr("extensions.scheduleEmpty")} />
            )}
            {schedules.map((s) => (
              <div key={s.id} style={{ padding: "10px 0", borderBottom: "1px solid var(--border)" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                  <div>
                    <strong>{s.id}</strong> <code>{s.cron}</code>{" "}
                    <span className="tag">{s.enabled ? tr("common.enabled") : tr("common.disabled")}</span>
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        void api
                          .runSchedule(s.id)
                          .then(() => {
                            notify(tr("extensions.scheduleTriggered", { v0: s.id }));
                            void loadAll();
                            onChanged();
                          })
                          .catch((err) => notify(String(err), true));
                      }}
                    >
                      <PlayIcon size={14} /> {tr("extensions.runNow")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        void api
                          .deleteSchedule(s.id)
                          .then(() => {
                            void loadAll();
                            onChanged();
                          })
                          .catch((err) => notify(String(err), true));
                      }}
                    >
                      <TrashIcon size={14} />
                    </Button>
                  </div>
                </div>
                <p style={{ margin: "4px 0" }}>{s.objective}</p>
                {s.lastFiredAt && (
                  <small className="muted">
                    {tr("extensions.lastFired")}: {new Date(s.lastFiredAt).toLocaleString()}
                  </small>
                )}
              </div>
            ))}
          </section>
        </div>
      )}
    </>
  );
}
