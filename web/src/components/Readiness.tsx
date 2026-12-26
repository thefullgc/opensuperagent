import { WarningCircleIcon, ArrowRightIcon } from "@phosphor-icons/react";
import type { Overview } from "../api";
import { t as tr, useLocale } from "../i18n";

export function Readiness({
  data,
  external: requireExternal = true,
}: {
  data: Overview;
  external?: boolean;
}) {
  useLocale();
  const external = data.sources.filter(
    (s) => s.configured && s.implemented && s.id !== "console",
  );
  const links: [string, string][] = [];
  if (data.agent === "unconfigured")
    links.push(["providers", tr("ops.noModel")]);
  if (!data.definitions.length) links.push(["agents", tr("ops.noAgent")]);
  if (requireExternal && !external.length)
    links.push(["connections", tr("ops.noChannels")]);
  if (!links.length && !data.router.queued) return null;
  return (
    <aside className="ops-readiness">
      {links.length > 0 && <WarningCircleIcon size={17} />}
      {links.map(([page, label]) => (
        <a href={"#" + page} key={page}>
          <span>{label}</span>
          <span>
            <ArrowRightIcon size={14} />
            {tr("nav." + page)}
          </span>
        </a>
      ))}
      {!!data.router.queued && (
        <a href="#trace">
          {tr("ops.queue", { v0: data.router.queued })}
          <ArrowRightIcon size={14} />
          {tr("nav.trace")}
        </a>
      )}
    </aside>
  );
}
