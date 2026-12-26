import { useConfirm } from "@/components/ui/form-context";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ClockIcon,
  CalendarDotsIcon,
  PlayIcon,
  PauseIcon,
  TrashIcon,
  PlusIcon,
  PencilSimpleIcon,
  MagnifyingGlassIcon,
  CaretDownIcon,
  GitBranchIcon,
  ArrowUpRightIcon,
  NewspaperIcon,
  ClipboardTextIcon,
  CodeIcon,
} from "@phosphor-icons/react";
import {
  api,
  type Overview,
  type ScheduleInfo,
  type RepositoryInfo,
} from "../api";
import { t as tr, useLocale } from "../i18n";
import { fromCron } from "../scheduleTime";
import { EmptyState, PageHeading, Status } from "../components/shared";
import { Button } from "../components/ui/button";
import { RepositoryDialog } from "./RepositoryDialog";
import { ScheduleEditor, type EditorSeed } from "./ScheduleEditor";

type Props = {
  data: Overview;
  notify: (text: string, error?: boolean) => void;
  onChanged: () => void;
  onTask: (id: string) => void;
};
const starters = [
  { key: "brief", icon: NewspaperIcon, mode: "weekdays", at: "09:00" },
  { key: "review", icon: CodeIcon, mode: "daily", at: "18:00" },
  {
    key: "summary",
    icon: ClipboardTextIcon,
    mode: "weekly",
    day: 5,
    at: "16:00",
  },
] as const;
function needsAttention(s: ScheduleInfo) {
  const run = s.history?.[0];
  return (
    run?.status === "failed" ||
    run?.notification === "failed" ||
    !!run?.notificationError
  );
}
function frequency(cron: string, locale: string) {
  const timing = fromCron(cron, -new Date().getTimezoneOffset());
  if (timing.mode === "custom") return cron + " UTC";
  const day =
    timing.mode === "weekly"
      ? new Date(2024, 0, 7 + timing.day).toLocaleDateString(locale, {
          weekday: "long",
        })
      : "";
  return [tr("automation." + timing.mode), day, timing.at]
    .filter(Boolean)
    .join(" ");
}

