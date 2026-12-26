import { t as tr } from "../i18n";
import { useEffect, useState } from "react";
import { api, type ModelRouting, type RuntimeSettings, type AgentDefinition } from "../api";

/**
 * Settings are needed wherever a profile name must be resolved to
 * provider/model. Fetched once per page session and shared.
 */
let cache: RuntimeSettings | null = null;
let inflight: Promise<RuntimeSettings> | null = null;
const listeners = new Set<() => void>();

function load(): void {
  if (cache || inflight) return;
  inflight = api
    .settings()
    .then((s) => {
      cache = s;
      listeners.forEach((l) => l());
      return s;
    })
    .catch(() => {
      inflight = null;
      return null as never;
    });
}

export function useSettings(): RuntimeSettings | null {
  const [, tick] = useState(0);
  useEffect(() => {
    load();
    const bump = () => tick((n) => n + 1);
    listeners.add(bump);
    return () => {
      listeners.delete(bump);
    };
  }, []);
  return cache;
}

/** Call after mutating settings so consumers refetch. */
export function invalidateSettings(): void {
  cache = null;
  inflight = null;
  load();
}

/** The effective selection of a routing profile: profile override or the default agent. */
export function resolveProfile(
  routing: ModelRouting,
  profile: string,
): { providerId: string; model: string; inherited: boolean } | null {
  const own = routing.profiles[profile];
  if (own) return { ...own, inherited: false };
  if (routing.agent) return { ...routing.agent, inherited: true };
  return null;
}

export function profileLabel(id: string) {
  if (id === "agent") return tr("ops.normal");
  if (id === "agent-strong") return tr("ops.strong");
  if (id === "agent-fast") return tr("ops.fast");
  return id;
}

export interface ModelRef {
  /** Compact main label, e.g. deepseek/deepseek-flash or the profile name. */
  primary: string;
  /** Extra context shown dimmed; empty when there is nothing to add. */
  secondary: string;
  /** True when the reference cannot be resolved to a configured provider. */
  broken: boolean;
}

/**
 * Human-readable model reference for an agent definition.
 * A pinned provider always renders as provider/model. A routing profile
 * renders as the profile name plus its resolved provider/model when known.
 */
export function modelRef(
  definition: Pick<AgentDefinition, "model" | "modelSelection">,
  settings: RuntimeSettings | null,
): ModelRef {
  const pinned = definition.modelSelection;
  if (pinned) {
    const provider = settings?.providers.find((p) => p.id === pinned.providerId);
    const broken = !!settings && (!provider || !provider.models.includes(pinned.model));
    return {
      primary: `${pinned.providerId}/${pinned.model}`,
      secondary: provider ? provider.name : pinned.providerId,
      broken,
    };
  }
  const profile = definition.model;
  if (!settings) return { primary: profileLabel(profile), secondary: "", broken: false };
  const resolved = resolveProfile(settings.routing, profile);
  if (!resolved) return { primary: profileLabel(profile), secondary: "", broken: true };
  return {
    primary: profileLabel(profile),
    secondary: `${resolved.providerId}/${resolved.model}${resolved.inherited ? "" : ""}`,
    broken: false,
  };
}
