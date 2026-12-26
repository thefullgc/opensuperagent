import { randomUUID } from "node:crypto";
import type { IngressInput } from "../types.js";
import type { Store } from "../storage/index.js";
import { parseCron, previousRunAt, type CronExpression } from "./cron.js";

export interface ScheduleSpec {
  readonly id: string;
  /** Five-field cron in UTC. */
  readonly cron: string;
  /** What the Router receives, in the user's own words. */
  readonly objective: string;
  readonly enabled?: boolean;
  readonly definition?: string | null;
  readonly repoId?: string | null;
}

export interface SchedulerEvents {
  emit(event: {
    scope: string;
    kind: string;
    summary: string;
    payload?: unknown;
  }): void;
}

export interface SchedulerDeps {
  /** Handed to Ingress, which ignores a duplicate `source` + `external_id`. */
  submit(input: IngressInput): { duplicate: boolean } | void;
  events?: SchedulerEvents;
  store?: Store;
}

interface CompiledSchedule {
  readonly spec: ScheduleSpec;
  readonly cron: CronExpression;
  /** Guards against re-submitting the same minute on every pump tick. */
  lastDueMs: number | null;
}

/**
 * Turns configured & DB-backed schedules into Router inputs.
 *
 * One Input per due minute, and only for the latest due minute: a machine that
 * was off for two days fires once, not forty-eight times. `externalId` carries
 * the schedule id and the due time, so `triggers`' UNIQUE(source, external_id)
 * makes a restart at the same minute idempotent as well.
 */
export class Scheduler {
  private compiled: CompiledSchedule[] = [];
  private readonly lastDueById = new Map<string, number>();

  constructor(
    private readonly configSpecs: readonly ScheduleSpec[] = [],
    private readonly deps: SchedulerDeps,
  ) {
    // Validate YAML specs eagerly at construction ("loud failure").
    this.compiled = this.compileSpecs(configSpecs);
    if (this.deps.store) {
      this.syncConfigToStore();
      this.reload();
    }
  }

  private compileSpecs(specs: readonly ScheduleSpec[]): CompiledSchedule[] {
    const seen = new Set<string>();
    return specs
      .filter((spec) => spec.enabled !== false)
      .map((spec) => {
        if (seen.has(spec.id)) throw new Error(`duplicate schedule id: ${spec.id}`);
        seen.add(spec.id);
        return {
          spec,
          cron: parseCron(spec.cron),
          lastDueMs: this.lastDueById.get(spec.id) ?? null,
        };
      });
  }

  /** Sync YAML config schedules into DB without clobbering user-edited DB rows. */
  private syncConfigToStore(): void {
    const store = this.deps.store;
    if (!store) return;
    const ids = new Set(this.configSpecs.map((s) => s.id));
    for (const row of store.schedules.list()) {
      if (row.source === "config" && !ids.has(row.id)) store.schedules.delete(row.id);
    }
    for (const spec of this.configSpecs) {
      const existing = store.schedules.get(spec.id);
      if (!existing || existing.source === "config") {
        store.schedules.upsert({
          id: spec.id,
          cron: spec.cron,
          objective: spec.objective,
          enabled: spec.enabled !== false,
          definition: spec.definition ?? null,
          repoId: spec.repoId ?? null,
          source: "config",
        });
      }
    }
  }

  /** Recompile active schedules from SQLite (hot reload after Web/API edits). */
  reload(): void {
    if (!this.deps.store) return;
    const rows = this.deps.store.schedules.list();
    const next: CompiledSchedule[] = [];
    for (const row of rows) {
      if (!row.enabled) continue;
      const spec: ScheduleSpec = {
        id: row.id,
        cron: row.cron,
        objective: row.objective,
        enabled: row.enabled,
        definition: row.definition,
        repoId: row.repoId,
      };
      // DB-backed schedules never retroactively fire for minutes before they
      // were created (or before their last recorded firing).
      const durableFloor = Math.max(
        Date.parse(row.createdAt) || 0,
        // A web edit (including resume) must not catch up a paused interval.
        row.source === "db" ? Date.parse(row.updatedAt) || 0 : 0,
        row.lastFiredAt ? Date.parse(row.lastFiredAt) || 0 : 0,
      );
      const memFloor = this.lastDueById.get(spec.id) ?? 0;
      const baseline = Math.max(durableFloor, memFloor);
      try {
        next.push({
          spec,
          cron: parseCron(spec.cron),
          lastDueMs: baseline > 0 ? baseline : null,
        });
      } catch (err) {
        console.error(`[schedule] skipping invalid cron for ${spec.id}:`, err);
      }
    }
    this.compiled = next;
  }

