import { triggerText } from "../ingress/text.js";
import type { DataPaths } from "../paths.js";
import type { Store } from "../storage/index.js";
import type { AppConfig } from "../config.js";
import type { SessionManager } from "../session/manager.js";
import { formatRouterBatch } from "./prompts.js";
import type { DeliveryService } from "../delivery/index.js";
import { rows } from "../storage/db.js";
import type { InboxItem } from "../types.js";

/**
 * Router turn loop.
 * When idle + pending inbox → one Run with all pending inputs.
 * Tool side effects are performed by the session facade (Pizza).
 */
export class RouterLoop {
  private running = false;

  constructor(
    private readonly store: Store,
    private readonly sessions: SessionManager,
    private readonly config: AppConfig,
    private readonly paths: DataPaths | undefined,
    private readonly routerPrompt: () => string,
    private readonly delivery: DeliveryService,
  ) {}

  /**
   * Recent turns (user inputs + router replies), oldest first, strictly scoped
   * to the channel/thread(s) present in the current batch. Console history
   * stays confined to console batches and never leaks into external channels,
   * while external threads get their own prior turns for follow-up context.
   */
  private recentConversationFor(
    items: { triggerId: string; source: string; threadId: string | null }[],
    limit = 12,
  ): {
    source: string;
    threadId: string | null;
    role: "user" | "assistant";
    text: string;
  }[] {
    const excludeIds = new Set(items.map((item) => item.triggerId));
    const scopes = new Map<string, { source: string; threadId: string | null }>();
    for (const item of items) {
      if (item.source === "console") {
        scopes.set("console", { source: "console", threadId: null });
      } else if (item.threadId) {
        scopes.set(`${item.source}:${item.threadId}`, {
          source: item.source,
          threadId: item.threadId,
        });
      }
    }
    if (scopes.size === 0) return [];

    const turns: {
      source: string;
      threadId: string | null;
      role: "user" | "assistant";
      text: string;
      at: string;
    }[] = [];

    for (const scope of scopes.values()) {
      const userRows =
        scope.source === "console"
          ? rows<{
              id: string;
              thread_id: string | null;
              preview: string;
              created_at: string;
            }>(
              this.store.db
                .prepare(
                  "SELECT id, thread_id, preview, created_at FROM triggers WHERE source = 'console' ORDER BY created_at DESC, rowid DESC LIMIT ?",
                )
                .all(limit + excludeIds.size),
            )
          : rows<{
              id: string;
              thread_id: string | null;
              preview: string;
              created_at: string;
            }>(
              this.store.db
                .prepare(
                  "SELECT id, thread_id, preview, created_at FROM triggers WHERE source = ? AND thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
                )
                .all(scope.source, scope.threadId, limit + excludeIds.size),
            );

      const replyRows =
        scope.source === "console"
          ? rows<{ target: string; content: string; created_at: string }>(
              this.store.db
                .prepare(
                  "SELECT target, content, created_at FROM deliveries WHERE channel = 'console' ORDER BY created_at DESC, rowid DESC LIMIT ?",
                )
                .all(limit),
            )
          : rows<{ target: string; content: string; created_at: string }>(
              this.store.db
                .prepare(
                  "SELECT target, content, created_at FROM deliveries WHERE channel = ? AND target = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
                )
                .all(scope.source, scope.threadId, limit),
            );

      const scoped = [
        ...userRows
          .filter((r) => !excludeIds.has(r.id))
          .map((r) => ({
            source: scope.source,
            threadId: r.thread_id,
            role: "user" as const,
            text: r.preview,
            at: r.created_at,
          })),
        ...replyRows.map((r) => ({
          source: scope.source,
          threadId: r.target,
          role: "assistant" as const,
          text: r.content,
          at: r.created_at,
        })),
      ]
        .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
        .slice(-limit);
      turns.push(...scoped);
    }

    return turns
      .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
      .map(({ source, threadId, role, text }) => ({
        source,
        threadId,
        role,
        text,
      }));
  }