export function AutomationPage({ data, notify, onChanged, onTask }: Props) {
  const ask = useConfirm();
  const locale = useLocale();
  const [repos, setRepos] = useState<RepositoryInfo[]>([]);
  const [state, setState] =
    useState<Awaited<ReturnType<typeof api.schedules>>>();
  const [editor, setEditor] = useState<EditorSeed>();
  const [manageRepos, setManageRepos] = useState(
    window.location.hash === "#repos",
  );
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [expanded, setExpanded] = useState("");
  const [error, setError] = useState("");
  const request = useRef(0);
  const load = useCallback(async () => {
    const id = ++request.current;
    try {
      const result = await api.schedules();
      if (id === request.current) {
        setState(result);
        setError("");
      }
    } catch (e) {
      if (id === request.current) setError(String(e));
    }
  }, []);
  const refreshRepos = useCallback(async () => {
    const { repositories } = await api.repos();
    setRepos(repositories);
    return repositories;
  }, []);
  useEffect(() => {
    void Promise.resolve()
      .then(refreshRepos)
      .catch((e) => notify(String(e), true));
    void Promise.resolve().then(load);
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, 5000);
    return () => {
      clearInterval(timer);
    };
  }, [load, refreshRepos, notify]);
  async function act(fn: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
      await load();
      onChanged();
    } catch (e) {
      notify(String(e), true);
    } finally {
      setBusy(false);
    }
  }
  const rows = state?.schedules ?? [];
  const groups = {
    all: rows,
    enabled: rows.filter((s) => s.enabled),
    paused: rows.filter((s) => !s.enabled),
    attention: rows.filter(needsAttention),
  };
  const matches = groups[filter as keyof typeof groups].filter((s) =>
    [s.objective, s.id, s.definition, s.repoId]
      .join(" ")
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  const dates = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const date = (value: string) => dates.format(new Date(value));
  return (
    <>
      <PageHeading
        eyebrow="AUTOMATION"
        title={tr("nav.automation")}
        description={tr("automation.hint")}
        action={
          <span className="heading-actions schedule-heading">
            <Button variant="ghost" onClick={() => setManageRepos(true)}>
              <GitBranchIcon />
              {tr("apps.repos")}
            </Button>
            <Button disabled={!state} onClick={() => setEditor({})}>
              <PlusIcon />
              {tr("extensions.scheduleAdd")}
            </Button>
          </span>
        }
      />
      {state && !state.ready && (
        <p className="error-banner">
          {tr("automation.noModel")}{" "}
          <a href="#providers">{tr("nav.providers")}</a>
        </p>
      )}
      {error && (
        <p className="error-banner" role="alert">
          {error}
        </p>
      )}
      {!state ? (
        !error && <EmptyState title={tr("shell.loading")} />
      ) : !rows.length ? (
        <section className="panel schedule-start">
          <h2>{tr("automation.start")}</h2>
          <p>{tr("automation.startHint")}</p>
          {starters.map(({ key, icon: Icon, ...timing }) => (
            <button
              key={key}
              className="schedule-example"
              onClick={() =>
                setEditor({
                  ...timing,
                  objective: tr("automation." + key + "Goal"),
                  showRepo: key === "review",
                })
              }
            >
              <span className="object-icon gold">
                <Icon size={23} />
              </span>
              <span>
                <strong>{tr("automation." + key)}</strong>
                <small>{tr("automation." + key + "Goal")}</small>
              </span>
              <span className="sample-time">
                <ClockIcon size={15} />
                {tr("automation." + key + "Time")} {timing.at}
              </span>
              <ArrowUpRightIcon size={18} />
            </button>
          ))}
        </section>
      ) : (
        <section className="panel">
          <div className="list-toolbar app-toolbar">
            <div className="search-input">
              <MagnifyingGlassIcon size={17} />
              <input
                type="search"
                aria-label={tr("automation.search")}
                placeholder={tr("automation.search")}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            <div className="app-filters">
              {Object.entries(groups).map(([key, list]) => (
                <button
                  key={key}
                  aria-pressed={key === filter}
                  onClick={() => setFilter(key)}
                >
                  {tr("automation." + key)} {list.length}
                </button>
              ))}
            </div>
          </div>
          <div className="skills-list">
            {!matches.length && (
              <EmptyState
                title={tr("automation.noMatch")}
                action={
                  <Button
                    variant="outline"
                    onClick={() => {
                      setQuery("");
                      setFilter("all");
                    }}
                  >
                    {tr("automation.reset")}
                  </Button>
                }
              />
            )}
            {matches.map((s) => {
              const run = s.history?.[0];
              const open = expanded === s.id;
              const active =
                run && ["pending", "active", "waiting"].includes(run.status);
              return (
                <article className="schedule-item" key={s.id}>
                  <div className="schedule-row">
                    <button
                      className="schedule-main"
                      aria-expanded={open}
                      onClick={() => setExpanded(open ? "" : s.id)}
                    >
                      <span className="object-icon gold">
                        {s.enabled ? (
                          <CalendarDotsIcon size={22} />
                        ) : (
                          <PauseIcon size={22} />
                        )}
                      </span>
                      <span className="schedule-copy">
                        <strong>{s.objective}</strong>
                        <small>
                          {!s.enabled && <b>{tr("automation.paused")} · </b>}
                          {frequency(s.cron, locale)} ·{" "}
                          {s.definition || tr("extensions.autoRoute")}{" "}
                          {s.source === "config" && " · YAML"}
                        </small>
                        {s.enabled && (
                          <small>
                            {tr("automation.next")} ·{" "}
                            {s.nextRunAt ? date(s.nextRunAt) : "—"}
                          </small>
                        )}
                      </span>
                      <span className="schedule-latest">
                        {run ? (
                          <>
                            {run.status === "replied" ? (
                              tr("automation.replied")
                            ) : (
                              <Status status={run.status} />
                            )}
                            <small>{date(run.firedAt)}</small>
                            {run.notificationError && (
                              <small className="schedule-warning">
                                {tr("automation.notifyError")}
                              </small>
                            )}
                          </>
                        ) : (
                          <small>{tr("automation.never")}</small>
                        )}
                      </span>
                      <CaretDownIcon size={16} />
                    </button>
                    <div className="schedule-actions">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy || !state.ready || active}
                        onClick={() =>
                          void act(async () => {
                            await api.runSchedule(s.id);
                            setExpanded(s.id);
                            notify(
                              tr("extensions.scheduleTriggered", { v0: s.id }),
                            );
                          })
                        }
                      >
                        <PlayIcon />
                        {tr(
                          active ? "automation.running" : "extensions.runNow",
                        )}
                      </Button>
                      {s.source === "db" && (
                        <>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            onClick={() =>
                              void act(async () => {
                                await api.saveSchedule(s.id, {
                                  cron: s.cron,
                                  objective: s.objective,
                                  enabled: !s.enabled,
                                  definition: s.definition,
                                  repoId: s.repoId,
                                  notifyThread: s.notifyThread,
                                });
                                notify(
                                  tr(
                                    s.enabled
                                      ? "automation.didPause"
                                      : "automation.didResume",
                                  ),
                                );
                              })
                            }
                          >
                            {tr(
                              s.enabled
                                ? "automation.pause"
                                : "automation.resume",
                            )}
                          </Button>
                          <Button
                            size="icon-sm"
                            variant="ghost"
                            disabled={busy}
                            title={tr("extensions.edit")}
                            aria-label={tr("automation.edit") + " " + s.id}
                            onClick={() => setEditor({ row: s })}
                          >
                            <PencilSimpleIcon />
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                  {open && (
                    <div className="schedule-details">
                      <p>{s.objective}</p>
                      <small>
                        {s.id} · {s.cron} UTC ·{" "}
                        {s.repoId || tr("automation.noRepo")} ·{" "}
                        {s.notifyThread || tr("automation.console")}
                      </small>
                      <header>
                        <strong>{tr("automation.history")}</strong>
                        {s.source === "db" ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            onClick={async () => {
                              if (
                                await ask({
                                  message: tr("extensions.remove", {
                                    v0: s.id,
                                  }),
                                  action: tr("automation.delete"),
                                  danger: true,
                                })
                              )
                                void act(async () => {
                                  await api.deleteSchedule(s.id);
                                  setExpanded("");
                                });
                            }}
                          >
                            <TrashIcon />
                            {tr("automation.delete")}
                          </Button>
                        ) : (
                          <small>{tr("automation.yaml")}</small>
                        )}
                      </header>
                      {!s.history?.length ? (
                        <small>{tr("automation.never")}</small>
                      ) : (
                        <>
                          {s.history.map((run) => (
                            <div
                              className="schedule-run"
                              key={run.triggerId + run.taskId}
                            >
                              <header>
                                {run.status === "replied" ? (
                                  tr("automation.replied")
                                ) : (
                                  <Status status={run.status} />
                                )}
                                <small>
                                  {new Date(run.firedAt).toLocaleString()} ·{" "}
                                  {run.manual
                                    ? tr("automation.manual")
                                    : tr("automation.timer")}
                                </small>
                                {run.taskId && (
                                  <button
                                    className="link-button"
                                    onClick={() => onTask(run.taskId!)}
                                  >
                                    {run.agent || tr("automation.task")} ↗
                                  </button>
                                )}
                              </header>
                              {run.notice && <p>{run.notice}</p>}
                              {run.notification && (
                                <small>
                                  {tr("automation.destination")} ·{" "}
                                  {run.notification} {run.notificationError}
                                </small>
                              )}
                            </div>
                          ))}
                        </>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </section>
      )}
      {editor && state && (
        <ScheduleEditor
          seed={editor}
          state={state}
          data={data}
          repos={repos}
          notify={notify}
          refreshRepos={refreshRepos}
          close={() => setEditor(undefined)}
          saved={(id) => {
            setEditor(undefined);
            setQuery("");
            setFilter("all");
            setExpanded(id);
            notify(tr("extensions.scheduleSaved"));
            void load();
            onChanged();
          }}
        />
      )}
      {manageRepos && (
        <RepositoryDialog
          repos={repos}
          notify={notify}
          close={() => setManageRepos(false)}
          onChanged={() => {
            void refreshRepos().catch((e) => notify(String(e), true));
            onChanged();
          }}
        />
      )}
    </>
  );
}
