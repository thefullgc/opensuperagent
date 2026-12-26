import { useState } from "react";
import {
  PlusIcon,
  CpuIcon,
  ArrowRightIcon,
  CloudIcon,
  DesktopTowerIcon,
  KeyIcon,
  PencilSimpleIcon,
  TrashIcon,
  LightningIcon,
  CheckCircleIcon,
  CircleNotchIcon,
  MagnifyingGlassIcon,
  PlugsConnectedIcon,
} from "@phosphor-icons/react";
import {
  api,
  type RuntimeSettings,
  type ProviderConfig,
  type Overview,
  type ModelSelection,
} from "../api";
import { t as tr, useLocale } from "../i18n";
import { invalidateSettings, profileLabel } from "../lib/modelref";
import { PROVIDER_PRESETS } from "../lib/presets";
import { PageHeading } from "./shared";
import { useConfirm } from "./ui/form-context";
import { Button } from "./ui/button";
import { Select } from "./ui/select";
import { ProviderEditor } from "./ProviderEditor";
import { RoutingEditor } from "./RoutingEditor";
import { probeError, type ModelUse } from "../lib/providers";
import "./ModelSettings.css";

function references(settings: RuntimeSettings, data: Overview) {
  const refs: ModelUse[] = [];
  function add(selection: ModelSelection | null | undefined, label: string) {
    if (selection) refs.push({ ...selection, label });
  }
  add(settings.routing.router, "Router");
  add(settings.routing.agent, tr("model.defaultAgent"));
  for (const [profile, selection] of Object.entries(settings.routing.profiles))
    add(selection, profileLabel(profile));
  for (const d of data.definitions)
    add(d.modelSelection, tr("model.pin", { v0: d.id }));
  for (const t of data.tasks)
    if (["pending", "active", "waiting"].includes(t.status))
      add(
        t.definition.modelSelection,
        tr("model.taskPin", { v0: t.definition.id }),
      );
  return refs;
}
type Props = {
  settings: RuntimeSettings;
  data: Overview;
  onSaved: (settings: RuntimeSettings) => void;
};
export function ModelSettings({ settings, data, onSaved }: Props) {
  useLocale();
  const [selected, setSelected] = useState("");
  const [dialog, setDialog] = useState<{
    provider?: ProviderConfig;
    preset?: string;
  } | null>(null);
  const [notice, setNotice] = useState("");
  const current =
    settings.providers.find((p) => p.id === selected) ?? settings.providers[0];
  function choose(id: string) {
    setSelected(id);
    setNotice("");
  }
  const refs = references(settings, data);
  const profiles = [
    ...new Set([
      ...data.definitions.filter((d) => !d.modelSelection).map((d) => d.model),
      ...Object.keys(settings.routing.profiles),
    ]),
  ];
  const save = (next: RuntimeSettings, message: string, id?: string) => {
    invalidateSettings();
    onSaved(next);
    setNotice(message);
    setDialog(null);
    if (id) setSelected(id);
  };
  return (
    <>
      <PageHeading
        eyebrow="MODEL PROVIDERS"
        title={tr("providers.title")}
        description={tr("providers.description")}
        action={
          <Button onClick={() => setDialog({})}>
            <PlusIcon />
            {tr("model.addProvider")}
          </Button>
        }
      />
      <div className="ms-workspace">
        {notice && (
          <div className="save-notice" role="status">
            <CheckCircleIcon size={16} />
            {notice}
          </div>
        )}
        {!current ? (
          <section className="panel ms-start">
            <div className="ms-start-intro">
              <span className="ms-symbol">
                <PlugsConnectedIcon size={24} />
              </span>
              <h2>{tr("model.start")}</h2>
              <p>{tr("model.startHint")}</p>
              <Button variant="outline" onClick={() => setDialog({})}>
                {tr("model.custom")}
                <ArrowRightIcon />
              </Button>
            </div>
            <div className="ms-presets">
              <h3>{tr("model.quickSetup")}</h3>
              {PROVIDER_PRESETS.filter((p) =>
                ["deepseek", "openai", "anthropic", "ollama"].includes(p.key),
              ).map((p) => (
                <button
                  key={p.key}
                  onClick={() => setDialog({ preset: p.key })}
                >
                  <span className="ms-symbol">
                    {p.key === "ollama" ? (
                      <DesktopTowerIcon size={20} />
                    ) : (
                      <CloudIcon size={20} />
                    )}
                  </span>
                  <span>
                    <strong>{tr(p.name)}</strong>
                    <small>{p.baseUrl}</small>
                  </span>
                  <ArrowRightIcon size={16} />
                </button>
              ))}
            </div>
          </section>
        ) : (
          <>
            <RoutingEditor
              settings={settings}
              profiles={profiles}
              onSaved={(s) => save(s, tr("model.routingSaved"))}
            />
            <section className="panel ms-services">
              <div className="ms-nav">
                <h2>
                  {tr("model.services")}{" "}
                  <span>{settings.providers.length}</span>
                </h2>
                <div className="ms-compact-choice">
                  <Select
                    aria-label={tr("model.providerField")}
                    value={current.id}
                    onValueChange={choose}
                    options={settings.providers.map((p) => ({
                      value: p.id,
                      label:
                        p.name +
                        " · " +
                        tr("model.countModels", { v0: p.models.length }),
                    }))}
                  />
                </div>
                <div className="ms-list">
                  {settings.providers.map((p) => (
                    <button
                      key={p.id}
                      aria-pressed={current.id === p.id}
                      onClick={() => choose(p.id)}
                    >
                      <CpuIcon size={19} />
                      <span>
                        <strong title={p.name}>{p.name}</strong>
                        <small>
                          {p.models.length
                            ? tr("model.countModels", { v0: p.models.length })
                            : tr("model.noModels")}
                        </small>
                      </span>
                      {p.apiKeyConfigured && (
                        <KeyIcon
                          size={15}
                          aria-label={tr("model.keyConfigured")}
                        />
                      )}
                    </button>
                  ))}
                </div>
              </div>
              <ProviderDetails
                provider={current}
                key={current.id + "-" + settings.revision}
                uses={refs.filter((r) => r.providerId === current.id)}
                edit={() => {
                  setNotice("");
                  setDialog({ provider: current });
                }}
                onDelete={(s) => save(s, tr("model.deleted"))}
              />
            </section>
          </>
        )}
      </div>
      {dialog && (
        <ProviderEditor
          {...dialog}
          settings={settings}
          uses={refs.filter((r) => r.providerId === dialog.provider?.id)}
          close={() => setDialog(null)}
          onSaved={save}
        />
      )}
    </>
  );
}

