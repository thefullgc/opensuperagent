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
  notify_thread: string | null;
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
    notifyThread: r.notify_thread,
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
    notifyThread?: string | null;
    repoId?: string | null;
    source?: "config" | "db";
  }): ScheduleRecord {
    const now = nowIso();
    const existing = this.get(input.id);
    this.db
      .prepare(
        `INSERT INTO schedules
         (id, cron, objective, enabled, definition, repo_id, notify_thread, last_fired_at, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           cron = excluded.cron,
           objective = excluded.objective,
           enabled = excluded.enabled,
           definition = excluded.definition,
           repo_id = excluded.repo_id,
           notify_thread = excluded.notify_thread,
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
        input.notifyThread ?? null,
        existing?.lastFiredAt ?? null,
        input.source ?? "db",
        existing?.createdAt ?? now,
        now,
      );
    return this.get(input.id)!;
  }

  recordRun(triggerId: string, id: string, manual: boolean, firedAt: string): void {
    this.db.prepare(`INSERT INTO schedule_runs
      (trigger_id, schedule_id, repo_id, notify_thread, manual, fired_at)
      SELECT ?, id, repo_id, notify_thread, ?, ? FROM schedules WHERE id = ?`)
      .run(triggerId, manual ? 1 : 0, firedAt, id);
  }

  hasOpenRun(id: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM schedule_runs r WHERE schedule_id = ? AND (
      EXISTS (SELECT 1 FROM tasks t WHERE t.origin_trigger_id = r.trigger_id
        AND t.status IN ('pending','active','waiting')) OR
      EXISTS (SELECT 1 FROM inbox i WHERE i.trigger_id = r.trigger_id
        AND i.target = 'router' AND i.status IN ('pending','accepted'))
    ) LIMIT 1`).get(id);
  }

  history(id: string) {
    return this.db.prepare(`SELECT r.trigger_id AS triggerId, r.manual, r.fired_at AS firedAt,
      t.id AS taskId, t.objective, json_extract(t.definition,'$.id') AS worker,
      COALESCE(t.status, CASE WHEN r.error IS NOT NULL THEN 'failed'
        WHEN d.status IS NOT NULL THEN 'replied' ELSE 'pending' END) AS status,
      COALESCE(r.error, d.content) AS notice, d.status AS delivery,
      n.status AS notification, n.last_error AS notificationError
      FROM schedule_runs r
      LEFT JOIN tasks t ON t.origin_trigger_id=r.trigger_id AND t.parent_task_id IS NULL
      LEFT JOIN deliveries d ON d.id=(SELECT id FROM deliveries WHERE target=r.trigger_id
        AND channel='console' ORDER BY rowid DESC LIMIT 1)
      LEFT JOIN deliveries n ON n.idempotency_key='notify:' || d.idempotency_key
      WHERE r.schedule_id=? ORDER BY r.fired_at DESC LIMIT 20`).all(id);
  }

  skipOverlapping(id: string, due: string): void {
    this.db.prepare("UPDATE schedules SET updated_at=? WHERE id=?").run(due, id);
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
