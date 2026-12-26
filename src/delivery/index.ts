import type { Store } from "../storage/index.js";
import type { Delivery } from "../types.js";
import { HttpError } from "../channels/http.js";

export interface DeliveryChannel {
  readonly name: string;
  isEnabled?(): boolean;
  send(delivery: Delivery): Promise<{ externalMessageId: string | null }>;
}

export class ConsoleChannel implements DeliveryChannel {
  readonly name = "console";
  async send(delivery: Delivery) {
    return { externalMessageId: `console:${delivery.id}` };
  }
}

export interface DeliveryOptions {
  maxRetryAttempts?: number;
  baseRetryMs?: number;
  onEnqueue?: () => void;
  onScheduleRetry?: (delayMs: number) => void;
}

export class DeliveryService {
  private readonly channels = new Map<string, DeliveryChannel>();
  private flushing: Promise<number> | null = null;
  private readonly maxRetryAttempts: number;
  private readonly baseRetryMs: number;

  constructor(
    private readonly store: Store,
    private readonly onStatus?: (delivery: Delivery, error?: string) => void,
    private readonly options: DeliveryOptions = {},
  ) {
    this.maxRetryAttempts = options.maxRetryAttempts ?? 5;
    this.baseRetryMs = options.baseRetryMs ?? 2000;
    this.register(new ConsoleChannel());
  }

  register(channel: DeliveryChannel) {
    this.channels.set(channel.name, channel);
  }

  recoverInterrupted(): number {
    return Number(
      this.store.db
        .prepare(
          "UPDATE deliveries SET status = 'unknown' WHERE status = 'sending'",
        )
        .run().changes,
    );
  }

  enqueue(input: {
    channel: string;
    target: string;
    content: string;
    idempotencyKey: string;
  }): Delivery {
    // A schedule is a trigger, not a transport. Keep a durable console copy
    // even when the optional notification to an existing conversation fails.
    const delivery = this.store.deliveries.insert(
      input.channel === "schedule" ? { ...input, channel: "console" } : input,
    );
    if (input.channel === "schedule") {
      const route = this.store.db.prepare(`SELECT t.id, t.source FROM schedule_runs r
        JOIN threads t ON t.id=r.notify_thread WHERE r.trigger_id=?`).get(input.target);
      if (route) this.store.deliveries.insert({
        channel: String(route.source), target: String(route.id), content: input.content,
        idempotencyKey: `notify:${input.idempotencyKey}`,
      });
    }
    this.options.onEnqueue?.();
    return delivery;
  }

  flushPending(): Promise<number> {
    if (this.flushing) return this.flushing;
    this.flushing = this.flush().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async flush(): Promise<number> {
    const groups = new Map<string, Delivery[]>();
    const blocked = new Set(
      this.store.db
        .prepare(
          "SELECT DISTINCT channel, target FROM deliveries WHERE status IN ('sending','unknown')",
        )
        .all()
        .map((r) => `${r.channel}:${r.target}`),
    );
    const nowIso = new Date().toISOString();
    // Destinations with an earlier pending item currently in backoff must wait
    // so per-destination message ordering is strictly preserved.
    const backingOff = new Set<string>();
    for (const delivery of this.store.deliveries.listPending()) {
      const key = `${delivery.channel}:${delivery.target}`;
      if (blocked.has(key) || backingOff.has(key)) continue;
      if (delivery.nextRetryAt && delivery.nextRetryAt > nowIso) {
        backingOff.add(key);
        continue;
      }
      const group = groups.get(key);
      if (group) group.push(delivery);
      else groups.set(key, [delivery]);
    }
    let sent = 0;
    const queues = [...groups.values()];
    // Preserve ordering in one destination; unrelated destinations progress independently.
    await Promise.all(
      Array.from({ length: Math.min(8, queues.length) }, async () => {
        while (queues.length)
          for (const delivery of queues.shift()!) {
            const channel = this.channels.get(delivery.channel);
            if (channel?.isEnabled && !channel.isEnabled()) break;
            if (
              !this.store.deliveries.markStatus(
                delivery.id,
                "pending",
                "sending",
              )
            )
              continue;
            try {
              if (!channel)
                throw new HttpError(400, "No registered delivery channel");
              const result = await channel.send(delivery);
              this.store.deliveries.markSent(
                delivery.id,
                result.externalMessageId,
              );
              sent++;
              this.onStatus?.(this.store.deliveries.get(delivery.id)!);
            } catch (error) {
              const message = String(error);
              // Explicit pre-execution rejections (429 rate limit / 503 unavailable)
              // are safe to retry with backoff without risking duplicate sends.
              if (
                error instanceof HttpError &&
                (error.status === 429 || error.status === 503)
              ) {
                const nextAttempt = (delivery.attempts ?? 0) + 1;
                if (nextAttempt <= this.maxRetryAttempts) {
                  const backoffMs = Math.min(
                    60_000,
                    Math.max(
                      error.retryAfterMs ?? 0,
                      this.baseRetryMs * 2 ** (nextAttempt - 1),
                    ),
                  );
                  const nextRetryAt = new Date(
                    Date.now() + backoffMs,
                  ).toISOString();
                  this.store.deliveries.scheduleRetry(
                    delivery.id,
                    nextAttempt,
                    nextRetryAt,
                    message,
                  );
                  this.onStatus?.(
                    this.store.deliveries.get(delivery.id)!,
                    `${message} (retry ${nextAttempt}/${this.maxRetryAttempts} in ${Math.round(backoffMs / 1000)}s)`,
                  );
                  this.options.onScheduleRetry?.(backoffMs);
                  break;
                }
                this.store.deliveries.markStatus(
                  delivery.id,
                  "sending",
                  "failed",
                  message,
                );
                this.onStatus?.(
                  this.store.deliveries.get(delivery.id)!,
                  `${message} (exhausted ${this.maxRetryAttempts} retries)`,
                );
                continue;
              }
              // A timeout/5xx may have happened after the remote side accepted the message.
              const status =
                error instanceof HttpError && error.status < 500
                  ? "failed"
                  : "unknown";
              this.store.deliveries.markStatus(
                delivery.id,
                "sending",
                status,
                message,
              );
              this.onStatus?.(
                this.store.deliveries.get(delivery.id)!,
                message,
              );
              if (status === "unknown") break;
            }
          }
      }),
    );
    return sent;
  }
}
