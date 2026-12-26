import { useState } from "react";
import {
  CpuIcon,
  TreeStructureIcon,
  RobotIcon,
  PencilSimpleIcon,
} from "@phosphor-icons/react";
import {
  api,
  type ModelRouting,
  type RuntimeSettings,
  type ProviderConfig,
  type ModelSelection,
} from "../api";
import { t as tr, useLocale } from "../i18n";
import { profileLabel } from "../lib/modelref";
import { EditorDialog } from "./ui/editor-dialog";
import { Select } from "./ui/select";
import { Button } from "./ui/button";

type Props = {
  settings: RuntimeSettings;
  profiles: string[];
  onSaved: (settings: RuntimeSettings) => void;
};
function ModelPicker({
  label,
  value,
  providers,
  onChange,
  optional = false,
  inheritFrom = null,
}: {
  label: string;
  value: ModelSelection | null;
  providers: ProviderConfig[];
  onChange: (v: ModelSelection | null) => void;
  optional?: boolean;
  /** The default this slot falls back to when left unset. */
  inheritFrom?: ModelSelection | null;
}) {
  useLocale();
  const provider = providers.find((p) => p.id === value?.providerId);
  const effective = value ?? inheritFrom;
  const brokenProvider = !!value && !provider;
  const brokenModel =
    !!value &&
    !!provider &&
    value.model !== "" &&
    !provider.models.includes(value.model);
  return (
    <div className="model-picker">
      <div className="model-picker-role">
        <strong>{tr(label)}</strong>
        {effective?.model ? (
          <small className="model-picker-effective">
            {value ? "" : `${tr("model.inheritsAs")} `}
            {effective.providerId}/{effective.model}
          </small>
        ) : (
          <small className="model-picker-effective broken">
            {tr("model.unresolved")}
          </small>
        )}
      </div>
      <label>
        {tr("model.providerField")}
        <Select
          aria-label={`${tr(label)} ${tr("model.providerField")}`}
          value={value?.providerId ?? ""}
          onValueChange={(next) => {
            const p = providers.find((p) => p.id === next);
            if (p?.id !== value?.providerId)
              onChange(
                p ? { providerId: p.id, model: p.models[0] ?? "" } : null,
              );
          }}
          options={[
            {
              value: "",
              label: optional
                ? tr("model.inheritAgent")
                : tr("model.selectProvider"),
            },
            ...providers.map((p) => ({
              value: p.id,
              label: p.name + " (" + p.id + ")",
              disabled: !p.models.length,
            })),
            ...(brokenProvider ? [value!.providerId] : []),
          ]}
        />
      </label>
      <label>
        {tr("model.modelId")}{" "}
        <Select
          aria-label={tr("model.modelOf", { v0: tr(label) })}
          value={effective?.model ?? ""}
          disabled={!value}
          options={
            provider?.models ??
            providers.find((p) => p.id === effective?.providerId)?.models ??
            []
          }
          onValueChange={(model) => value && onChange({ ...value, model })}
          placeholder={tr("ui.choose")}
        />
      </label>
      {(brokenProvider || brokenModel) && (
        <small className="model-picker-warning" role="alert">
          {brokenProvider
            ? tr("model.warnMissingProvider", { v0: value!.providerId })
            : tr("model.warnMissingModel", {
                v0: value!.model,
                v1: value!.providerId,
              })}
        </small>
      )}
    </div>
  );
}
export function RoutingEditor({ settings, profiles, onSaved }: Props) {
  useLocale();

  const [editing, setEditing] = useState(false);
  const [routing, setRouting] = useState<ModelRouting>(settings.routing);
  // Sync from props during render (React-endorsed alternative to effects):
  // a provider save/delete upstream replaces the routing object.
  const [prevRouting, setPrevRouting] = useState(settings.routing);
  if (prevRouting !== settings.routing) {
    setPrevRouting(settings.routing);
    setRouting(settings.routing);
  }
  const [busy, setBusy] = useState(false);

  const [error, setError] = useState("");

  // Saved routing starts read-only: inspect the resolution first.
  const rows: {
    label: string;
    selection: ModelSelection | null;
    inherited: boolean;
  }[] = [
    { label: "Router", selection: settings.routing.router, inherited: false },
    {
      label: tr("model.defaultAgent"),
      selection: settings.routing.agent,
      inherited: false,
    },
    ...profiles.map((profile) => ({
      label: profileLabel(profile),
      selection: settings.routing.profiles[profile] ?? settings.routing.agent,
      inherited: !settings.routing.profiles[profile],
    })),
  ];
  const available = (item: ModelSelection | null) =>
    !!item &&
    settings.providers.some(
      (p) => p.id === item.providerId && p.models.includes(item.model),
    );
  const valid =
    available(routing.router) &&
    available(routing.agent) &&
    Object.values(routing.profiles).every(available);
  function routeRow(row: (typeof rows)[number], index: number) {
    const service = settings.providers.find(
      (p) => p.id === row.selection?.providerId,
    );
    return (
      <div key={index} className="ms-route">
        {index < 2 && (
          <span className="ms-symbol">
            {index === 0 ? (
              <TreeStructureIcon size={18} />
            ) : (
              <RobotIcon size={18} />
            )}
          </span>
        )}
        <div>
          <dt>{row.label}</dt>
          <dd>
            {row.selection ? (
              <>
                <strong>{service?.name ?? row.selection.providerId}</strong>
                <span>/</span>
                <code>{row.selection.model}</code>
                {row.inherited && (
                  <span className="ms-tag">{tr("model.inheritedTag")}</span>
                )}
                {!available(row.selection) && (
                  <span className="ms-error">{tr("model.brokenTag")}</span>
                )}
              </>
            ) : (
              tr("model.unresolved")
            )}
          </dd>
        </div>
      </div>
    );
  }
  return (
    <section className="panel ms-routing">
      <div className="ms-head">
        <h2>{tr("model.routing")}</h2>
        <Button
          variant="outline"
          disabled={!settings.providers.some((p) => p.models.length)}
          onClick={() => {
            setError("");
            setEditing(true);
          }}
        >
          <PencilSimpleIcon />
          {tr("model.editRouting")}
        </Button>
      </div>
      <dl className="ms-defaults">{rows.slice(0, 2).map(routeRow)}</dl>
      {profiles.length > 0 && (
        <details
          className="ms-profiles"
          open={
            rows
              .slice(2)
              .some((r) => !!r.selection && !available(r.selection)) ||
            undefined
          }
        >
          <summary>
            {tr("model.profiles", {
              v0: profiles.length,
              v1: rows.slice(2).filter((r) => !r.inherited).length,
            })}
          </summary>
          <dl>{rows.slice(2).map((row, i) => routeRow(row, i + 2))}</dl>
        </details>
      )}
      {editing && (
        <EditorDialog
          title={tr("model.routing")}
          description={tr("model.routingNote")}
          icon={<CpuIcon size={21} />}
          className="ui-routing"
          close={() => {
            setRouting(settings.routing);
            setError("");
            setEditing(false);
          }}
          busy={busy}
          error={error}
          disabled={!valid}
          saveLabel={tr("model.routingSave")}
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError("");
            try {
              const s = await api.saveRouting(routing);
              onSaved(s);

              setEditing(false);
            } catch (e) {
              setError(e instanceof Error ? e.message : String(e));
            } finally {
              setBusy(false);
            }
          }}
        >
          <ModelPicker
            label="Router"
            providers={settings.providers}
            value={routing.router}
            onChange={(v) => setRouting((r) => ({ ...r, router: v }))}
          />
          <ModelPicker
            label={tr("model.defaultAgent")}
            providers={settings.providers}
            value={routing.agent}
            onChange={(v) => setRouting((r) => ({ ...r, agent: v }))}
          />
          {profiles.map((profile) => (
            <ModelPicker
              key={profile}
              label={profileLabel(profile)}
              optional
              inheritFrom={routing.agent}
              providers={settings.providers}
              value={routing.profiles[profile] ?? null}
              onChange={(v) =>
                setRouting((r) => {
                  const profiles = { ...r.profiles };
                  if (v) profiles[profile] = v;
                  else delete profiles[profile];
                  return { ...r, profiles };
                })
              }
            />
          ))}
        </EditorDialog>
      )}
    </section>
  );
}
