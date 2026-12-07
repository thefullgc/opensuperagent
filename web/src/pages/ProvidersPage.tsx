import { t as tr, useLocale } from "../i18n";
import { useEffect, useState } from "react";
import { api, type Overview, type RuntimeSettings } from "../api";
import { ModelSettings } from "../components/ModelSettings";
import { PageHeading } from "../components/shared";

export function ProvidersPage({ data }: { data: Overview }) {
  useLocale();
  const [settings, setSettings] = useState<RuntimeSettings | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    api
      .settings()
      .then((next) => {
        if (!cancelled) setSettings(next);
      })
      .catch((e) => {
        if (!cancelled) setError(String(e));
      });
    return () => {
      cancelled = true;
    };
  }, []);
  const profiles = [...new Set(data.definitions.map((definition) => definition.model))];
  return (
    <>
      <PageHeading
        eyebrow="MODEL PROVIDERS"
        title={tr("providers.title")}
        description={tr("providers.description")}
      />
      {error && <div className="error-banner">{error}</div>}
      {!settings && !error && (
        <div className="loading-state">{tr("system.loadingSettings")}</div>
      )}
      {settings && (
        <ModelSettings
          settings={settings}
          profiles={profiles}
          onSaved={setSettings}
        />
      )}
    </>
  );
}
