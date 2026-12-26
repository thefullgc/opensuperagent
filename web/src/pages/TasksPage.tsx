import { Select } from "@/components/ui/select";
import { t as tr, useLocale } from "../i18n";
import type { Overview, Task } from "../api";
import {
  PlusIcon,
  MagnifyingGlassIcon,
  FunnelIcon,
  XIcon,
  ArrowUpRightIcon,
} from "@phosphor-icons/react";
import { Button } from "../components/ui/button";
import { TaskList } from "../components/TaskList";
import { EmptyState, PageHeading } from "../components/shared";
import { sourceName } from "../lib/presentation";
type Filters = {
  filter: string;
  agent: string;
  source: string;
  search: string;
};
export function TasksPage({
  filters,
  onFilter,
  data,
  onTask,
  onCreate,
}: {
  filters: Filters;
  onFilter: (filters: Filters) => void;
  data: Overview;
  onTask: (id: string) => void;
  onCreate: () => void;
}) {
  useLocale();
  const { filter, search, source, agent } = filters;
  const tabs = [
    { id: "all", label: tr("common.allTasks") },
    { id: "open", label: tr("common.inProgress") },
    ...["pending", "active", "waiting", "completed", "failed", "cancelled"].map(
      (id) => ({ id, label: tr("status." + id) }),
    ),
  ];
  const tabFilter = (task: Task, id: string) =>
    id === "all" ||
    (id === "open"
      ? ["pending", "active", "waiting"].includes(task.status)
      : task.status === id);
  const matches = data.tasks.filter(
    (t) =>
      (!source || t.source === source) &&
      (!agent || t.definition.id === agent) &&
      `${t.id} ${t.objective}`.toLowerCase().includes(search.toLowerCase()),
  );
  const clear = () =>
    onFilter({ filter: "all", source: "", agent: "", search: "" });
  const tasks = matches.filter((t) => tabFilter(t, filter));
  return (
    <>
      <PageHeading
        eyebrow="TASK RUNS"
        title={tr("tasks.title")}
        description={tr("tasks.description")}
        action={
          <Button onClick={onCreate}>
            <PlusIcon />
            {tr("nav.console")}{" "}
          </Button>
        }
      />
      <section className="panel">
        <div className="tab-bar task-tabs">
          {tabs.map((t) => (
            <button
              key={t.id}
              className={filter === t.id ? "active" : ""}
              onClick={() => onFilter({ ...filters, filter: t.id })}
            >
              {t.label}
              <span>
                {matches.filter((task) => tabFilter(task, t.id)).length}
              </span>
            </button>
          ))}
        </div>
        <div className="list-toolbar">
          <div className="search-input">
            <MagnifyingGlassIcon size={17} />
            <input
              placeholder={tr("tasks.searchPlaceholder")}
              aria-label={tr("shared.searchTasksAria")}
              value={search}
              onChange={(e) => onFilter({ ...filters, search: e.target.value })}
            />
          </div>
          <div className="toolbar-filters">
            {source || agent || search ? (
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={tr("ops.clear")}
                title={tr("ops.clear")}
                onClick={clear}
              >
                <XIcon />
              </Button>
            ) : (
              <FunnelIcon size={15} />
            )}
            <Select
              aria-label={tr("tasks.filterSource")}
              value={source}
              onValueChange={(next) => onFilter({ ...filters, source: next })}
              options={[
                { value: "", label: tr("common.allSources") },
                ...data.sources.map((s) => ({
                  value: s.id,
                  label: sourceName(s.id) ?? s.id,
                })),
              ]}
            />
            <Select
              aria-label={tr("tasks.filterAgent")}
              value={agent}
              onValueChange={(next) => onFilter({ ...filters, agent: next })}
              options={[
                { value: "", label: tr("tasks.filterAllAgents") },
                ...new Set([
                  ...data.definitions.map((d) => d.id),
                  ...data.tasks.map((t) => t.definition.id),
                  ...(agent ? [agent] : []),
                ]),
              ]}
            />
          </div>
        </div>
        {tasks.length ? (
          <TaskList tasks={tasks} onTask={onTask} onCreate={onCreate} />
        ) : (
          <EmptyState
            title={data.tasks.length ? tr("tasks.noMatch") : tr("tasks.empty")}
          >
            {data.tasks.length ? (
              <Button variant="outline" onClick={clear}>
                {tr("ops.clear")}
              </Button>
            ) : (
              <Button variant="outline" onClick={onCreate}>
                {tr("nav.console")}{" "}
              </Button>
            )}
          </EmptyState>
        )}
        <div className="list-footer">
          {tr("tasks.showing")} {tasks.length} / {data.tasks.length}{" "}
          {tr("common.count.tasks")}{" "}
          <span>
            {tr("tasks.footerHint")} <ArrowUpRightIcon size={13} />
          </span>
        </div>
      </section>
    </>
  );
}
