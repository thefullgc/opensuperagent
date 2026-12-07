import { t as tr, useLocale } from "../i18n";
import { useState, type FormEvent } from "react";
import {
  CheckCircleIcon,
  FloppyDiskIcon,
  IdentificationCardIcon,
  PlusIcon,
  TrashIcon,
} from "@phosphor-icons/react";
import {
  api,
  type AgentCatalog,
  type AgentParameters,
  type AgentRecord,
  type AgentRole,
  type RuntimeSettings,
  type WorkerDefinition,
} from "../api";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";

const roleTools: Record<AgentRole, string[]> = {
  router: [
    "list_tasks",
    "read_task",
    "read_trigger",
    "start_task",
    "send_to_task",
    "stop_task",
    "reply",
  ],
  watchdog: ["list_tasks", "read_task", "read_trigger"],
  worker: ["_read", "_write", "_edit", "_skill"],
};

type Draft = {
  name: string;
  instructions: string;
  description: string;
  providerId: string;
  model: string;
  tools: string[];
  skills: string[];
  allowShell: "" | "true" | "false";
  slot: string;
};

function blankDraft(role: AgentRole, slot = ""): Draft {
  return {
    name: "",
    instructions: "",
    description: "",
    providerId: "",
    model: "",
    tools: [],
    skills: [],
    allowShell: "",
    slot: slot || (role === "worker" ? "" : role),
  };
}

function draftFrom(agent: AgentRecord, version: number, slot: string): Draft {
  const parameters = agent.versions.find((item) => item.version === version)?.parameters;
  return {
    name: agent.name,
    instructions: parameters?.instructions ?? "",
    description: parameters?.description ?? "",
    providerId: parameters?.providerId ?? "",
    model: parameters?.model ?? "",
    tools: [...(parameters?.tools ?? [])],
    skills: [...(parameters?.skills ?? [])],
    allowShell:
      parameters?.allowShell == null ? "" : parameters.allowShell ? "true" : "false",
    slot,
  };
}

function toParameters(role: AgentRole, draft: Draft): AgentParameters {
  const providerId = draft.providerId || null;
  return {
    instructions: draft.instructions,
    description: draft.description,
    providerId,
    model: providerId ? draft.model || null : null,
    tools: draft.tools,
    skills: role === "worker" ? draft.skills : [],
    allowShell:
      role === "worker" ? (draft.allowShell === "" ? null : draft.allowShell === "true") : null,
  };
}

function isPinned(catalog: AgentCatalog, agent: AgentRecord, version: number): boolean {
  const binding = { agentId: agent.id, version };
  if (agent.role === "router")
    return (
      catalog.bindings.router?.agentId === binding.agentId &&
      catalog.bindings.router.version === version
    );
  if (agent.role === "watchdog")
    return (
      catalog.bindings.watchdog?.agentId === binding.agentId &&
      catalog.bindings.watchdog.version === version
    );
  return Object.values(catalog.bindings.workers).some(
    (item) => item.agentId === agent.id && item.version === version,
  );
}

