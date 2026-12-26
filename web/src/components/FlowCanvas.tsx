import { memo, useEffect, useMemo, useState } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import {
  ArrowDownIcon,
  ArrowRightIcon,
  ArrowElbowDownRightIcon,
  ArrowUpRightIcon,
  ArrowsSplitIcon,
  ArrowBendUpLeftIcon,
  CaretLeftIcon,
  CaretRightIcon,
  ChatCircleDotsIcon,
  LightningIcon,
  RobotIcon,
  TerminalWindowIcon,
} from "@phosphor-icons/react";
import { t as tr, useLocale } from "../i18n";
import { sourceName, shortId } from "../lib/presentation";
import type { Overview, Task } from "../api";
import { EmptyState, Status } from "./shared";

const icons = {
  bot: ChatCircleDotsIcon,
  events: LightningIcon,
  console: TerminalWindowIcon,
  router: ArrowsSplitIcon,
  agent: RobotIcon,
};
type Item = {
  kind: keyof typeof icons;
  title: string;
  subtitle: string;
  meta: string;
  active?: boolean;
  disabled?: boolean;
  open: () => void;
};
type GraphNode = Node<Item, "agent">;

function NodeButton({ item }: { item: Item }) {
  const Icon = icons[item.kind];
  return (
    <button
      type="button"
      className={`node-button node-${item.kind} ${item.disabled ? "node-disabled" : ""}`}
      onClick={item.open}
    >
      <span className="node-top">
        <span className={"node-icon icon-" + item.kind}>
          <Icon size={20} />
        </span>
        <span className="node-title">
          <strong title={item.title}>{item.title}</strong>
          <small title={item.subtitle}>{item.subtitle}</small>
        </span>
        <ArrowUpRightIcon size={15} className="node-open" />
      </span>
      <span className="node-bottom">
        <i className={item.active ? "state-dot running" : "state-dot"} />
        {item.meta}
      </span>
    </button>
  );
}
const AgentNode = memo(function AgentNode({ data }: NodeProps<GraphNode>) {
  return (
    <div className={"flow-node node-" + data.kind}>
      {["router", "agent"].includes(data.kind) && (
        <Handle type="target" position={Position.Left} />
      )}
      <NodeButton item={data} />
      {data.kind !== "agent" && (
        <Handle type="source" position={Position.Right} />
      )}
    </div>
  );
});
const nodeTypes = { agent: AgentNode };
const modes = ["topo", "live", "failed"] as const;
const pageSize = 3;

