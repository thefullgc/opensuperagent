import { t as tr, useLocale } from "../i18n";
import { useEffect, useState } from "react";
import { api, type Overview, type RuntimeSettings } from "../api";
import { ModelSettings } from "../components/ModelSettings";
import { Button } from "../components/ui/button";

export function ProvidersPage({ data }: { data: Overview }) {
  useLocale();
  const [settings, setSettings] = useState<RuntimeSettings | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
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
  }, [attempt]);
  return (
    <>
      {error && (
        <div role="alert" className="error-banner">
          {error}{" "}
          <Button
            variant="outline"
            onClick={() => {
              setError("");
              setAttempt(attempt + 1);
            }}
          >
            {tr("model.retry")}
          </Button>
        </div>
      )}
      {!settings && !error && (
        <div className="loading-state">{tr("system.loadingSettings")}</div>
      )}
      {settings && (
        <ModelSettings settings={settings} data={data} onSaved={setSettings} />
      )}
    </>
  );
}