function ProviderDetails({
  provider: p,
  uses,
  edit,
  onDelete,
}: {
  provider: ProviderConfig;
  uses: ModelUse[];
  edit: () => void;
  onDelete: (s: RuntimeSettings) => void;
}) {
  const ask = useConfirm();
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState("");
  const [results, setResults] = useState<
    Record<string, { error?: string; ms?: number }>
  >({});
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const filtered = p.models.filter((m) =>
    m.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const blocking = tr("model.blocked", {
    v0: [...new Set(uses.map((u) => u.label))].join(", "),
  });
  async function remove() {
    if (
      !(await ask({
        title: tr("model.deleteTitle"),
        action: tr("model.delete"),
        message: tr("model.deleteBody", { v0: p.name }),
        danger: true,
      }))
    )
      return;
    setBusy(true);
    try {
      onDelete(await api.deleteProvider(p.id));
    } catch (e) {
      setError(probeError(e));
      setBusy(false);
    }
  }
  async function test(model: string) {
    setTesting(model);
    setError("");
    try {
      const r = await api.testProvider(p.id, model);
      setResults((old) => ({ ...old, [model]: { ms: r.latencyMs } }));
    } catch (e) {
      setResults((old) => ({ ...old, [model]: { error: probeError(e) } }));
    } finally {
      setTesting("");
    }
  }
  return (
    <div className="ms-detail">
      <div className="ms-head">
        <div>
          <h2>{p.name}</h2>
          <code>{p.baseUrl}</code>
        </div>
        <div className="ms-actions">
          <Button variant="outline" onClick={edit} disabled={busy || !!testing}>
            <PencilSimpleIcon />
            {tr("model.editProvider")}
          </Button>
          <span title={uses.length ? blocking : tr("model.delete")}>
            <Button
              variant="ghost"
              size="icon"
              className="danger-button"
              aria-label={tr("model.delete")}
              disabled={busy || !!testing || !!uses.length}
              onClick={() => void remove()}
            >
              <TrashIcon />
            </Button>
          </span>
        </div>
      </div>
      {error && (
        <div role="alert" className="error-banner">
          {error}
        </div>
      )}
      <dl className="ms-facts">
        <div>
          <dt>{tr("ui.providerId")}</dt>
          <dd>{p.id}</dd>
        </div>
        <div>
          <dt>{tr("model.protocol")}</dt>
          <dd>
            {p.protocol === "anthropic"
              ? "Anthropic Messages"
              : "OpenAI Compatible"}
          </dd>
        </div>
        <div>
          <dt>{tr("model.maxTokens")}</dt>
          <dd>{p.maxTokens.toLocaleString()}</dd>
        </div>
        <div>
          <dt>API Key</dt>
          <dd>
            {p.apiKeyConfigured ? (
              <span className="ms-ok">
                <KeyIcon />
                {tr("model.keyConfigured")}
              </span>
            ) : (
              tr("model.noKey")
            )}
          </dd>
        </div>
      </dl>
      <div className="ms-head ms-model-title">
        <h3>
          {tr("model.modelList")} <span>{p.models.length}</span>
        </h3>
        {p.models.length > 6 && (
          <label className="ms-search">
            <MagnifyingGlassIcon />
            <input
              type="search"
              placeholder={tr("model.search")}
              aria-label={tr("model.search")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
        )}
      </div>
      {!p.models.length ? (
        <div className="ms-zero">
          <p>{tr("model.emptyAttached")}</p>
          <Button variant="outline" onClick={edit}>
            <PlusIcon />
            {tr("model.attach")}
          </Button>
        </div>
      ) : (
        <>
          <ul className="ms-models">
            {filtered.map((m) => {
              const labels = [
                ...new Set(
                  uses.filter((u) => u.model === m).map((u) => u.label),
                ),
              ];
              const result = results[m];
              return (
                <li key={m}>
                  <div className="ms-model-name">
                    <code>{m}</code>
                    {labels.map((label) => (
                      <span className="ms-tag" key={label}>
                        {label}
                      </span>
                    ))}
                  </div>
                  <div className="ms-actions">
                    {testing !== m && result?.ms !== undefined && (
                      <span role="status" className="ms-ok">
                        <CheckCircleIcon />
                        {result.ms} ms
                      </span>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      title={tr("model.testNote")}
                      aria-label={tr("model.try", { v0: m })}
                      disabled={!!testing || busy}
                      onClick={() => void test(m)}
                    >
                      {testing === m ? (
                        <CircleNotchIcon className="spin" />
                      ) : (
                        <LightningIcon />
                      )}
                      {testing === m ? tr("model.testing") : tr("model.check")}
                    </Button>
                  </div>
                  {testing !== m && result?.error && (
                    <small role="alert" className="ms-error">
                      {result.error}
                    </small>
                  )}
                </li>
              );
            })}
            {!filtered.length && <li>{tr("ui.noMatch")}</li>}
          </ul>
          <p className="ms-note">{tr("model.testNote")}</p>
        </>
      )}
    </div>
  );
}
