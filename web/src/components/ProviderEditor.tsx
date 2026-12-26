import { useState, type FormEvent } from "react";
import {
  PlusIcon,
  CpuIcon,
  XIcon,
  LightningIcon,
  ArrowClockwiseIcon,
  LockSimpleIcon,
} from "@phosphor-icons/react";
import { api, type ProviderConfig, type RuntimeSettings } from "../api";
import { t as tr } from "../i18n";
import { PROVIDER_PRESETS } from "../lib/presets";
import { probeError, type ModelUse } from "../lib/providers";
import { Button } from "./ui/button";
import { useConfirm } from "./ui/form-context";
import { Checkbox } from "./ui/checkbox";
import { EditorDialog } from "./ui/editor-dialog";
import { Select } from "./ui/select";
import { SecretInput } from "./ui/secret-input";

function endpoint(url: string) {
  try {
    const u = new URL(url);
    if (
      !["http:", "https:"].includes(u.protocol) ||
      u.search ||
      u.hash ||
      u.username ||
      u.password ||
      /\/(chat\/completions|messages|models)\/*$/i.test(u.pathname)
    )
      return null;
    return u;
  } catch {
    return null;
  }
}
function split(value: string) {
  return [
    ...new Set(
      value
        .split(/[,，\r\n]+/)
        .map((m) => m.trim())
        .filter(Boolean),
    ),
  ];
}

type Props = {
  settings: RuntimeSettings;
  provider?: ProviderConfig;
  preset?: string;
  uses: ModelUse[];
  close: () => void;
  onSaved: (next: RuntimeSettings, message: string, id: string) => void;
};
export function ProviderEditor({
  settings,
  provider,
  preset,
  uses,
  close,
  onSaved,
}: Props) {
  const ask = useConfirm();
  const initial =
    PROVIDER_PRESETS.find((p) => p.key === preset) ?? PROVIDER_PRESETS[0];
  const [template, setTemplate] = useState(initial.key);
  const [draft, setDraft] = useState(() => ({
    id: provider?.id ?? "provider-" + Date.now().toString(36),
    maxTokens: String(provider?.maxTokens ?? 8192),
    name: provider?.name ?? (initial.baseUrl ? tr(initial.name) : ""),
    protocol: provider?.protocol ?? initial.protocol,
    baseUrl: provider?.baseUrl ?? initial.baseUrl,
    apiKey: "",
    models: provider?.models ?? [],
    clearApiKey: false,
  }));
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState("");
  const [discovered, setDiscovered] = useState<string[] | null>(null);
  const [filter, setFilter] = useState("");
  const [testId, setTestId] = useState<string | null>(null);
  const [defaultId, setDefaultId] = useState<string | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const canInitialize = !settings.routing.router && !settings.routing.agent;
  const models = [...new Set([...draft.models, ...split(pending)])];

  const defaultModel =
    defaultId !== null && (!defaultId || models.includes(defaultId))
      ? defaultId
      : (models[0] ?? "");
  const testModel =
    testId ??
    (canInitialize && defaultModel ? defaultModel : (models[0] ?? ""));
  const url = endpoint(draft.baseUrl);
  const changedOrigin =
    !!provider?.apiKeyConfigured &&
    !!url &&
    url.origin !== endpoint(provider.baseUrl)?.origin;
  const needsKey = changedOrigin && !draft.apiKey.trim() && !draft.clearApiKey;
  const candidates =
    discovered?.filter((m) =>
      m.toLowerCase().includes(filter.trim().toLowerCase()),
    ) ?? [];
  const blocked = uses.filter((u) => !models.includes(u.model));
  function resetNotice() {
    setNotice("");
    setError("");
  }
  function update(patch: Partial<typeof draft>) {
    resetNotice();
    if (
      "baseUrl" in patch ||
      "apiKey" in patch ||
      "protocol" in patch ||
      "clearApiKey" in patch
    ) {
      setDiscovered(null);
      setFilter("");
    }
    setDraft((old) => ({ ...old, ...patch }));
  }
  function attach() {
    if (!pending.trim()) return;
    if (models.length === draft.models.length) {
      setError(tr("model.alreadyAttached"));
      return;
    }
    if (!validateList(models)) return;
    update({ models });
    setPending("");
    setTestId(null);
  }
  function validateList(list: string[]) {
    if (list.length > 200 || list.some((m) => m.length > 200)) {
      setError(tr("model.limit"));
      return false;
    }
    return true;
  }
  function toggleModel(name: string) {
    const next = draft.models.includes(name)
      ? draft.models.filter((m) => m !== name)
      : [...draft.models, name];
    if (!validateList(next)) return;
    update({ models: next });
    if (name === testId) setTestId(null);
  }
  function validConnection() {
    if (!url) {
      setError(tr("model.invalidUrl"));
      return false;
    }
    if (needsKey) {
      setError(tr("model.addressChanged"));
      return false;
    }
    return true;
  }
  async function probe(action: "test" | "models") {
    resetNotice();
    if (!validConnection()) return;
    setBusy(action);
    try {
      const r = await api.probeProvider({
        protocol: draft.protocol,
        baseUrl: draft.baseUrl.trim(),
        apiKey: draft.apiKey.trim(),
        providerId: draft.clearApiKey ? "" : provider?.id,
        model: action === "test" ? testModel.trim() : undefined,
        action,
      });
      if (action === "models") {
        setDiscovered(r.models);
        setFilter("");
        if (!r.models.length) setError(tr("model.notFound"));
      } else setNotice(tr("model.testOk", { v0: r.model, v1: r.latencyMs }));
    } catch (e) {
      setError(probeError(e));
    } finally {
      setBusy("");
    }
  }
  async function save(e: FormEvent) {
    e.preventDefault();
    resetNotice();
    if (!validConnection() || !validateList(models)) return;
    const id = draft.id.trim();
    if (
      !/^[A-Za-z0-9_-]{1,60}$/.test(id) ||
      (!provider && settings.providers.some((p) => p.id === id))
    ) {
      setAdvanced(true);
      setError(
        tr(
          /^[A-Za-z0-9_-]{1,60}$/.test(id)
            ? "ui.duplicateProvider"
            : "model.idInvalid",
        ),
      );
      return;
    }
    if (!draft.name.trim()) {
      setError(tr("model.needName"));
      return;
    }
    setBusy("save");
    try {
      const next = await api.saveProvider({
        ...draft,
        id,
        models,
        name: draft.name.trim(),
        apiKey: draft.apiKey.trim(),
        maxTokens: Number(draft.maxTokens),
        createOnly: !provider,
        initialModels:
          canInitialize && defaultModel
            ? { router: defaultModel, agent: defaultModel }
            : undefined,
      });
      const routed =
        canInitialize &&
        next.routing.router?.providerId === id &&
        next.routing.agent?.providerId === id;
      onSaved(
        next,
        tr("model.saved") + (routed ? " " + tr("model.routingAutoFilled") : ""),
        id,
      );
    } catch (e) {
      setError(probeError(e));
    } finally {
      setBusy("");
    }
  }
  return (
    <EditorDialog
      className="ms-editor"
      title={tr(provider ? "model.editProvider" : "model.newProvider")}
      description={tr("ui.modelHint")}
      icon={<CpuIcon size={21} />}
      close={close}
      onSubmit={save}
      saveLabel={tr("model.save")}
      busy={busy === "save"}
      disabled={!!busy || !!blocked.length || needsKey}
      error={error}
      notice={notice}
    >
      <fieldset className="ms-fields" disabled={!!busy}>
        <div className="form-columns">
          {!provider && (
            <label>
              {tr("model.quickSetup")}
              <Select
                aria-label={tr("model.preset")}
                value={template}
                options={PROVIDER_PRESETS.map((p) => ({
                  value: p.key,
                  label: tr(p.name),
                }))}
                onValueChange={async (key) => {
                  if (key === template) return;
                  if (
                    (draft.apiKey || draft.models.length || pending) &&
                    !(await ask({
                      title: tr("model.switchPreset"),
                      message: tr("model.switchHint"),
                      action: tr("model.switch"),
                      danger: true,
                    }))
                  )
                    return;
                  const p = PROVIDER_PRESETS.find((p) => p.key === key)!;
                  setTemplate(key);
                  setPending("");
                  setTestId(null);
                  setDefaultId(null);
                  update({
                    name: p.baseUrl ? tr(p.name) : "",
                    baseUrl: p.baseUrl,
                    protocol: p.protocol,
                    apiKey: "",
                    models: [],
                  });
                }}
              />
            </label>
          )}
          <label>
            {tr("model.name")}
            <input
              aria-label={tr("model.providerName")}
              value={draft.name}
              maxLength={100}
              required
              onChange={(e) => update({ name: e.target.value })}
              placeholder={tr("model.namePlaceholder")}
            />
          </label>
          {provider && (
            <label>
              {tr("ui.providerId")}
              <input value={draft.id} readOnly />
            </label>
          )}
        </div>
        <div className="form-columns ms-address">
          <label>
            {tr("model.protocol")}
            <Select
              aria-label={tr("model.protocolAria")}
              value={draft.protocol}
              options={[
                { value: "openai-compatible", label: "OpenAI Compatible" },
                { value: "anthropic", label: "Anthropic Messages" },
              ]}
              onValueChange={(v) =>
                update({ protocol: v as ProviderConfig["protocol"] })
              }
            />
          </label>
          <label>
            Base URL
            <input
              aria-label="Provider Base URL"
              required
              type="url"
              maxLength={2000}
              value={draft.baseUrl}
              onChange={(e) => update({ baseUrl: e.target.value })}
              placeholder="https://api.example.com/v1"
            />
          </label>
        </div>
        <small className="ms-hint">
          {tr(
            draft.protocol === "anthropic"
              ? "model.anthropicHelp"
              : "model.baseUrlHelp",
          )}
        </small>
        <label>
          API Key
          <SecretInput
            aria-label="Provider API Key"
            autoComplete="new-password"
            maxLength={4096}
            disabled={draft.clearApiKey}
            value={draft.apiKey}
            onChange={(e) => update({ apiKey: e.target.value })}
            placeholder={tr(
              draft.clearApiKey
                ? "ui.noAuth"
                : provider?.apiKeyConfigured && !changedOrigin
                  ? "model.apiKeyKeep"
                  : "model.apiKeyPlaceholder",
            )}
          />
        </label>
        {provider?.apiKeyConfigured && (
          <label className="ms-check">
            <Checkbox
              checked={draft.clearApiKey}
              onChange={(e) =>
                update({ clearApiKey: e.target.checked, apiKey: "" })
              }
            />
            {tr("model.clear")}
          </label>
        )}
        {needsKey && (
          <small role="alert" className="ms-error">
            {tr("model.addressChanged")}
          </small>
        )}
        <details
          className="ms-advanced"
          open={advanced}
          onToggle={(e) => setAdvanced(e.currentTarget.open)}
        >
          <summary>{tr("model.advanced")}</summary>
          <div className="form-columns">
            {!provider && (
              <label>
                {tr("ui.providerId")}
                <input
                  aria-label={tr("ui.providerId")}
                  value={draft.id}
                  maxLength={60}
                  required
                  onChange={(e) => update({ id: e.target.value })}
                />
              </label>
            )}
            <label>
              {tr("model.maxTokens")}
              <input
                aria-label={tr("model.maxTokens")}
                type="number"
                min="64"
                max="262144"
                required
                value={draft.maxTokens}
                onChange={(e) => update({ maxTokens: e.target.value })}
              />
            </label>
          </div>
        </details>
      </fieldset>
      <section className="ms-manage">
        <div className="ms-head">
          <h3>
            {tr("model.modelList")} <span>{draft.models.length}</span>
          </h3>
          <Button
            variant="outline"
            type="button"
            disabled={!!busy || !draft.baseUrl.trim() || needsKey}
            onClick={() => void probe("models")}
          >
            <ArrowClockwiseIcon className={busy === "models" ? "spin" : ""} />
            {tr(busy === "models" ? "model.loading" : "model.loadModels")}
          </Button>
        </div>
        {!!discovered?.length && (
          <div className="ms-discovery">
            <div className="ms-head">
              <strong>
                {tr("model.chooseRemote", { v0: discovered.length })}
              </strong>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={tr("common.close")}
                onClick={() => setDiscovered(null)}
              >
                <XIcon />
              </Button>
            </div>
            <input
              type="search"
              aria-label={tr("model.search")}
              placeholder={tr("model.search")}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            <div className="ms-options">
              {candidates.map((m) => (
                <label className="ms-check" key={m}>
                  <Checkbox
                    checked={draft.models.includes(m)}
                    disabled={!!busy || uses.some((u) => u.model === m)}
                    onChange={() => toggleModel(m)}
                  />
                  <code>{m}</code>
                </label>
              ))}
              {!candidates.length && <p>{tr("ui.noMatch")}</p>}
            </div>
          </div>
        )}
        <div className="ms-line">
          <input
            placeholder={tr("model.manual")}
            value={pending}
            aria-label={tr("model.attachPlaceholder")}
            disabled={!!busy}
            onChange={(e) => {
              setPending(e.target.value);
              resetNotice();
            }}
            onPaste={(e) => {
              const text = e.clipboardData.getData("text");
              if (/[\r\n]/.test(text)) {
                e.preventDefault();
                setPending(
                  [pending, ...split(text)].filter(Boolean).join(", "),
                );
                resetNotice();
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                attach();
              }
            }}
          />
          <Button
            type="button"
            variant="outline"
            disabled={!pending.trim() || !!busy}
            onClick={attach}
          >
            <PlusIcon />
            {tr("model.attach")}
          </Button>
        </div>
        {!!draft.models.length && (
          <ul className="ms-chips">
            {draft.models.map((m) => {
              const used = uses
                .filter((u) => u.model === m)
                .map((u) => u.label);
              return (
                <li key={m}>
                  <code>{m}</code>
                  {used.length ? (
                    <span title={used.join(", ")}>
                      <LockSimpleIcon size={13} />
                      {[...new Set(used)].join(", ")}
                    </span>
                  ) : (
                    <button
                      type="button"
                      disabled={!!busy}
                      aria-label={tr("model.removeModel", { v0: m })}
                      data-edits-form
                      onClick={() => toggleModel(m)}
                    >
                      <XIcon />
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {!!blocked.length && (
          <small className="ms-error">
            {tr("model.stillRouted", {
              v0: blocked.map((b) => b.model).join(", "),
            })}
          </small>
        )}
        {canInitialize && !!models.length && (
          <label>
            {tr("model.initialize")}
            <Select
              value={defaultModel}
              onValueChange={(id) => {
                setDefaultId(id);
                resetNotice();
              }}
              aria-label={tr("model.initialize")}
              options={[{ value: "", label: tr("model.later") }, ...models]}
            />
          </label>
        )}
      </section>
      <div className="ms-check-model">
        <h3>{tr("model.testSection")}</h3>
        <div className="ms-line">
          <Select
            editable
            aria-label={tr("model.testModelId")}
            placeholder={tr("model.testPlaceholder")}
            value={testModel}
            options={models}
            disabled={!!busy}
            onValueChange={(v) => {
              setTestId(v);
              resetNotice();
            }}
          />
          <Button
            type="button"
            variant="outline"
            disabled={
              !!busy || !draft.baseUrl.trim() || !testModel.trim() || needsKey
            }
            onClick={() => void probe("test")}
          >
            <LightningIcon />
            {tr(busy === "test" ? "model.testing" : "model.test")}
          </Button>
        </div>
        <small className="ms-note">{tr("model.testNote")}</small>
      </div>
    </EditorDialog>
  );
}
