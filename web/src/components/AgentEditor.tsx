import { Tabs } from "radix-ui";
import { useConfirm } from "@/components/ui/form-context";
import { Checkbox } from "@/components/ui/checkbox";
import { Select } from "@/components/ui/select";
import { t as tr, useLocale } from "../i18n";
import { useEffect, useState, type FormEvent } from "react";
import { RobotIcon } from "@phosphor-icons/react";
import {
  api,
  type RuntimeSettings,
  type AgentDefinition,
  type EnvironmentInfo,
  type VaultInfo,
} from "../api";
import { profileLabel } from "../lib/modelref";
import { Button } from "./ui/button";
import { EditorDialog } from "@/components/ui/editor-dialog";

const AGENT_TOOLS = ["_read", "_write", "_edit", "_skill"];
const TOOL_LABELS: Record<string, string> = {
  _read: "agents.toolRead",
  _write: "agents.toolWrite",
  _edit: "agents.toolEdit",
  _skill: "agents.toolSkill",
};

type Draft = {
  id: string;
  description: string;
  systemPrompt: string;
  /** Either a routing profile (agent) or a pinned provider/model ref. */
  modelChoice: string;
  tools: string[];
  skills: string[];
  allowShell: boolean;
  mcpServers: string[];
  canSpawnSubtasks: boolean;
  environmentId: string;
  vaultIds: string[];
  envText: string;
  memoryNamespaces: string;
};

function choiceOf(definition: AgentDefinition | null): string {
  if (definition?.modelSelection)
    return `${definition.modelSelection.providerId}/${definition.modelSelection.model}`;
  return definition?.model ?? "agent";
}

