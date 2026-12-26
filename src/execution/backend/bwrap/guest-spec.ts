/** Written by the host into the session directory. It must not contain an API key. */
export interface GuestSpec {
  taskId: string;
  sessionId: string;
  systemPrompt: string;
  tools: string[];
  mcpServers?: string[];
  allowShell: boolean;
  skillsDir: string;
  workspace: string;
  eventsPath: string;
  agentDir: string;
}

export function assertGuestSpec(value: unknown): GuestSpec {
  if (!value || typeof value !== "object") throw new Error("guest spec is missing");
  const record = value as Record<string, unknown>;
  if ("apiKey" in record) throw new Error("guest spec must not contain apiKey");
  const tools = record.tools;
  if (!Array.isArray(tools) || !tools.every((tool) => typeof tool === "string")) {
    throw new Error("guest spec tools are invalid");
  }
  const servers = record.mcpServers;
  if (servers !== undefined && (!Array.isArray(servers) || !servers.every(id => typeof id === "string")))
    throw new Error("guest spec apps are invalid");
  for (const key of [
    "taskId",
    "sessionId",
    "systemPrompt",
    "skillsDir",
    "workspace",
    "eventsPath",
    "agentDir",
  ] as const) {
    if (typeof record[key] !== "string") throw new Error(`guest spec ${key} is invalid`);
  }
  if (typeof record.allowShell !== "boolean") throw new Error("guest spec allowShell is invalid");
  return {
    taskId: record.taskId as string,
    sessionId: record.sessionId as string,
    systemPrompt: record.systemPrompt as string,
    tools,
    ...(servers ? { mcpServers: servers } : {}),
    allowShell: record.allowShell,
    skillsDir: record.skillsDir as string,
    workspace: record.workspace as string,
    eventsPath: record.eventsPath as string,
    agentDir: record.agentDir as string,
  };
}
