import { useConfirm } from "@/components/ui/form-context";
import { LanguageSelector } from "../components/LanguageSelector";
import { TranslateIcon } from "@phosphor-icons/react";
import { t as tr, useLocale } from "../i18n";
import { useEffect, useState } from "react";
import {
  api,
  setToken,
  type MetricsInfo,
  type Overview,
  type SystemInfo,
} from "../api";
import {
  ArrowClockwiseIcon,
  CpuIcon,
  CubeIcon,
  ShieldCheckIcon,
  ArrowUpRightIcon,
} from "@phosphor-icons/react";
import { Button } from "../components/ui/button";
import { PageHeading } from "../components/shared";
const healthStatusCopy = {
  ok: { label: "system.healthOk", hint: "system.healthHintOk" },
  degraded: {
    label: "system.healthDegraded",
    hint: "system.healthHintDegraded",
  },
  attention: {
    label: "system.healthAttention",
    hint: "system.healthHintAttention",
  },
  unconfigured: {
    label: "system.healthUnconfigured",
    hint: "system.healthHintUnconfigured",
  },
} as const;

export function SystemPage({ data }: { data: Overview }) {
  const ask = useConfirm();
  useLocale();
  const [info, setInfo] = useState<SystemInfo | null>(null);
  const [metrics, setMetrics] = useState<MetricsInfo | null>(null);
  const [gcBusy, setGcBusy] = useState(false);
  const [gcNote, setGcNote] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    Promise.all([api.system(), api.metrics().catch(() => null)])
      .then(([r, m]) => {
        if (!cancelled) {
          setInfo(r);
          setMetrics(m);
          setError("");
        }
      })
      .catch((e) => {
        if (!cancelled) setError(String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [data.generatedAt]);
  return (
    <>
      <PageHeading
        eyebrow="SYSTEM"
        title={tr("system.title")}
        description={tr("system.description")}
      />
      <section className="panel ui-preferences">
        <h2>
          <TranslateIcon size={19} />
          {tr("ui.preferences")}
        </h2>
        <LanguageSelector />
      </section>
      <div className="settings-grid">
        {info?.health && (
          <section className="panel settings-panel health-panel">
            <h2>
              <ShieldCheckIcon />
              {tr("system.health")}
            </h2>
            <div className="health-status-row">
              <span className={`state-dot health-dot-${info.health.status}`} />
              <b>{tr(healthStatusCopy[info.health.status].label)}</b>
              <span className="muted">
                {tr(healthStatusCopy[info.health.status].hint)}
              </span>
            </div>
            <dl>
              <dt>{tr("system.routerModel")}</dt>
              <dd>
                <code>
                  {info.health.routing.router ?? tr("system.notConfigured")}
                </code>
              </dd>
              <dt>{tr("system.agentModel")}</dt>
              <dd>
                <code>
                  {info.health.routing.agent ?? tr("system.notConfigured")}
                </code>
              </dd>
              <dt>{tr("system.routerQueue")}</dt>
              <dd>
                {info.health.queues.router.pending > 0
                  ? tr("system.pendingAge", {
                      v0: info.health.queues.router.pending,
                      v1: info.health.queues.router.oldestSeconds,
                    })
                  : tr("system.queueClear")}
              </dd>
              <dt>{tr("system.agentQueue")}</dt>
              <dd>
                {info.health.queues.agents.pending > 0
                  ? tr("system.pendingAge", {
                      v0: info.health.queues.agents.pending,
                      v1: info.health.queues.agents.oldestSeconds,
                    })
                  : tr("system.queueClear")}
              </dd>
              <dt>{tr("system.deliveryQueue")}</dt>
              <dd>
                {info.health.queues.deliveries.pending > 0
                  ? tr("system.pendingAge", {
                      v0: info.health.queues.deliveries.pending,
                      v1: info.health.queues.deliveries.oldestSeconds,
                    })
                  : tr("system.queueClear")}
              </dd>
            </dl>
            {info.health.errors.lastHour > 0 ? (
              <div className="health-errors">
                <h3>
                  {tr("system.errorCount", { v0: info.health.errors.lastHour })}
                </h3>
                <ul>
                  {info.health.errors.recent.map((e, i) => (
                    <li key={i}>
                      <code>{e.scope}</code>{" "}
                      <span className="muted">
                        {new Date(e.createdAt).toLocaleTimeString()}
                      </span>
                      <p>{e.summary}</p>
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <p className="muted">{tr("system.noRecentErrors")}</p>
            )}
          </section>
        )}
        <section className="panel settings-panel">
          <h2>
            <CpuIcon />
            {tr("system.instance")}{" "}
          </h2>
          {error && <div className="error-banner">{error}</div>}
          <dl>
            <dt>{tr("system.runMode")}</dt>
            <dd>
              {data.agent === "llm"
                ? tr("system.modeLlm")
                : tr("system.modeUnconfigured")}
            </dd>
            <dt>{tr("system.listen")}</dt>
            <dd>{info?.listen ?? tr("system.loading")}</dd>
            <dt>{tr("system.dataDir")}</dt>
            <dd>
              <code>{info?.dataRoot ?? tr("system.loading")}</code>
            </dd>
            <dt>{tr("system.capacity")}</dt>
            <dd>
              {data.stats.active} / {data.stats.capacity}
            </dd>
            <dt>
              {tr("ops.agent")} / {tr("nav.skills")}
            </dt>
            <dd>
              {data.definitions.length} / {data.skills.length}
            </dd>
          </dl>
        </section>
        {info?.runtime && (
          <section className="panel settings-panel">
            <h2>
              <CubeIcon />
              {tr("system.runtimeTitle")}
            </h2>
            <dl>
              <dt>{tr("system.runtimeProviders")}</dt>
              <dd>
                {info.runtime.providers.length > 0 ? (
                  info.runtime.providers
                    .map(
                      (p) =>
                        `${p.displayName} [${p.capabilities.isolationLevel}]: ${
                          p.health.available
                            ? p.health.version || "ready"
                            : p.health.reason || "unavailable"
                        }`,
                    )
                    .join(" · ")
                ) : (
                  <span>{tr("runtime.providersUnavailable")}</span>
                )}
              </dd>
              <dt>{tr("system.egressProxy")}</dt>
              <dd>
                {info.runtime.egressProxyPort > 0 ? (
                  <code>:{info.runtime.egressProxyPort}</code>
                ) : (
                  <span>—</span>
                )}
                {info.runtime.egressCaReady ? " · HTTPS CA" : ""}
              </dd>
              <dt>{tr("runtime.tabEnvs")}</dt>
              <dd>{info.runtime.environments}</dd>
              <dt>{tr("runtime.tabSandboxes")}</dt>
              <dd>
                {info.runtime.activeSandboxes} {tr("runtime.running")} / {info.runtime.pausedSandboxes} {tr("runtime.paused")}
                {typeof info.runtime.warmPoolReady === "number" && info.runtime.warmPoolReady > 0
                  ? ` · ${info.runtime.warmPoolReady} warm`
                  : ""}
              </dd>
              <dt>{tr("runtime.tabWorkers")}</dt>
              <dd>
                {info.runtime.onlineWorkers}
                {info.runtime.queuedWorkItems > 0 ? ` · ${info.runtime.queuedWorkItems} queued` : ""}
              </dd>
            </dl>
          </section>
        )}
        <section className="panel settings-panel">
          <h2>
            <ShieldCheckIcon />
            {tr("system.connection")}{" "}
          </h2>
          <p className="muted">{tr("system.tokenNote")}</p>
          <Button
            variant="outline"
            onClick={() => {
              void api
                .logout()
                .catch(() => undefined)
                .finally(() => {
                  setToken("");
                  location.reload();
                });
            }}
          >
            {tr("system.logout")} <ArrowUpRightIcon />
          </Button>
          <dl>
            <dt>{tr("system.unknownOps")}</dt>
            <dd>{info?.unknownOps ?? 0}</dd>
            <dt>{tr("system.pendingDeliveries")}</dt>
            <dd>{info?.pendingDeliveries ?? 0}</dd>
            <dt>{tr("system.externalChannels")}</dt>
            <dd>{tr("system.seeConnections")}</dd>
          </dl>
        </section>
        {metrics && (
          <section className="panel settings-panel">
            <h2>
              <CpuIcon />
              {tr("system.usageTitle")}
            </h2>
            <dl>
              <dt>{tr("system.tokensInput")}</dt>
              <dd>{metrics.tokens.inputTokens.toLocaleString()}</dd>
              <dt>{tr("system.tokensOutput")}</dt>
              <dd>{metrics.tokens.outputTokens.toLocaleString()}</dd>
              <dt>{tr("system.estimatedCost")}</dt>
              <dd>${metrics.tokens.estimatedCostUsd.toFixed(4)}</dd>
              <dt>{tr("details.collaboration")}</dt>
              <dd>
                {metrics.tasks.subtasks} {tr("system.subtasks")}
              </dd>
              <dt>{tr("system.mcpSummary")}</dt>
              <dd>
                {metrics.mcp.connected}/{metrics.mcp.configured} (
                {metrics.mcp.tools} {tr("system.mcpTools")})
              </dd>
            </dl>
            <Button
              variant="outline"
              disabled={gcBusy}
              onClick={async () => {
                if (
                  !(await ask({
                    message: tr("ui.gc"),
                    action: tr("system.runGc"),
                    danger: true,
                  }))
                )
                  return;
                setGcBusy(true);
                void api
                  .runGc()
                  .then((r) => {
                    setGcNote(
                      tr("system.gcDone", {
                        v0: r.journalDeleted,
                        v1: r.blobsDeleted,
                        v2: r.workspacesCleaned,
                      }),
                    );
                    return api.metrics().then(setMetrics);
                  })
                  .catch((e) => setGcNote(String(e)))
                  .finally(() => setGcBusy(false));
              }}
            >
              <ArrowClockwiseIcon /> {tr("system.runGc")}
            </Button>
            {gcNote && (
              <p className="muted" style={{ marginTop: 8 }}>
                {gcNote}
              </p>
            )}
          </section>
        )}
      </div>
    </>
  );
}
