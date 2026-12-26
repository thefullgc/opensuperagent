import type { Db } from "../db.js";
import { row, rows } from "../db.js";
import type { ScheduleRecord } from "../../types.js";
import { nowIso } from "../../ids.js";

interface ScheduleDbRow {
  id: string;
  cron: string;
  objective: string;
  enabled: number;
  definition: string | null;
  repo_id: string | null;
  last_fired_at: string | null;
  source: string;
  created_at: string;
  updated_at: string;
}

function mapSchedule(r: ScheduleDbRow): ScheduleRecord {
  return {
    id: r.id,
    cron: r.cron,
    objective: r.objective,
    enabled: r.enabled === 1,
    definition: r.definition,
    repoId: r.repo_id,
    lastFiredAt: r.last_fired_at,
    source: r.source === "config" ? "config" : "db",
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export class ScheduleRepo {
  constructor(private readonly db: Db) {}

  get(id: string): ScheduleRecord | null {
    const r = row<ScheduleDbRow>(
      this.db.prepare("SELECT * FROM schedules WHERE id = ?").get(id),
    );
    return r ? mapSchedule(r) : null;
  }

  list(): ScheduleRecord[] {
    return rows<ScheduleDbRow>(
      this.db.prepare("SELECT * FROM schedules ORDER BY id").all(),
    ).map(mapSchedule);
  }

  upsert(input: {
    id: string;
    cron: string;
    objective: string;
    enabled?: boolean;
    definition?: string | null;
    repoId?: string | null;
    source?: "config" | "db";
  }): ScheduleRecord {
    const now = nowIso();
    const existing = this.get(input.id);
    this.db
      .prepare(
        `INSERT INTO schedules
         (id, cron, objective, enabled, definition, repo_id, last_fired_at, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           cron = excluded.cron,
           objective = excluded.objective,
           enabled = excluded.enabled,
           definition = excluded.definition,
           repo_id = excluded.repo_id,
           source = excluded.source,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.id,
        input.cron,
        input.objective,
        input.enabled === false ? 0 : 1,
        input.definition ?? null,
        input.repoId ?? null,
        existing?.lastFiredAt ?? null,
        input.source ?? "db",
        existing?.createdAt ?? now,
        now,
      );
    return this.get(input.id)!;
  }

  markFired(id: string, firedAt: string): void {
    this.db
      .prepare(
        "UPDATE schedules SET last_fired_at = ?, updated_at = ? WHERE id = ?",
      )
      .run(firedAt, nowIso(), id);
  }

  delete(id: string): boolean {
    const res = this.db
      .prepare("DELETE FROM schedules WHERE id = ?")
      .run(id);
    return Number(res.changes) > 0;
  }
}