function draftFrom(definition: AgentDefinition | null): Draft {
  return {
    id: definition?.id ?? "",
    description: definition?.description ?? "",
    systemPrompt: definition?.systemPrompt ?? "",
    modelChoice: choiceOf(definition),
    tools: [...(definition?.tools ?? ["_read", "_write", "_edit", "_skill"])],
    skills: [...(definition?.skills ?? [])],
    allowShell: definition?.cli?.allowShell ?? false,
    mcpServers: [...(definition?.mcpServers ?? [])],
    canSpawnSubtasks: definition?.canSpawnSubtasks ?? false,
    environmentId: definition?.environmentId ?? "",
    vaultIds: [...(definition?.vaultIds ?? [])],
    envText: Object.entries(definition?.env ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .join("\n"),
    memoryNamespaces: (definition?.memoryNamespaces ?? []).join(", "),
  };
}

function parseAgentEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

/** `provider/model` pins a concrete model; anything else is a routing profile. */
function parseChoice(choice: string): {
  model: string;
  modelSelection: { providerId: string; model: string } | null;
} {
  const slash = choice.indexOf("/");
  if (slash > 0)
    return {
      model: "agent",
      modelSelection: {
        providerId: choice.slice(0, slash),
        model: choice.slice(slash + 1),
      },
    };
  return { model: choice, modelSelection: null };
}

export function AgentEditor({
  existingIds,
  definition,
  restoring = false,
  skills,
  skillDescriptions = {},
  profiles = [],
  open,
  onOpenChange,
  onSaved,
}: {
  existingIds: string[];
  /** Null creates a new agent. */
  definition: AgentDefinition | null;
  restoring?: boolean;
  skills: string[];
  /** Skill name → description, shown next to each skill option. */
  skillDescriptions?: Record<string, string>;
  /** Known routing profiles, offered as suggestions for the model field. */
  profiles?: string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}) {
  const ask = useConfirm();
  useLocale();
  const [tab, setTab] = useState("basic");
  const editing = definition != null;
  const [draft, setDraft] = useState<Draft>(() => draftFrom(definition));
  const [settings, setSettings] = useState<RuntimeSettings | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [appFilter, setAppFilter] = useState("");
  const [appStatus, setAppStatus] = useState<
    Awaited<ReturnType<typeof api.mcpServers>>["status"]
  >([]);
  const [environments, setEnvironments] = useState<EnvironmentInfo[]>([]);
  const [vaults, setVaults] = useState<VaultInfo[]>([]);
  const [skillFilter, setSkillFilter] = useState("");

  useEffect(() => {
    if (open) {
      setTab("basic");
      setAppFilter("");
      setSkillFilter("");
      setDraft(draftFrom(definition));
      setError("");
      void api
        .settings()
        .then(setSettings)
        .catch((e) => setError(String(e)));
      void api
        .mcpServers()
        .then((r) => setAppStatus(r.status))
        .catch((e) => setError(String(e)));
      void api
        .environments()
        .then((r) => setEnvironments(r.environments))
        .catch(() => {});
      void api
        .vaults()
        .then((r) => setVaults(r.vaults))
        .catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const tools =
    draft.skills.length && !draft.tools.includes("_skill")
      ? [...draft.tools, "_skill"]
      : draft.tools;
  const servers = settings?.mcpServers ?? [];
  const serverIds = [
    ...new Set([...servers.map((s) => s.id), ...draft.mcpServers]),
  ];
  const modelOptions = [
    ...[...new Set(["agent", ...profiles])].map((value) => ({
      value,
      label: profileLabel(value),
      group: tr("agents.modelGroupProfiles"),
    })),
    ...(settings?.providers ?? []).flatMap((provider) =>
      provider.models.map((model) => ({
        value: provider.id + "/" + model,
        label: provider.id + "/" + model,
        group: tr("agents.modelGroupPinned"),
      })),
    ),
  ];
  if (!modelOptions.some((o) => o.value === draft.modelChoice))
    modelOptions.push({
      value: draft.modelChoice,
      label: draft.modelChoice,
      group: "",
    });
  const skillChoices = [...new Set([...skills, ...draft.skills])];
  const matchingSkills = skillChoices.filter((skill) =>
    (skill + " " + tr(skillDescriptions[skill] ?? ""))
      .toLowerCase()
      .includes(skillFilter.toLowerCase()),
  );

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (
      !/^[a-zA-Z0-9_-]+$/.test(draft.id) ||
      !draft.description.trim() ||
      !draft.systemPrompt.trim()
    ) {
      setTab("basic");
      setError(tr("ui.basicRequired"));
      return;
    }
    if (!editing && existingIds.includes(draft.id.trim())) {
      setTab("basic");
      setError(tr("ui.duplicateAgent"));
      return;
    }
    if (!tools.length) {
      setTab("permissions");
      setError(tr("agents.error.toolsRequired"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const { model, modelSelection } = parseChoice(draft.modelChoice);
      if (
        restoring &&
        !(await ask({
          message: tr("ops.restorePrompt", { v0: draft.id }),
          action: tr("ops.restore"),
          danger: false,
        }))
      )
        return;
      const parsedEnv = parseAgentEnv(draft.envText);
      const memoryNamespaces = draft.memoryNamespaces
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      await api.saveDefinition(draft.id.trim(), {
        description: draft.description.trim(),
        systemPrompt: draft.systemPrompt,
        model,
        tools,
        skills: draft.skills,
        cli: { allowShell: draft.allowShell },
        modelSelection,
        mcpServers: draft.mcpServers,
        canSpawnSubtasks: draft.canSpawnSubtasks,
        ...(draft.environmentId ? { environmentId: draft.environmentId } : {}),
        ...(draft.vaultIds.length ? { vaultIds: draft.vaultIds } : {}),
        ...(Object.keys(parsedEnv).length ? { env: parsedEnv } : {}),
        ...(memoryNamespaces.length ? { memoryNamespaces } : {}),
      });
      onOpenChange(false);
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <EditorDialog
      className="agent-editor"
      open={open}
      close={() => onOpenChange(false)}
      title={
        editing
          ? tr("agents.editTitle") + " · " + draft.id
          : tr("agents.createTitle")
      }
      description={tr("agents.editorBody")}
      icon={<RobotIcon size={21} />}
      busy={busy}
      error={error}
      dirty={JSON.stringify(draft) !== JSON.stringify(draftFrom(definition))}
      saveLabel={tr(restoring ? "ops.restore" : "agents.save")}
      onSubmit={save}
    >
      <Tabs.Root className="ui-editor-tabs" value={tab} onValueChange={setTab}>
        <Tabs.List aria-label={tr("nav.agents")}>
          {["basic", "permissions", "runtime", "capabilities"].map((key) => (
            <Tabs.Trigger key={key} value={key}>
              {tr("ui." + key)}
            </Tabs.Trigger>
          ))}
        </Tabs.List>
        <Tabs.Content value="basic">
          {!editing && !draft.description && !draft.systemPrompt && (
            <Button
              type="button"
              variant="outline"
              onClick={() =>
                setDraft({
                  ...draft,
                  id: draft.id,
                  description: tr("agents.leadDescription"),
                  systemPrompt: tr("agents.leadPrompt"),
                  canSpawnSubtasks: true,
                })
              }
            >
              {tr("agents.leadTemplate")}
            </Button>
          )}
          <label>
            {tr("agents.field.id")}
            <small>{tr("agents.field.idHint")}</small>
            <input
              required
              maxLength={60}
              pattern="[a-zA-Z0-9_\-]+"
              disabled={editing}
              placeholder="code-review"
              value={draft.id}
              onChange={(e) => setDraft({ ...draft, id: e.target.value })}
            />
          </label>
          <label>
            {tr("agents.field.description")}
            <small>{tr("agents.field.descriptionHint")}</small>
            <input
              required
              maxLength={2000}
              placeholder={tr("ui.exampleRole")}
              value={draft.description}
              onChange={(e) =>
                setDraft({ ...draft, description: e.target.value })
              }
            />
          </label>
          <label>
            {tr("agents.field.systemPrompt")}
            <small>{tr("agents.field.systemPromptHint")}</small>
            <textarea
              required
              rows={7}
              placeholder={tr("ui.examplePrompt")}
              value={draft.systemPrompt}
              onChange={(e) =>
                setDraft({ ...draft, systemPrompt: e.target.value })
              }
            />
          </label>
        </Tabs.Content>
        <Tabs.Content value="permissions">
          <div className="form-columns">
            <label>
              {tr("agents.field.model")}
              <Select
                value={draft.modelChoice}
                onValueChange={(next) =>
                  setDraft({ ...draft, modelChoice: next })
                }
                options={modelOptions}
              />
            </label>
            <label>
              {tr("agents.field.allowShell")}
              <Select
                value={draft.allowShell ? "true" : "false"}
                onValueChange={(next) =>
                  setDraft({ ...draft, allowShell: next === "true" })
                }
                options={[
                  { value: "false", label: tr("agents.shellOff") },
                  { value: "true", label: tr("agents.shellOn") },
                ]}
              />
            </label>
          </div>
          <fieldset className="agent-checks">
            <legend>{tr("agents.field.tools")}</legend>
            <div className="check-list">
              {AGENT_TOOLS.map((tool) => (
                <label key={tool} className="check-row">
                  <Checkbox
                    disabled={tool === "_skill" && !!draft.skills.length}
                    checked={tools.includes(tool)}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        tools: e.target.checked
                          ? [...draft.tools, tool]
                          : draft.tools.filter((name) => name !== tool),
                      })
                    }
                  />
                  <code>{tool}</code>
                  <small>{tr(TOOL_LABELS[tool] ?? tool)}</small>
                </label>
              ))}
            </div>
          </fieldset>
          <label className="check-row">
            <Checkbox
              toggle
              checked={draft.canSpawnSubtasks}
              onChange={(e) =>
                setDraft({ ...draft, canSpawnSubtasks: e.target.checked })
              }
            />
            <span>{tr("agents.field.canSpawnSubtasks")}</span>
          </label>
        </Tabs.Content>
        <Tabs.Content value="runtime">
          <label>
            {tr("agents.field.environment")}
            <small>{tr("agents.field.environmentHint")}</small>
            <Select
              value={draft.environmentId || "__default__"}
              onValueChange={(next) =>
                setDraft({
                  ...draft,
                  environmentId: next === "__default__" ? "" : next,
                })
              }
              options={[
                { value: "__default__", label: tr("agents.defaultRuntime") },
                ...(draft.environmentId &&
                !environments.some((e) => e.id === draft.environmentId)
                  ? [
                      {
                        value: draft.environmentId,
                        label: `${draft.environmentId} (${tr("agents.missing")})`,
                      },
                    ]
                  : []),
                ...environments.map((env) => ({
                  value: env.id,
                  label: `${env.name} (${env.id} · ${env.spec.network.policy})`,
                })),
              ]}
            />
          </label>
          <fieldset className="agent-checks">
            <legend>
              {tr("agents.field.vaults")} · {draft.vaultIds.length}
            </legend>
            <small>{tr("agents.field.vaultsHint")}</small>
            {vaults.length === 0 && draft.vaultIds.length === 0 ? (
              <p className="muted">{tr("vaults.empty")}</p>
            ) : (
              <div className="check-list">
                {vaults.map((v) => (
                  <label key={v.id} className="check-row">
                    <Checkbox
                      checked={draft.vaultIds.includes(v.id)}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          vaultIds: e.target.checked
                            ? [...draft.vaultIds, v.id]
                            : draft.vaultIds.filter((id) => id !== v.id),
                        })
                      }
                    />
                    <span className="check-name">{v.name}</span>
                    <small>
                      {v.scope} · {v.credentials.length} {tr("vaults.credCount")}
                    </small>
                  </label>
                ))}
                {draft.vaultIds
                  .filter((id) => !vaults.some((v) => v.id === id))
                  .map((missingId) => (
                    <label key={missingId} className="check-row">
                      <Checkbox
                        checked
                        onChange={() =>
                          setDraft({
                            ...draft,
                            vaultIds: draft.vaultIds.filter((id) => id !== missingId),
                          })
                        }
                      />
                      <span className="check-name">{missingId}</span>
                      <small>{tr("agents.missing")}</small>
                    </label>
                  ))}
              </div>
            )}
          </fieldset>
          <label>
            {tr("agents.field.env")}
            <small>{tr("runtime.envVarsHint")}</small>
            <textarea
              rows={3}
              placeholder={"LOG_LEVEL=debug\nTARGET_ENV=staging"}
              value={draft.envText}
              onChange={(e) => setDraft({ ...draft, envText: e.target.value })}
            />
          </label>
          <label>
            {tr("agents.field.memoryNamespaces")}
            <small>{tr("agents.field.memoryNamespacesHint")}</small>
            <input
              placeholder="global, agent:coding"
              value={draft.memoryNamespaces}
              onChange={(e) =>
                setDraft({ ...draft, memoryNamespaces: e.target.value })
              }
            />
          </label>
        </Tabs.Content>
        <Tabs.Content value="capabilities">
          <fieldset className="agent-checks">
            <legend>
              {tr("agents.field.skills")} · {draft.skills.length}
            </legend>
            <small>{tr("agents.skillHint")}</small>
            {skillChoices.length > 4 && (
              <input
                className="check-filter"
                type="search"
                placeholder={tr("agents.filterSkills")}
                aria-label={tr("agents.filterSkills")}
                value={skillFilter}
                onChange={(e) => setSkillFilter(e.target.value)}
              />
            )}
            <div className="check-list">
              {!matchingSkills.length && !!skillChoices.length && (
                <small>{tr("ui.noMatch")}</small>
              )}
              {matchingSkills.map((skill) => (
                <label key={skill} className="check-row">
                  <Checkbox
                    checked={draft.skills.includes(skill)}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        skills: e.target.checked
                          ? [...draft.skills, skill]
                          : draft.skills.filter((name) => name !== skill),
                      })
                    }
                  />
                  <span className="check-name">{skill}</span>
                  {!skills.includes(skill) && (
                    <small>{tr("agents.missing")}</small>
                  )}
                  {skillDescriptions[skill] && (
                    <small>{tr(skillDescriptions[skill])}</small>
                  )}
                </label>
              ))}
            </div>
            {!skillChoices.length && (
              <p className="muted">{tr("agents.noSkills")}</p>
            )}
          </fieldset>
          <fieldset className="agent-checks">
            <legend>
              {tr("agents.field.mcpServers")} · {draft.mcpServers.length}
            </legend>
            <small>{tr("agents.appHint")}</small>
            {!settings ? (
              <small>{tr("shell.loading")}</small>
            ) : !serverIds.length ? (
              <p className="muted">{tr("agents.noMcpServers")}</p>
            ) : (
              <>
                {serverIds.length > 4 && (
                  <input
                    className="check-filter"
                    type="search"
                    value={appFilter}
                    onChange={(e) => setAppFilter(e.target.value)}
                    placeholder={tr("agents.appSearch")}
                    aria-label={tr("agents.appSearch")}
                  />
                )}
                <div className="check-list">
                  {serverIds.map((id) => {
                    const server = servers.find((s) => s.id === id);
                    const status = appStatus.find((s) => s.id === id);
                    const names = server?.allowedTools.length
                      ? server.allowedTools
                      : (status?.tools.map((t) => t.name) ?? []);
                    const mounted = draft.mcpServers.includes(id);
                    if (
                      ![id, server?.name, ...names]
                        .join(" ")
                        .toLowerCase()
                        .includes(appFilter.toLowerCase())
                    )
                      return null;
                    return (
                      <label key={id} className="check-row">
                        <Checkbox
                          checked={mounted}
                          disabled={!server?.enabled && !mounted}
                          onChange={(e) =>
                            setDraft({
                              ...draft,
                              mcpServers: e.target.checked
                                ? [...draft.mcpServers, id]
                                : draft.mcpServers.filter((v) => v !== id),
                            })
                          }
                        />
                        <span className="check-name">{server?.name || id}</span>
                        <small>
                          {server
                            ? tr(
                                "apps." +
                                  (server.enabled
                                    ? (status?.state ?? "idle")
                                    : "disabled"),
                              )
                            : tr("agents.missing")}
                          {names.length > 0 && " · " + names.join(", ")}
                        </small>
                      </label>
                    );
                  })}
                </div>
              </>
            )}
          </fieldset>
        </Tabs.Content>
      </Tabs.Root>
    </EditorDialog>
  );
}
