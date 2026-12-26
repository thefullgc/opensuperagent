import type { EventBus } from "../events/bus.js";

/**
 * Extensible governance & audit hook seam.
 *
 * Today the default gate allows all authorized calls and writes structured
 * audit records to the durable journal. Later phases (Human-in-the-Loop
 * approval flows, RBAC, per-member quotas) plug in here without modifying
 * Worker, MCP, subtask, or Git callers.
 */
export type PolicyActionKind = "mcp" | "subtask" | "shell" | "git" | "delivery";

export interface PolicyContext {
  readonly kind: PolicyActionKind;
  readonly action: string;
  readonly taskId?: string;
  readonly actorId?: string | null;
  readonly target: string;
  readonly args?: unknown;
}

export type PolicyDecision =
  | { readonly decision: "allow" }
  | { readonly decision: "deny"; readonly reason: string }
  | {
      readonly decision: "require_approval";
      readonly reason: string;
      readonly approvalId?: string;
    };

export interface PolicyGate {
  evaluate(ctx: PolicyContext): PolicyDecision | Promise<PolicyDecision>;
}

export interface AuditEntry {
  readonly actorId?: string | null;
  readonly taskId?: string;
  readonly kind: PolicyActionKind;
  readonly action: string;
  readonly target: string;
  readonly outcome: "allowed" | "denied" | "approval_required" | "succeeded" | "failed";
  readonly detail?: string;
  readonly metadata?: Record<string, unknown>;
}

export interface AuditSink {
  record(entry: AuditEntry): void;
}

export class AllowAllPolicyGate implements PolicyGate {
  evaluate(): PolicyDecision {
    return { decision: "allow" };
  }
}

export class JournalAuditSink implements AuditSink {
  constructor(
    private readonly events: EventBus,
    private readonly redact: (s: string) => string = (s) => s,
  ) {}

  record(entry: AuditEntry): void {
    const scope = entry.taskId ?? "system";
    const summary = this.redact(
      `[audit:${entry.kind}] ${entry.action} ${entry.target} -> ${entry.outcome}${entry.detail ? `: ${entry.detail}` : ""}`,
    ).slice(0, 240);
    this.events.emit({
      scope,
      kind: "audit",
      summary,
      payload: {
        actorId: entry.actorId ?? null,
        kind: entry.kind,
        action: entry.action,
        target: entry.target,
        outcome: entry.outcome,
        detail: entry.detail ? this.redact(entry.detail).slice(0, 500) : undefined,
        ...(entry.metadata ? { metadata: entry.metadata } : {}),
      },
    });
  }
}

export interface RuntimeHooks {
  policy: PolicyGate;
  audit: AuditSink;
}

export class PolicyDeniedError extends Error {
  readonly code = "POLICY_DENIED";
  constructor(
    readonly decision: Exclude<PolicyDecision, { decision: "allow" }>,
  ) {
    super(
      decision.decision === "require_approval"
        ? `Approval required: ${decision.reason}`
        : `Policy denied: ${decision.reason}`,
    );
    this.name = "PolicyDeniedError";
  }
}

export async function enforcePolicy(
  hooks: RuntimeHooks | undefined,
  ctx: PolicyContext,
): Promise<void> {
  if (!hooks) return;
  const result = await hooks.policy.evaluate(ctx);
  if (result.decision === "allow") {
    hooks.audit.record({
      actorId: ctx.actorId,
      taskId: ctx.taskId,
      kind: ctx.kind,
      action: ctx.action,
      target: ctx.target,
      outcome: "allowed",
    });
    return;
  }
  hooks.audit.record({
    actorId: ctx.actorId,
    taskId: ctx.taskId,
    kind: ctx.kind,
    action: ctx.action,
    target: ctx.target,
    outcome: result.decision === "require_approval" ? "approval_required" : "denied",
    detail: result.reason,
  });
  throw new PolicyDeniedError(result);
}
