import { useConfirm } from "@/components/ui/form-context";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  KeyIcon,
  PencilSimpleIcon,
  PlusIcon,
  RobotIcon,
  ShieldCheckIcon,
  TrashIcon,
} from "@phosphor-icons/react";
import {
  api,
  type Overview,
  type VaultCredentialInfo,
  type VaultInfo,
} from "../api";
import { t as tr, useLocale } from "../i18n";
import { PageHeading, EmptyState } from "../components/shared";
import { Button } from "../components/ui/button";
import { Select } from "../components/ui/select";
import { Checkbox } from "../components/ui/checkbox";
import { EditorDialog } from "../components/ui/editor-dialog";

export function VaultsPage({
  data,
  notify,
  onChanged,
  onAgent,
}: {
  data: Overview;
  notify: (message: string, error?: boolean) => void;
  onChanged: () => void;
  onAgent: (id: string) => void;
}) {
  useLocale();
  const ask = useConfirm();
  const [vaults, setVaults] = useState<VaultInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<{ vault?: VaultInfo } | null>(null);
  const [busy, setBusy] = useState("");

  const load = useCallback(async () => {
    try {
      const res = await api.vaults();
      setVaults(res.vaults);
    } catch (e) {
      notify(String(e), true);
    } finally {
      setLoading(false);
    }
  }, [notify]);

  useEffect(() => {
    void Promise.resolve().then(load);
  }, [load]);

  async function remove(vault: VaultInfo) {
    if (
      !(await ask({
        message: tr("vaults.deleteConfirm", { v0: vault.name }),
        action: tr("ui.remove"),
        danger: true,
      }))
    )
      return;
    setBusy(vault.id);
    try {
      await api.deleteVault(vault.id);
      notify(tr("vaults.deleted"));
      await load();
      onChanged();
    } catch (e) {
      notify(String(e), true);
    } finally {
      setBusy("");
    }
  }

  return (
    <>
      <PageHeading
        eyebrow="VAULTS & CREDENTIALS"
        title={tr("vaults.title")}
        description={tr("vaults.description")}
        action={
          <span className="heading-actions">
            <span className="subtle-tag">
              <KeyIcon size={15} />
              {vaults.length} {tr("vaults.count")}
            </span>
            <Button disabled={!!busy} onClick={() => setEditing({})}>
              <PlusIcon />
              {tr("vaults.add")}
            </Button>
          </span>
        }
      />

      <section className="panel">
        <div className="skills-list">
          {loading ? (
            <EmptyState title={tr("shell.loading")} />
          ) : vaults.length === 0 ? (
            <EmptyState title={tr("vaults.empty")}>
              {tr("vaults.emptyHint")}
            </EmptyState>
          ) : (
            vaults.map((vault) => {
              const agents = data.definitions.filter((d) =>
                d.vaultIds?.includes(vault.id),
              );
              return (
                <div key={vault.id}>
                  <div className="skill-row app-row">
                    <button
                      type="button"
                      className="skill-main"
                      onClick={() => setEditing({ vault })}
                    >
                      <span className="object-icon teal">
                        <KeyIcon size={24} />
                      </span>
                      <span>
                        <strong>{vault.name}</strong>
                        <small className="app-state connected">
                          {vault.scope} · {vault.credentials.length} {tr("vaults.credCount")}
                        </small>
                        <p>{vault.description || vault.id}</p>
                      </span>
                    </button>
                    <div className="skill-references">
                      <small>
                        {agents.length
                          ? tr("extensions.boundAgents")
                          : tr("apps.unassigned")}
                      </small>
                      <div>
                        {agents.map((a) => (
                          <button key={a.id} onClick={() => onAgent(a.id)}>
                            <RobotIcon />
                            {a.id}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="app-actions">
                      <Button
                        size="icon"
                        variant="ghost"
                        disabled={!!busy}
                        aria-label={tr("extensions.edit") + " " + vault.name}
                        onClick={() => setEditing({ vault })}
                      >
                        <PencilSimpleIcon />
                      </Button>
                      <Button
                        size="icon"
                        variant="ghost"
                        disabled={!!busy}
                        aria-label={tr("skills.delete") + " " + vault.name}
                        onClick={() => void remove(vault)}
                      >
                        <TrashIcon />
                      </Button>
                    </div>
                  </div>
                  {vault.credentials.length > 0 && (
                    <div className="app-details">
                      <code>
                        {vault.credentials
                          .map((c) =>
                            c.kind === "secret_file"
                              ? `/run/secrets/${c.fileName} (${c.configured ? "set" : "empty"})`
                              : `${c.envVar} [${c.kind}${c.configured ? "" : " · empty"}] (${c.allowDomains.join(",") || "any"})`,
                          )
                          .join(" · ")}
                      </code>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </section>

      <div className="architecture-note">
        <ShieldCheckIcon size={22} />
        <div>
          <h3>{tr("vaults.securityTitle")}</h3>
          <p>{tr("vaults.securityBody")}</p>
        </div>
      </div>

      {editing && (
        <VaultEditor
          vault={editing.vault}
          definitions={data.definitions}
          onClose={() => setEditing(null)}
          onSaved={async () => {
            setEditing(null);
            notify(tr("vaults.saved"));
            await load();
            onChanged();
          }}
        />
      )}
    </>
  );
}

type EditableCred = VaultCredentialInfo & {
  _key: string;
  allowDomainsText: string;
};

let credKeySeq = 1;

function VaultEditor({
  vault,
  definitions,
  onClose,
  onSaved,
}: {
  vault?: VaultInfo;
  definitions: Overview["definitions"];
  onClose: () => void;
  onSaved: () => void;
}) {
  useLocale();
  const [id, setId] = useState(vault?.id ?? "");
  const [name, setName] = useState(vault?.name ?? "");
  const [description, setDescription] = useState(vault?.description ?? "");
  const [scope, setScope] = useState<VaultInfo["scope"]>(vault?.scope ?? "project");
  const [creds, setCreds] = useState<EditableCred[]>(() =>
    vault?.credentials.map((c) => ({
      ...c,
      value: "",
      _key: `k_${credKeySeq++}`,
      allowDomainsText: c.allowDomains.join(", "),
    })) ?? [],
  );
  const [agentIds, setAgentIds] = useState<string[]>(() =>
    vault
      ? definitions.filter((d) => d.vaultIds?.includes(vault.id)).map((d) => d.id)
      : [],
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [dirty, setDirty] = useState(false);

  function addCred() {
    const existingIds = new Set(creds.map((c) => c.id));
    let n = creds.length + 1;
    while (existingIds.has(`cred_${n}`)) n += 1;
    setDirty(true);
    setCreds([
      ...creds,
      {
        _key: `k_${credKeySeq++}`,
        id: `cred_${n}`,
        name: "GitHub Token",
        kind: "env_proxy",
        envVar: "GITHUB_TOKEN",
        allowDomains: ["api.github.com", "github.com"],
        allowDomainsText: "api.github.com, github.com",
        value: "",
      },
    ]);
  }

  function updateCred(index: number, patch: Partial<EditableCred>) {
    setDirty(true);
    setCreds(creds.map((c, i) => (i === index ? { ...c, ...patch } : c)));
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!/^[a-zA-Z0-9_-]{1,60}$/.test(id.trim())) {
      setError(tr("runtime.invalidId"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api.saveVault(id.trim(), {
        name: name.trim() || id.trim(),
        description: description.trim(),
        scope,
        credentials: creds.map((c) => ({
          id: c.id.trim(),
          name: c.name.trim() || c.id.trim(),
          kind: c.kind,
          envVar: c.kind === "secret_file" ? undefined : c.envVar?.trim(),
          fileName: c.kind === "secret_file" ? c.fileName?.trim() : undefined,
          allowDomains: c.allowDomainsText
            .split(/[,\n]/)
            .map((d) => d.trim())
            .filter(Boolean),
          headerName: c.headerName?.trim() || undefined,
          value: c.value ?? "",
        })),
        agentIds,
      });
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <EditorDialog
      className="agent-editor"
      open
      dirty={dirty}
      close={onClose}
      title={vault ? `${tr("vaults.edit")} · ${vault.id}` : tr("vaults.add")}
      description={tr("vaults.editorDesc")}
      icon={<KeyIcon size={21} />}
      busy={busy}
      error={error}
      saveLabel={tr("vaults.saveVault")}
      onSubmit={save}
    >
      <div className="form-columns">
        <label>
          ID
          <input
            required
            disabled={!!vault}
            value={id}
            onChange={(e) => { setDirty(true); setId(e.target.value); }}
            placeholder="project-alpha"
          />
        </label>
        <label>
          {tr("runtime.fieldName")}
          <input
            required
            value={name}
            onChange={(e) => { setDirty(true); setName(e.target.value); }}
            placeholder="Project Alpha Credentials"
          />
        </label>
        <label>
          {tr("vaults.scope")}
          <Select
            value={scope}
            onValueChange={(v) => { setDirty(true); setScope(v as VaultInfo["scope"]); }}
            options={[
              { value: "project", label: "project" },
              { value: "global", label: "global" },
              { value: "agent", label: "agent" },
              { value: "channel", label: "channel" },
            ]}
          />
        </label>
      </div>
      <label>
        {tr("agents.field.description")}
        <input
          value={description}
          onChange={(e) => { setDirty(true); setDescription(e.target.value); }}
        />
      </label>

      <div className="vault-creds-section">
        <div className="vault-creds-head">
          <strong>
            {tr("vaults.credentials")} · {creds.length}
          </strong>
          <Button type="button" variant="outline" size="sm" onClick={addCred}>
            <PlusIcon />
            {tr("vaults.addCred")}
          </Button>
        </div>
        {creds.map((cred, idx) => (
          <div className="vault-cred-card" key={cred._key}>
            <div className="form-columns">
              <label>
                ID
                <input
                  required
                  value={cred.id}
                  onChange={(e) => updateCred(idx, { id: e.target.value })}
                />
              </label>
              <label>
                {tr("vaults.credMode")}
                <Select
                  value={cred.kind}
                  onValueChange={(v) =>
                    updateCred(idx, { kind: v as VaultCredentialInfo["kind"] })
                  }
                  options={[
                    { value: "env_proxy", label: tr("vaults.modeProxy") },
                    { value: "env_direct", label: tr("vaults.modeDirect") },
                    { value: "secret_file", label: tr("vaults.modeFile") },
                  ]}
                />
              </label>
            </div>
            <div className="form-columns">
              {cred.kind === "secret_file" ? (
                <label>
                  /run/secrets/…
                  <input
                    required
                    value={cred.fileName ?? ""}
                    onChange={(e) => updateCred(idx, { fileName: e.target.value })}
                    placeholder="kubeconfig"
                  />
                </label>
              ) : (
                <label>
                  ENV VAR
                  <input
                    required
                    value={cred.envVar ?? ""}
                    onChange={(e) => updateCred(idx, { envVar: e.target.value })}
                    placeholder="GITHUB_TOKEN"
                  />
                </label>
              )}
              <label>
                {tr("vaults.secretValue")}
                <input
                  type="password"
                  required={!cred.configured}
                  value={cred.value ?? ""}
                  onChange={(e) => updateCred(idx, { value: e.target.value })}
                  placeholder={cred.configured ? tr("vaults.keepExisting") : "ghp_..."}
                />
              </label>
            </div>
            <div className="vault-cred-foot">
              {cred.kind === "env_proxy" ? (
                <label style={{ flex: 1 }}>
                  {tr("runtime.allowDomains")}
                  <input
                    required
                    value={cred.allowDomainsText}
                    onChange={(e) =>
                      updateCred(idx, { allowDomainsText: e.target.value })
                    }
                    placeholder="api.github.com, github.com"
                  />
                </label>
              ) : (
                <span />
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={tr("ui.remove")}
                onClick={() => { setDirty(true); setCreds(creds.filter((_, i) => i !== idx)); }}
              >
                <TrashIcon /> {tr("ui.remove")}
              </Button>
            </div>
          </div>
        ))}
      </div>

      <fieldset className="agent-checks">
        <legend>{tr("extensions.boundAgents")}</legend>
        <div className="check-list">
          {definitions.map((d) => (
            <label className="check-row" key={d.id}>
              <Checkbox
                checked={agentIds.includes(d.id)}
                onChange={(e) =>
                  setAgentIds(
                    e.target.checked
                      ? [...agentIds, d.id]
                      : agentIds.filter((v) => v !== d.id),
                  )
                }
              />
              <span className="check-name">{d.id}</span>
              <small>{tr(d.description)}</small>
            </label>
          ))}
        </div>
      </fieldset>
    </EditorDialog>
  );
}