  /**
   * Never lose a user message silently: each input gets a visible error reply
   * in its own conversation, then the inbox entries are marked done so the
   * same failure does not retry forever on every pump tick.
   */
  private failInputsVisibly(items: InboxItem[], content: string): void {
    for (const item of items) {
      try {
        const trigger = this.store.triggers.get(item.triggerId);
        if (!trigger) continue;
        this.delivery.enqueue({
          channel: trigger.source === "console" ? "console" : trigger.source,
          target: trigger.threadId ?? trigger.id,
          content,
          idempotencyKey: `error:${item.triggerId}`,
        });
      } catch {
        /* best effort */
      }
    }
    this.store.inbox.markDone(items.map((i) => i.id));
  }

  async tick(): Promise<boolean> {
    if (this.running) return false;
    if (!this.sessions.isIdle("router")) return false;

    const pending = this.store.inbox.listPending("router");
    if (
      pending.length === 0 &&
      !this.store.runs.findActive(this.sessions.ensureSession("router").id)
    )
      return false;

    this.running = true;
    try {
      let handle;
      try {
        handle = await this.sessions.open("router", {
          systemPrompt: this.routerPrompt(),
          model: this.config.models.router,
        });
      } catch (error) {
        // Session-open failures are almost always configuration errors
        // (invalid provider/model), not transient network issues. Retrying
        // every pump tick would spin forever while the user only sees
        // "Router is processing", so fail the pending inputs visibly instead.
        const reason = error instanceof Error ? error.message : String(error);
        // An active-but-idle run is a crashed/interrupted turn awaiting
        // recovery. Its accepted inputs are invisible to listPending, so
        // strand them nowhere: settle the run and fail those inputs too,
        // otherwise the loop spins on the same run forever.
        const session = this.store.sessions.getByOwner("router");
        const active = session
          ? this.store.runs.findActive(session.id)
          : null;
        const stranded = active
          ? this.store.inbox.listAccepted(active.id)
          : [];
        this.failInputsVisibly(
          [...pending, ...stranded],
          `Router 无法启动（配置错误）：${reason.slice(0, 300)}。请检查 Provider 与模型设置后重新发送。\nRouter could not start (configuration error): ${reason.slice(0, 300)}. Check provider/model settings, then resend.`,
        );
        if (active) {
          this.store.runs.transition(active.id, active.status, "failed");
        }
        throw error;
      }

      const batch = this.sessions.beginRun("router", (items) => {
        const enriched = items.map((i) => {
          const t = this.store.triggers.get(i.triggerId)!;
          return {
            triggerId: t.id,
            source: t.source,
            threadId: t.threadId,
            actorId: t.actorId,
            preview: this.paths ? triggerText(this.paths, t) : t.preview,
          };
        });
        return formatRouterBatch({
          openTasks: this.store.tasks.listOpen(),
          items: enriched,
          conversation: this.recentConversationFor(enriched),
        });
      });
      if (!batch) return false;

      this.store.runs.transition(batch.run.id, "pending", "submitted");
      try {
        await handle.prompt(batch.promptText);
        this.store.inbox.markDone(batch.items.map((i) => i.id));
      } catch (error) {
        this.store.runs.transition(batch.run.id, "submitted", "failed");
        const reason = error instanceof Error ? error.message : String(error);
        this.failInputsVisibly(
          batch.items,
          `Router 处理这条消息时出错了：${reason.slice(0, 300)}。请稍后重试或重新发送。\nRouter failed while handling this message: ${reason.slice(0, 300)}. Please try again.`,
        );
        throw error;
      } finally {
        if (this.store.runs.get(batch.run.id)?.status === "submitted") {
          this.store.runs.transition(batch.run.id, "submitted", "completed");
        }
      }
      return true;
    } finally {
      this.running = false;
    }
  }
}
