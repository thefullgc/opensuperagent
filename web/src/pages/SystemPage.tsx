import { t as tr, useLocale } from "../i18n";
import { useEffect, useState } from "react";
import {
  api,
  setToken,
  type Overview,
  type SystemInfo,
} from "../api";
import {
  CpuIcon,
  ShieldCheckIcon,
  ArrowUpRightIcon,
} from "@phosphor-icons/react";
import { Button } from "../components/ui/button";
import { PageHeading } from "../components/shared";
const healthStatusCopy = {
  ok: { label: "system.healthOk", hint: "system.healthHintOk" },
  degraded: { label: "system.healthDegraded", hint: "system.healthHintDegraded" },
  attention: { label: "system.healthAttention", hint: "system.healthHintAttention" },
  unconfigured: { label: "system.healthUnconfigured", hint: "system.healthHintUnconfigured" },
} as const;

export function SystemPage({ data }: { data: Overview }) {
  useLocale();
  const [info, setInfo] = useState<SystemInfo | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    api
      .system()
      .then((r) => {
        if (!cancelled) {
          setInfo(r);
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
        description={tr(
          "system.description",
        )}
      />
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
                  <code>{info.health.routing.router ?? tr("system.notConfigured")}</code>
                </dd>
                <dt>{tr("system.workerModel")}</dt>
                <dd>
                  <code>{info.health.routing.worker ?? tr("system.notConfigured")}</code>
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
                <dt>{tr("system.workerQueue")}</dt>
                <dd>
                  {info.health.queues.workers.pending > 0
                    ? tr("system.pendingAge", {
                        v0: info.health.queues.workers.pending,
                        v1: info.health.queues.workers.oldestSeconds,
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
              <dt>Worker / Skills</dt>
              <dd>
                {data.definitions.length} / {data.skills.length}
              </dd>
            </dl>
          </section>
          <section className="panel settings-panel">
            <h2>
              <ShieldCheckIcon />
              {tr("system.connection")}{" "}
            </h2>
            <p className="muted">
              {tr("system.tokenNote")}
            </p>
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
              {tr("system.logout")}{" "}
              <ArrowUpRightIcon />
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
        </div>
    </>
  );
}