export function FlowCanvas({
  data,
  onNavigate,
  onAgent,
  onTask,
  onTasks,
}: {
  data: Overview;
  onNavigate: (page: string) => void;
  onAgent: (id: string) => void;
  onTask: (id: string) => void;
  onTasks: (filter: string) => void;
}) {
  const locale = useLocale();
  const [mode, setMode] = useState<(typeof modes)[number]>("topo");
  const [page, setPage] = useState(0);
  const [compact, setCompact] = useState(
    () => matchMedia("(max-width: 900px)").matches,
  );
  useEffect(() => {
    const media = matchMedia("(max-width: 900px)");
    const update = () => setCompact(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  const { entries, router, agents, live, failed, byId, children } =
    useMemo(() => {
      const live: Task[] = [],
        failed: Task[] = [];
      const byId = new Map<string, Task>();
      const children = new Map<string, Task[]>();
      const counts = new Map<string, { running: number; waiting: number }>();
      for (const task of data.tasks) {
        byId.set(task.id, task);
        if (task.parentTaskId) {
          const siblings = children.get(task.parentTaskId) ?? [];
          siblings.push(task);
          children.set(task.parentTaskId, siblings);
        }
        if (task.status === "failed") failed.push(task);
        if (!["active", "waiting", "pending"].includes(task.status)) continue;
        live.push(task);
        const n = counts.get(task.definition.id) ?? { running: 0, waiting: 0 };
        if (task.status === "active") n.running++;
        else n.waiting++;
        counts.set(task.definition.id, n);
      }
      const channels = data.sources.filter(
        (s) => ["feishu", "discord", "telegram"].includes(s.id) && s.configured,
      );
      const events = data.sources.filter(
        (s) => ["github", "webhook"].includes(s.id) && s.configured,
      );
      const names = (list: typeof channels) =>
        list.map((s) => sourceName(s.id, locale)).join(" · ");
      const entries: Item[] = [
        {
          kind: "bot",
          title: tr("ops.bot"),
          subtitle: names(channels) || tr("ops.noChat"),
          meta: tr("ops.history", {
            v0: channels.reduce((sum, s) => sum + s.count, 0),
          }),
          disabled: !channels.length,
          active: channels.some((s) => s.transport === "available"),
          open: () => onNavigate("connections"),
        },
        {
          kind: "events",
          title: tr("ops.trigger"),
          subtitle: names(events) || "GitHub · Webhook",
          meta: tr("ops.configured", { v0: events.length }),
          disabled: !events.length,
          active: events.some((s) => s.transport === "available"),
          open: () => onNavigate("connections"),
        },
        {
          kind: "console",
          title: tr("nav.console"),
          subtitle: tr("ops.admin"),
          meta: tr("ops.history", {
            v0: data.sources.find((s) => s.id === "console")?.count ?? 0,
          }),
          open: () => onNavigate("console"),
        },
      ];
      if (data.stats.schedules)
        entries.push({
          kind: "events",
          title: tr("nav.automation"),
          subtitle: tr("ops.configuredJobs", { v0: data.stats.schedules }),
          meta: tr("ops.scheduledJobs", { v0: data.stats.enabledSchedules }),
          disabled: !data.stats.enabledSchedules,
          open: () => onNavigate("schedules"),
        });
      const ready = data.agent !== "unconfigured";
      const router: Item = {
        kind: "router",
        title: "Router",
        subtitle: ready ? data.router.model : tr("ops.needModel"),
        meta: data.router.queued
          ? tr("ops.queue", { v0: data.router.queued })
          : !ready
            ? tr("ops.config")
            : data.router.active
              ? tr("flow.assigning")
              : tr("ops.available"),
        active: ready && data.router.active,
        open: () => onNavigate(ready ? "router" : "providers"),
      };
      const agents = [...data.definitions]
        .sort(
          (a, b) =>
            (counts.get(b.id)?.running ?? 0) -
              (counts.get(a.id)?.running ?? 0) ||
            (counts.get(b.id)?.waiting ?? 0) - (counts.get(a.id)?.waiting ?? 0),
        )
        .map((d): Item => {
          const n = counts.get(d.id);
          return {
            kind: "agent",
            title: d.id,
            subtitle: tr("ops.tools", {
              v0: d.skills.length,
              v1: d.mcpServers?.length ?? 0,
            }),
            meta:
              tr("ops.count", { v0: n?.running ?? 0, v1: n?.waiting ?? 0 }) +
              (d.canSpawnSubtasks ? " · " + tr("ops.delegates") : ""),
            active: !!n?.running,
            open: () => onAgent(d.id),
          };
        });
      if (!agents.length)
        agents.push({
          kind: "agent",
          title: tr("agents.add"),
          subtitle: tr("ops.templates"),
          meta: tr("ops.noAgent"),
          disabled: true,
          open: () => onNavigate("agents"),
        });
      return { entries, router, agents, live, failed, byId, children };
    }, [data, locale, onAgent, onNavigate]);
  const tasks = mode === "live" ? live : failed;
  const total = mode === "topo" ? agents.length : tasks.length;
  const pages = Math.ceil(total / pageSize);
  const current = Math.max(0, Math.min(page, pages - 1));
  const start = current * pageSize;
  const visible = agents.slice(start, start + pageSize);
  const nodes: GraphNode[] = [];
  const edges: Edge[] = [];
  const height = Math.max(entries.length, visible.length) * 115;
  function addColumn(items: Item[], column: "input" | "router" | "agents") {
    const x = { input: 0, router: 330, agents: 660 }[column];
    items.forEach((item, i) => {
      const id = column === "router" ? "router" : column + "-" + i;
      nodes.push({
        id,
        type: "agent",
        data: item,
        position: { x, y: (height - items.length * 115) / 2 + i * 115 },
      });
      if (id === "router") return;
      const color = item.disabled
        ? "#bfc8bf"
        : column === "input"
          ? "#c68165"
          : "#6d998d";
      edges.push({
        id: "link-" + id,
        source: column === "input" ? id : "router",
        target: column === "input" ? "router" : id,
        type: "default",
        style: {
          stroke: color,
          strokeWidth: 1.7,
          strokeDasharray: item.disabled ? "5 5" : undefined,
        },
        markerEnd: {
          type: MarkerType.ArrowClosed,
          color,
          width: 15,
          height: 15,
        },
      });
    });
  }
  addColumn(entries, "input");
  addColumn([router], "router");
  addColumn(visible, "agents");
  return (
    <div className="ops-topology">
      <div className="section-title">
        <h2>{tr("overview.flowTitle")}</h2>
        <div className="ops-mode">
          {modes.map((m) => (
            <button
              key={m}
              aria-pressed={mode === m}
              onClick={() => {
                setMode(m);
                setPage(0);
              }}
            >
              {tr("ops." + m)}{" "}
              {m === "topo" ? "" : m === "live" ? live.length : failed.length}
            </button>
          ))}
        </div>
      </div>
      {mode === "topo" ? (
        compact ? (
          <div className="ops-mobile">
            <div>
              {entries.map((item) => (
                <NodeButton key={item.title} item={item} />
              ))}
            </div>
            <ArrowDownIcon />
            <NodeButton item={router} />
            <ArrowDownIcon />
            <div>
              {visible.map((item) => (
                <NodeButton key={item.title} item={item} />
              ))}
            </div>
          </div>
        ) : (
          <div className="flow-canvas">
            <ReactFlow
              key={entries.length}
              nodes={nodes}
              edges={edges}
              nodeTypes={nodeTypes}
              ariaLabelConfig={{
                "controls.ariaLabel": tr("flow.canvasControls"),
                "controls.zoomIn.ariaLabel": tr("flow.zoomIn"),
                "controls.zoomOut.ariaLabel": tr("flow.zoomOut"),
                "controls.fitView.ariaLabel": tr("flow.fitView"),
                "handle.ariaLabel": tr("flow.handlePoint"),
              }}
              fitView
              fitViewOptions={{ padding: 0.09 }}
              minZoom={0.35}
              maxZoom={1.6}
              nodesDraggable={false}
              nodesConnectable={false}
              elementsSelectable={false}
              zoomOnScroll={false}
              preventScrolling={false}
            >
              <Background
                variant={BackgroundVariant.Dots}
                gap={19}
                size={1.1}
                color="#d8dfd8"
              />
              <Controls showInteractive={false} />
            </ReactFlow>
          </div>
        )
      ) : (
        <div className="ops-runs">
          {!tasks.length && (
            <EmptyState
              title={tr(mode === "live" ? "ops.noneActive" : "ops.noneFailed")}
            />
          )}
          {tasks.slice(start, start + pageSize).map((t) => {
            const parent = t.parentTaskId && byId.get(t.parentTaskId);
            const delegated = children.get(t.id) ?? [];
            return (
              <article key={t.id}>
                <span>{sourceName(t.source)}</span>
                {parent && (
                  <button
                    onClick={() => onTask(parent.id)}
                    title={parent.objective}
                  >
                    {parent.definition.id} · #{shortId(parent.id)}
                    <ArrowRightIcon /> {tr("ops.handoff")}
                  </button>
                )}
                <button className="ops-task" onClick={() => onTask(t.id)}>
                  <strong>
                    {t.definition.id} · #{shortId(t.id)}
                  </strong>
                  <span className="ops-objective" title={t.objective}>
                    {t.objective}
                  </span>
                  <Status status={t.status} />
                  <ArrowUpRightIcon size={14} />
                </button>
                {delegated.length > 0 && (
                  <div className="ops-children">
                    <ArrowElbowDownRightIcon size={16} />
                    {tr("details.subtasks")} · {delegated.length}
                    {delegated.slice(0, 3).map((child) => (
                      <button
                        key={child.id}
                        onClick={() => onTask(child.id)}
                        title={child.objective}
                      >
                        {child.definition.id} · #{shortId(child.id)}
                        <Status status={child.status} />
                      </button>
                    ))}
                    {delegated.length > 3 && (
                      <button onClick={() => onTask(t.id)}>
                        {tr("ops.more")}
                      </button>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
      <div className="ops-caption">
        <ArrowBendUpLeftIcon size={16} />
        <span>{tr(mode === "topo" ? "ops.topoHint" : "ops.liveHint")}</span>
        {pages > 1 && (
          <div>
            <button
              disabled={!current}
              aria-label={tr("ops.prev")}
              onClick={() => setPage(current - 1)}
            >
              <CaretLeftIcon size={14} />
            </button>
            {current + 1} / {pages}
            <button
              disabled={current === pages - 1}
              aria-label={tr("ops.next")}
              onClick={() => setPage(current + 1)}
            >
              <CaretRightIcon size={14} />
            </button>
          </div>
        )}
        <a
          href={mode === "topo" ? "#agents" : "#tasks"}
          onClick={(e) => {
            if (mode !== "topo" && !e.metaKey && !e.ctrlKey) {
              e.preventDefault();
              onTasks(mode === "live" ? "open" : "failed");
            }
          }}
        >
          {tr("ops.more")} <ArrowUpRightIcon size={14} />
        </a>
      </div>
    </div>
  );
}
