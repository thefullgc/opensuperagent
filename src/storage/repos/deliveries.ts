import type { Db } from "../db.js";
import { row, rows } from "../db.js";
import type { Delivery, DeliveryStatus } from "../../types.js";
import { newId, nowIso } from "../../ids.js";

interface DeliveryRow {
  id: string;
  idempotency_key: string;
  channel: string;
  target: string;
  content: string;
  status: string;
  external_message_id: string | null;
  attempts: number;
  next_retry_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

function mapDelivery(r: DeliveryRow): Delivery {
  return {
    id: r.id,
    idempotencyKey: r.idempotency_key,
    channel: r.channel,
    target: r.target,
    content: r.content,
    status: r.status as DeliveryStatus,
    externalMessageId: r.external_message_id,
    attempts: r.attempts ?? 0,
    nextRetryAt: r.next_retry_at ?? null,
    lastError: r.last_error ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export class DeliveryRepo {
  constructor(private readonly db: Db) {}

  get(id: string): Delivery | null {
    const r = row<DeliveryRow>(
      this.db.prepare("SELECT * FROM deliveries WHERE id = ?").get(id),
    );
    return r ? mapDelivery(r) : null;
  }

  findByKey(idempotencyKey: string): Delivery | null {
    const r = row<DeliveryRow>(
      this.db
        .prepare("SELECT * FROM deliveries WHERE idempotency_key = ?")
        .get(idempotencyKey),
    );
    return r ? mapDelivery(r) : null;
  }

  insert(input: {
    idempotencyKey: string;
    channel: string;
    target: string;
    content: string;
  }): Delivery {
    const existing = this.findByKey(input.idempotencyKey);
    if (existing) return existing;

    const id = newId("dlv");
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO deliveries
         (id, idempotency_key, channel, target, content, status, external_message_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`,
      )
      .run(
        id,
        input.idempotencyKey,
        input.channel,
        input.target,
        input.content,
        now,
        now,
      );
    return {
      id,
      idempotencyKey: input.idempotencyKey,
      channel: input.channel,
      target: input.target,
      content: input.content,
      status: "pending",
      externalMessageId: null,
      attempts: 0,
      nextRetryAt: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
  }

  markSent(id: string, externalMessageId: string | null): boolean {
    const result = this.db
      .prepare(
        `UPDATE deliveries
         SET status = 'sent', external_message_id = ?, updated_at = ?
         WHERE id = ? AND status IN ('pending', 'sending')`,
      )
      .run(externalMessageId, nowIso(), id);
    return Number(result.changes) > 0;
  }

  markStatus(
    id: string,
    from: DeliveryStatus,
    to: DeliveryStatus,
    lastError?: string | null,
  ): boolean {
    const result =
      lastError !== undefined
        ? this.db
            .prepare(
              "UPDATE deliveries SET status = ?, last_error = ?, updated_at = ? WHERE id = ? AND status = ?",
            )
            .run(to, lastError, nowIso(), id, from)
        : this.db
            .prepare(
              "UPDATE deliveries SET status = ?, updated_at = ? WHERE id = ? AND status = ?",
            )
            .run(to, nowIso(), id, from);
    return Number(result.changes) > 0;
  }

  requeueFailed(id: string, updatedAt: string): boolean {
    // Require the specific failure the operator inspected. A later failure
    // must not be retried by a stale confirmation or a duplicate click.
    const result = this.db.prepare(
      `UPDATE deliveries SET status = 'pending', attempts = 0,
       last_error = NULL, next_retry_at = NULL, updated_at = ?
       WHERE id = ? AND status = 'failed' AND updated_at = ?`,
    ).run(nowIso(), id, updatedAt);
    return Number(result.changes) === 1;
  }

  scheduleRetry(
    id: string,
    attempts: number,
    nextRetryAt: string,
    lastError: string,
  ): boolean {
    const result = this.db
      .prepare(
        `UPDATE deliveries
         SET status = 'pending', attempts = ?, next_retry_at = ?, last_error = ?, updated_at = ?
         WHERE id = ? AND status = 'sending'`,
      )
      .run(attempts, nextRetryAt, lastError, nowIso(), id);
    return Number(result.changes) > 0;
  }

  listPending(): Delivery[] {
    return rows<DeliveryRow>(
      this.db
        .prepare(
          "SELECT * FROM deliveries WHERE status = 'pending' ORDER BY created_at, rowid",
        )
        .all(),
    ).map(mapDelivery);
  }

  listDuePending(now = nowIso()): Delivery[] {
    return rows<DeliveryRow>(
      this.db
        .prepare(
          `SELECT * FROM deliveries
           WHERE status = 'pending'
             AND (next_retry_at IS NULL OR next_retry_at <= ?)
           ORDER BY created_at, rowid`,
        )
        .all(now),
    ).map(mapDelivery);
  }

  listByTarget(channel: string, target: string, limit = 100): Delivery[] {
    return rows<DeliveryRow>(
      this.db
        .prepare(
          `SELECT * FROM deliveries
           WHERE channel = ? AND target = ?
           ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        )
        .all(channel, target, limit),
    ).map(mapDelivery);
  }

  hasExternalMessageId(externalMessageId: string): boolean {
    const r = row<{ x: number }>(
      this.db
        .prepare(
          "SELECT 1 AS x FROM deliveries WHERE external_message_id = ? LIMIT 1",
        )
        .get(externalMessageId),
    );
    return !!r;
  }
}
