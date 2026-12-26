import type { EventBus } from "../events/bus.js";
import type { Store } from "../storage/index.js";

/** Deliver the outcome once. Only the parent agent decides what happens next. */
export function notifyParent(store: Store, events: EventBus, childId: string): boolean {
  const child = store.tasks.get(childId);
  if (!child?.parentTaskId || !store.tasks.isTerminal(child.status)) return false;
  const parent = store.tasks.get(child.parentTaskId);
  if (!parent || store.tasks.isTerminal(parent.status)) return false;

  const externalId = `subtask-settled:${child.id}:${child.status}`;
  if (store.triggers.findByExternal("system", externalId)) return false;
  const remaining = store.tasks.listOpenChildren(parent.id);
  const summary = `Subtask ${child.id} (${child.definition.id}) ${child.status}`;
  store.transaction(() => {
    const trigger = store.triggers.insert({
      source: "system", externalId, actorId: "system", status: "routed",
      payloadRef: `subtask:${child.id}`,
      preview: [
        summary,
        `Objective: ${child.objective}`,
        child.result?.notice,
        child.result?.summary,
        child.branch && `Branch: ${child.branch}`,
        child.result?.artifacts?.length && `Artifacts: ${child.result.artifacts.join(", ")}`,
        `Open subtasks: ${remaining.map((t) => t.id).join(", ") || "none"}`,
      ].filter(Boolean).join("\n"),
    });
    store.inbox.insertOrGet({ target: parent.id, triggerId: trigger.id });
    if (parent.status === "waiting") store.tasks.transition(parent.id, "waiting", "pending");
  });
  events.emit({
    scope: parent.id, kind: "subtask_settled", summary,
    payload: { childTaskId: child.id, status: child.status, remainingOpen: remaining.length },
  });
  return true;
}