export function AgentSettings({
  catalog,
  settings,
  definitions,
  skills,
  onSaved,
}: {
  catalog: AgentCatalog;
  settings: RuntimeSettings;
  definitions: WorkerDefinition[];
  skills: string[];
  onSaved: (catalog: AgentCatalog) => void;
}) {
  useLocale();
  const [selectedId, setSelectedId] = useState(catalog.agents[0]?.id ?? "");
  const selected = catalog.agents.find((agent) => agent.id === selectedId) ?? catalog.agents[0];
  const [version, setVersion] = useState(selected?.versions.at(-1)?.version ?? 1);
  const [draft, setDraft] = useState<Draft>(() =>
    selected ? draftFrom(selected, selected.versions.at(-1)?.version ?? 1, workerSlot(catalog, selected)) : blankDraft("worker"),
  );
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [creating, setCreating] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [createDraft, setCreateDraft] = useState({ id: "", name: "", role: "worker" as AgentRole });

  const choose = (agent: AgentRecord, nextVersion = agent.versions.at(-1)?.version ?? 1) => {
    setSelectedId(agent.id);
    setVersion(nextVersion);
    setDraft(draftFrom(agent, nextVersion, workerSlot(catalog, agent)));
    setNotice("");
    setError("");
  };

  const run = async (label: string, action: () => Promise<AgentCatalog>, after?: (next: AgentCatalog) => void) => {
    setBusy(label);
    setError("");
    setNotice("");
    try {
      const next = await action();
      onSaved(next);
      after?.(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  };

  const saveVersion = (event: FormEvent) => {
    event.preventDefault();
    if (!selected) return;
    const parameters = toParameters(selected.role, draft);
    void run("save", async () => {
      let next = catalog;
      if (draft.name.trim() && draft.name.trim() !== selected.name)
        next = await api.renameAgent(selected.id, draft.name.trim());
      const current = next.agents.find((agent) => agent.id === selected.id) ?? selected;
      const saved = current.versions.find((item) => item.version === version)?.parameters;
      const changed = JSON.stringify(saved) !== JSON.stringify(parameters);
      if (changed) next = await api.saveAgentVersion(selected.id, { parameters });
      return next;
    }, (next) => {
      const agent = next.agents.find((item) => item.id === selected.id);
      if (!agent) return;
      const latest = agent.versions.at(-1)?.version ?? version;
      setVersion(latest);
      setDraft(draftFrom(agent, latest, draft.slot));
      setNotice(tr("agents.savedVersion", { v0: latest }));
    });
  };

  const pin = () => {
    if (!selected) return;
    const binding = { agentId: selected.id, version };
    void run("pin", () => {
      if (selected.role === "router") return api.saveAgentBindings({ router: binding });
      if (selected.role === "watchdog") return api.saveAgentBindings({ watchdog: binding });
      const slot = draft.slot.trim() || selected.id;
      return api.saveAgentBindings({ workers: { [slot]: binding } });
    }, () => setNotice(tr("agents.pinnedSaved", { v0: version })));
  };

  const provider = settings.providers.find((item) => item.id === draft.providerId);
  const pinned = selected ? isPinned(catalog, selected, version) : false;
  const toolChoices = selected ? roleTools[selected.role] : [];
  const skillChoices = [...new Set([...skills, ...draft.skills])];

  return (
    <div className="model-settings">
      <div className="settings-explainer">
        <IdentificationCardIcon size={18} />
        <span>{tr("agents.explainer")}</span>
      </div>
      <section className="panel settings-panel model-routing">
        <div className="section-title">
          <div>
            <h2>{tr("agents.bindingsTitle")}</h2>
            <span>{tr("agents.bindingsHint")}</span>
          </div>
        </div>
        <div className="agent-bindings">
          <BindingLine
            label={tr("agents.role.router")}
            value={formatBinding(catalog.bindings.router)}
            onClear={
              catalog.bindings.router
                ? () => void run("unpin", () => api.saveAgentBindings({ router: null }))
                : undefined
            }
          />
          <BindingLine
            label={tr("agents.role.watchdog")}
            value={formatBinding(catalog.bindings.watchdog)}
            onClear={
              catalog.bindings.watchdog
                ? () => void run("unpin", () => api.saveAgentBindings({ watchdog: null }))
                : undefined
            }
          />
          {Object.entries(catalog.bindings.workers).map(([slot, binding]) => (
            <BindingLine
              key={slot}
              label={`${tr("agents.role.worker")} · ${slot}`}
              value={formatBinding(binding)}
              onClear={() =>
                void run("unpin", () => api.saveAgentBindings({ workers: { [slot]: null } }))
              }
            />
          ))}
          {!catalog.bindings.router && !catalog.bindings.watchdog && !Object.keys(catalog.bindings.workers).length && (
            <p className="muted">{tr("agents.noBindings")}</p>
          )}
        </div>
      </section>
      <section className="panel provider-section">
        <div className="section-title">
          <div>
            <h2>{tr("agents.sectionTitle")}</h2>
            <span>
              {catalog.agents.length} {tr("agents.count")}
            </span>
          </div>
          <Button variant="outline" onClick={() => setCreating(true)}>
            <PlusIcon />
            {tr("agents.add")}
          </Button>
        </div>
        <div className="provider-layout">
          <div className="provider-list">
            {catalog.agents.map((agent) => (
              <button
                type="button"
                className={selected?.id === agent.id ? "active" : ""}
                key={agent.id}
                onClick={() => choose(agent)}
              >
                <IdentificationCardIcon size={19} />
                <span>
                  <strong>{agent.name}</strong>
                  <small>
                    {tr(`agents.role.${agent.role}`)}
                    {" · "}v{agent.versions.at(-1)?.version}
                  </small>
                </span>
              </button>
            ))}
            {!catalog.agents.length && <p className="muted">{tr("agents.empty")}</p>}
          </div>
          {selected && (
            <form className="provider-editor settings-form" onSubmit={saveVersion}>
              <div className="form-heading">
                <h3>{selected.name}</h3>
                {pinned && (
                  <span className="key-status">
                    <CheckCircleIcon size={14} />
                    {tr("agents.pinned")}
                  </span>
                )}
              </div>
              <div className="version-row" role="list" aria-label={tr("agents.versions")}>
                {selected.versions.map((item) => (
                  <button
                    type="button"
                    key={item.version}
                    className={item.version === version ? "active" : ""}
                    onClick={() => choose(selected, item.version)}
                  >
                    v{item.version}
                    {isPinned(catalog, selected, item.version) ? ` · ${tr("agents.pinned")}` : ""}
                  </button>
                ))}
              </div>
              <p className="muted">{tr("agents.viewingVersion", { v0: version })}</p>
              {error && <div className="error-banner">{error}</div>}
              {notice && <p className="muted">{notice}</p>}
              <label>
                {tr("agents.name")}
                <input
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  required
                  maxLength={100}
                />
              </label>
              <label>
                {tr("agents.instructions")}
                <small>{tr("agents.instructionsHint")}</small>
                <textarea
                  rows={8}
                  value={draft.instructions}
                  onChange={(e) => setDraft({ ...draft, instructions: e.target.value })}
                />
              </label>
              <label>
                {tr("agents.descriptionField")}
                <small>{tr("agents.descriptionHint")}</small>
                <input
                  value={draft.description}
                  onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                  maxLength={2000}
                />
              </label>
              <div className="form-columns">
                <label>
                  {tr("agents.model")}
                  <small>{tr("agents.modelHint")}</small>
                  <select
                    value={draft.providerId}
                    onChange={(e) =>
                      setDraft({ ...draft, providerId: e.target.value, model: "" })
                    }
                  >
                    <option value="">{tr("agents.modelDefault")}</option>
                    {settings.providers.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {tr("agents.modelId")}
                  <select
                    value={draft.model}
                    disabled={!draft.providerId}
                    onChange={(e) => setDraft({ ...draft, model: e.target.value })}
                  >
                    <option value="">{tr("agents.modelPick")}</option>
                    {(provider?.models ?? []).map((model) => (
                      <option key={model} value={model}>
                        {model}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <fieldset className="agent-checks">
                <legend>{tr("agents.tools")}</legend>
                <small>{tr("agents.toolsHint")}</small>
                {toolChoices.map((tool) => (
                  <label key={tool}>
                    <input
                      type="checkbox"
                      checked={draft.tools.includes(tool)}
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
                  </label>
                ))}
              </fieldset>
              {selected.role === "worker" && (
                <>
                  <label>
                    {tr("agents.allowShell")}
                    <select
                      value={draft.allowShell}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          allowShell: e.target.value as Draft["allowShell"],
                        })
                      }
                    >
                      <option value="">{tr("agents.allowShellInherit")}</option>
                      <option value="true">{tr("agents.allowShellOn")}</option>
                      <option value="false">{tr("agents.allowShellOff")}</option>
                    </select>
                  </label>
                  <fieldset className="agent-checks">
                    <legend>{tr("agents.skills")}</legend>
                    <small>{tr("agents.skillsHint")}</small>
                    {skillChoices.map((skill) => (
                      <label key={skill}>
                        <input
                          type="checkbox"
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
                        {skill}
                      </label>
                    ))}
                    {!skillChoices.length && <p className="muted">{tr("agents.noSkills")}</p>}
                  </fieldset>
                  <label>
                    {tr("agents.workerSlot")}
                    <small>{tr("agents.workerSlotHint")}</small>
                    <input
                      value={draft.slot}
                      maxLength={60}
                      onChange={(e) => setDraft({ ...draft, slot: e.target.value })}
                    />
                  </label>
                  {!!definitions.length && (
                    <label>
                      {tr("agents.copyDefinition")}
                      <select
                        value=""
                        onChange={(e) => {
                          const definition = definitions.find((item) => item.id === e.target.value);
                          if (!definition) return;
                          setDraft({
                            ...draft,
                            instructions: definition.systemPrompt,
                            description: definition.description,
                            tools: definition.tools.filter((tool) => roleTools.worker.includes(tool)),
                            skills: [...definition.skills],
                            allowShell: definition.cli?.allowShell ? "true" : "false",
                            slot: definition.id,
                            providerId: definition.modelSelection?.providerId ?? draft.providerId,
                            model: definition.modelSelection?.model ?? draft.model,
                          });
                        }}
                      >
                        <option value="">{tr("agents.copyDefinitionPlaceholder")}</option>
                        {definitions.map((definition) => (
                          <option key={definition.id} value={definition.id}>
                            {definition.id}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                </>
              )}
              <div className="form-action-row">
                <Button type="submit" disabled={!!busy}>
                  <FloppyDiskIcon />
                  {busy === "save" ? tr("common.saving") : tr("agents.saveVersion")}
                </Button>
                <Button type="button" variant="outline" disabled={!!busy} onClick={pin}>
                  {tr("agents.pin", { v0: version })}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  className="danger-button"
                  disabled={!!busy}
                  onClick={() => setConfirmDelete(true)}
                >
                  <TrashIcon />
                </Button>
              </div>
            </form>
          )}
        </div>
      </section>
      <Dialog open={creating} onOpenChange={setCreating}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{tr("agents.createTitle")}</DialogTitle>
            <DialogDescription>{tr("agents.createBody")}</DialogDescription>
          </DialogHeader>
          <form
            className="settings-form"
            onSubmit={(event) => {
              event.preventDefault();
              void run("create", () =>
                api.createAgent({
                  id: createDraft.id.trim(),
                  name: createDraft.name.trim(),
                  role: createDraft.role,
                  parameters: {},
                }),
              (next) => {
                setCreating(false);
                const created = next.agents.find((agent) => agent.id === createDraft.id.trim());
                if (created) choose(created);
                setCreateDraft({ id: "", name: "", role: "worker" });
                setNotice(tr("agents.created"));
              });
            }}
          >
            {error && <div className="error-banner">{error}</div>}
            <label>
              {tr("agents.id")}
              <small>{tr("agents.idHint")}</small>
              <input
                required
                maxLength={60}
                value={createDraft.id}
                onChange={(e) => setCreateDraft({ ...createDraft, id: e.target.value })}
              />
            </label>
            <label>
              {tr("agents.name")}
              <input
                required
                maxLength={100}
                value={createDraft.name}
                onChange={(e) => setCreateDraft({ ...createDraft, name: e.target.value })}
              />
            </label>
            <label>
              {tr("agents.role")}
              <select
                value={createDraft.role}
                onChange={(e) =>
                  setCreateDraft({ ...createDraft, role: e.target.value as AgentRole })
                }
              >
                <option value="worker">{tr("agents.role.worker")}</option>
                <option value="router">{tr("agents.role.router")}</option>
                <option value="watchdog">{tr("agents.role.watchdog")}</option>
              </select>
            </label>
            <div className="dialog-actions">
              <Button type="button" variant="outline" onClick={() => setCreating(false)}>
                {tr("shell.cancel")}
              </Button>
              <Button type="submit" disabled={!!busy}>
                {tr("agents.create")}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{tr("agents.deleteTitle")}</DialogTitle>
            <DialogDescription>
              {tr("agents.deleteBody", { v0: selected?.name ?? "" })}
            </DialogDescription>
          </DialogHeader>
          <div className="dialog-actions">
            <Button type="button" variant="outline" onClick={() => setConfirmDelete(false)}>
              {tr("shell.cancel")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={!!busy || !selected}
              onClick={() => {
                if (!selected) return;
                void run("delete", () => api.deleteAgent(selected.id), (next) => {
                  setConfirmDelete(false);
                  const fallback = next.agents[0];
                  if (fallback) choose(fallback);
                  setNotice(tr("agents.deleted"));
                });
              }}
            >
              {tr("agents.delete")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function workerSlot(catalog: AgentCatalog, agent: AgentRecord): string {
  const slot = Object.entries(catalog.bindings.workers).find(
    ([, binding]) => binding.agentId === agent.id,
  )?.[0];
  return slot ?? (agent.role === "worker" ? agent.id : "");
}

function formatBinding(binding: { agentId: string; version: number } | null): string {
  return binding ? `${binding.agentId}@${binding.version}` : tr("agents.notPinned");
}

function BindingLine({
  label,
  value,
  onClear,
}: {
  label: string;
  value: string;
  onClear?: () => void;
}) {
  return (
    <div className="agent-binding">
      <span>{label}</span>
      <strong>{value}</strong>
      {onClear && (
        <Button type="button" variant="ghost" size="sm" onClick={onClear}>
          {tr("agents.unpin")}
        </Button>
      )}
    </div>
  );
}
