import { useConfirm } from "@/components/ui/form-context";
import { invalidateSettings } from "../lib/modelref";
import { useEffect, useState } from "react";
import {
  MagnifyingGlassIcon,
  SquaresFourIcon,
  PlusIcon,
  RobotIcon,
  TrashIcon,
  PencilSimpleIcon,
  PlugsConnectedIcon,
  ArrowClockwiseIcon,
} from "@phosphor-icons/react";
import { api, type Overview, type McpServerInfo } from "../api";
import { t as tr, useLocale } from "../i18n";
import { PageHeading, EmptyState } from "../components/shared";
import { Button } from "../components/ui/button";
import { appCatalog, type AppTemplate } from "../appCatalog";
import { AppEditor } from "../components/AppEditor";

type Entry = { template?: AppTemplate; server?: McpServerInfo };
type Services = Awaited<ReturnType<typeof api.mcpServers>>;

export function AppsPage({
  data,
  notify,
  onChanged,
  onAgent,
}: {
  data: Overview;
  notify: (message: string, error?: boolean) => void;
  onChanged: () => void;
  onAgent: (id: string) => void;
}) {
  const ask = useConfirm();
  useLocale();
  const [services, setServices] = useState<Services>();
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [editing, setEditing] = useState<Entry>();
  const [busy, setBusy] = useState("");
  const [expanded, setExpanded] = useState("");
  useEffect(() => {
    let cancelled = false;
    api
      .mcpServers()
      .then((result) => {
        if (!cancelled) setServices(result);
      })
      .catch((e) => {
        if (!cancelled) setError(String(e));
      });
    return () => {
      cancelled = true;
    };
  }, []);
  const servers = services?.servers ?? [];
  const configured: Entry[] = servers.map((server) => ({
    server,
    template: appCatalog.find((t) => t.url === server.url),
  }));
  const available: Entry[] = appCatalog
    .filter((t) => !configured.some((c) => c.template === t))
    .map((template) => ({ template }));
  const groups = { all: [...configured, ...available], configured, available };
  const rows = groups[filter as keyof typeof groups]
    .map((entry) => {
      const { template, server } = entry;
      const name = server?.name ?? template!.name;
      const description = template
        ? tr("apps." + template.id)
        : server?.transport === "http"
          ? server.url
          : server?.command;
      const agents = server
        ? data.definitions.filter((d) => d.mcpServers?.includes(server.id))
        : [];
      const live = services?.status.find((s) => s.id === server?.id);
      return { entry, name, description, agents, live };
    })
    .filter(({ entry, name, description, agents, live }) =>
      [
        name,
        entry.template?.name,
        entry.server?.id,
        description,
        ...agents.map((w) => w.id),
        ...(live?.tools.map((t) => t.name) ?? []),
      ]
        .join(" ")
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
    );

  async function test(id: string) {
    setBusy(id);
    try {
      const result = await api.testMcpServer(id);
      notify(
        tr("extensions.mcpTestOk", {
          v0: result.tools.length,
          v1: result.latencyMs,
        }),
      );
    } catch (e) {
      notify(String(e), true);
    }
    try {
      setServices(await api.mcpServers());
      setExpanded(id);
    } catch (e) {
      notify(String(e), true);
    } finally {
      setBusy("");
    }
  }
  async function remove(server: McpServerInfo) {
    if (
      !(await ask({
        message: tr("apps.remove", { v0: server.name }),
        action: tr("ui.remove"),
        danger: true,
      }))
    )
      return;
    setBusy(server.id);
    try {
      setServices(await api.deleteMcpServer(server.id));
      setExpanded("");
      invalidateSettings();
      onChanged();
    } catch (e) {
      notify(String(e), true);
    } finally {
      setBusy("");
    }
  }
  return (
    <>
      <PageHeading
        eyebrow="APP SERVICES"
        title={tr("nav.apps")}
        description={tr("apps.description")}
        action={
          <span className="heading-actions">
            <span className="subtle-tag">
              <SquaresFourIcon size={15} />
              {tr("apps.configured")} {servers.length}
            </span>
            <Button
              variant="outline"
              disabled={!services || !!busy}
              onClick={() => setEditing({})}
            >
              <PlusIcon />
              {tr("apps.custom")}
            </Button>
          </span>
        }
      />
      <section className="panel">
        <div className="list-toolbar app-toolbar">
          <div className="search-input">
            <MagnifyingGlassIcon size={17} />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={tr("apps.search")}
              aria-label={tr("apps.search")}
            />
          </div>
          <div className="app-filters">
            {Object.entries(groups).map(([key, list]) => (
              <button
                key={key}
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
              >
                {tr("apps." + key)} {list.length}
              </button>
            ))}
          </div>
        </div>
        <div className="skills-list">
          {!services ? (
            <EmptyState title={error || tr("shell.loading")} />
          ) : rows.length === 0 ? (
            <EmptyState title={query ? tr("apps.noMatch") : tr("apps.empty")} />
          ) : (
            rows.map(({ entry, name, description, agents, live }) => {
              const { template, server } = entry;
              const state = server?.enabled
                ? (live?.state ?? "idle")
                : "disabled";
              const open = !!server && expanded === server.id;
              return (
                <div
                  key={
                    server ? "server-" + server.id : "preset-" + template!.id
                  }
                >
                  <div className="skill-row app-row">
                    <button
                      className="skill-main"
                      disabled={!server && !!busy}
                      aria-expanded={server ? open : undefined}
                      onClick={() =>
                        server
                          ? setExpanded(open ? "" : server.id)
                          : setEditing(entry)
                      }
                    >
                      <span className="object-icon">
                        {template ? (
                          <img
                            src={"/apps/" + template.id + ".svg"}
                            alt=""
                            width="24"
                            height="24"
                          />
                        ) : (
                          <PlugsConnectedIcon size={24} />
                        )}
                      </span>
                      <span>
                        <strong>{name}</strong>
                        {server && (
                          <small className={"app-state " + state}>
                            {tr("apps." + state)}
                          </small>
                        )}
                        <p>{description}</p>
                      </span>
                    </button>
                    {server ? (
                      <>
                        <div className="skill-references">
                          <small>
                            {agents.length
                              ? tr("extensions.boundAgents")
                              : tr("apps.unassigned")}
                          </small>
                          <div>
                            {agents.map((w) => (
                              <button key={w.id} onClick={() => onAgent(w.id)}>
                                <RobotIcon />
                                {w.id}
                              </button>
                            ))}
                          </div>
                        </div>
                        <div className="app-actions">
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={!!busy || !server.enabled}
                            onClick={() => void test(server.id)}
                          >
                            <ArrowClockwiseIcon />
                            {busy === server.id
                              ? tr("apps.busy")
                              : tr("extensions.test")}
                          </Button>
                          <Button
                            size="icon"
                            variant="ghost"
                            disabled={!!busy}
                            aria-label={tr("extensions.edit") + " " + name}
                            onClick={() => setEditing(entry)}
                          >
                            <PencilSimpleIcon />
                          </Button>
                          <Button
                            size="icon"
                            variant="ghost"
                            disabled={!!busy}
                            aria-label={tr("skills.delete") + " " + name}
                            onClick={() => void remove(server)}
                          >
                            <TrashIcon />
                          </Button>
                        </div>
                      </>
                    ) : (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!!busy}
                        onClick={() => setEditing(entry)}
                      >
                        <PlusIcon />
                        {tr("apps.configure")}
                      </Button>
                    )}
                  </div>
                  {open && (
                    <div className="app-details">
                      <code>
                        {server.id} · {server.transport}
                      </code>
                      {live?.lastError && <p role="alert">{live.lastError}</p>}
                      {!live?.tools.length && (
                        <p>
                          {tr(
                            state === "connected"
                              ? "apps.noTools"
                              : state === "disabled"
                                ? "apps.disabled"
                                : "apps.probe",
                          )}
                        </p>
                      )}
                      {live?.tools.map((t) => (
                        <details className="tool-info" key={t.name}>
                          <summary>{t.name}</summary>
                          <p>{t.description}</p>
                          <pre>{JSON.stringify(t.inputSchema, null, 2)}</pre>
                        </details>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </section>
      {editing && (
        <AppEditor
          {...editing}
          servers={servers}
          definitions={data.definitions}
          close={() => setEditing(undefined)}
          saved={(result, id) => {
            setServices(result);
            setEditing(undefined);
            setFilter("configured");
            setQuery("");
            setExpanded(id);
            notify(tr("extensions.mcpSaved"));
            invalidateSettings();
            onChanged();
          }}
        />
      )}
    </>
  );
}