  /** Manually fire a schedule immediately (Run Now). */
  triggerNow(id: string): boolean {
    const row = this.deps.store?.schedules.get(id);
    const spec: ScheduleSpec | undefined = row
      ? {
          id: row.id,
          cron: row.cron,
          objective: row.objective,
          enabled: row.enabled,
          definition: row.definition,
          repoId: row.repoId,
        }
      : this.compiled.find((c) => c.spec.id === id)?.spec;
    if (!spec) return false;
    const nowIso = new Date().toISOString();
    const externalId = `${spec.id}:manual:${randomUUID()}`;
    this.deps.submit({
      source: "schedule",
      externalId,
      preview: formatScheduleObjective(spec),
      payload: {
        scheduleId: spec.id,
        firedFor: nowIso,
        manual: true,
        definition: spec.definition ?? null,
        repoId: spec.repoId ?? null,
      },
    });
    this.deps.store?.schedules.markFired(spec.id, nowIso);
    this.lastDueById.set(spec.id, Date.parse(nowIso));
    const compiled = this.compiled.find((entry) => entry.spec.id === spec.id);
    if (compiled) compiled.lastDueMs = Date.parse(nowIso);
    this.deps.events?.emit({
      scope: "system",
      kind: "schedule",
      summary: `Schedule ${spec.id} triggered manually`,
      payload: { scheduleId: spec.id, firedFor: nowIso, manual: true },
    });
    return true;
  }

  tick(now: Date = new Date()): number {
    let fired = 0;
    for (const entry of this.compiled) {
      const due = previousRunAt(entry.cron, now);
      if (!due) continue;
      const dueMs = due.getTime();
      if (entry.lastDueMs !== null && dueMs <= entry.lastDueMs) continue;
      entry.lastDueMs = dueMs;
      this.lastDueById.set(entry.spec.id, dueMs);

      if (this.deps.store?.schedules.hasOpenRun(entry.spec.id)) {
        this.deps.events?.emit({
          scope: "system", kind: "schedule",
          summary: `Skipped ${entry.spec.id}: previous run still open`,
        });
        this.deps.store.schedules.skipOverlapping(entry.spec.id, due.toISOString());
        continue;
      }
      const externalId = `${entry.spec.id}:${due.toISOString()}`;
      const result = this.deps.submit({
        source: "schedule",
        externalId,
        preview: formatScheduleObjective(entry.spec),
        payload: {
          scheduleId: entry.spec.id,
          firedFor: due.toISOString(),
          definition: entry.spec.definition ?? null,
          repoId: entry.spec.repoId ?? null,
        },
      });
      if (!result || !result.duplicate) fired += 1;
      this.deps.store?.schedules.markFired(entry.spec.id, due.toISOString());
      this.deps.events?.emit({
        scope: "system",
        kind: "schedule",
        summary: `Schedule ${entry.spec.id} fired for ${due.toISOString()}`,
        payload: { scheduleId: entry.spec.id, firedFor: due.toISOString() },
      });
    }
    return fired;
  }
}

function formatScheduleObjective(spec: ScheduleSpec): string {
  const hints: string[] = [];
  if (spec.definition) hints.push(`worker=${spec.definition}`);
  if (spec.repoId) hints.push(`repo=${spec.repoId}`);
  return hints.length
    ? `[schedule:${spec.id} ${hints.join(" ")}] ${spec.objective}`
    : spec.objective;
}
