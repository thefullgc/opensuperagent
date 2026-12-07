import { t as tr, useLocale } from "../i18n";
import { useEffect, useState } from "react";
import { api, type AgentCatalog, type Overview, type RuntimeSettings } from "../api";
import { AgentSettings } from "../components/AgentSettings";
import { PageHeading } from "../components/shared";

export function AgentsPage({ data }: { data: Overview }) {
  useLocale();
  const [settings, setSettings] = useState<RuntimeSettings | null>(null);
  const [catalog, setCatalog] = useState<AgentCatalog | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    Promise.all([api.settings(), api.agents()])
      .then(([nextSettings, nextAgents]) => {
        if (cancelled) return;
        setSettings(nextSettings);
        setCatalog(nextAgents);
      })
      .catch((e) => {
        if (!cancelled) setError(String(e));
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return (
    <>
      <PageHeading
        eyebrow="AGENTS"
        title={tr("agents.title")}
        description={tr("agents.description")}
      />
      {error && <div className="error-banner">{error}</div>}
      {!catalog && !error && (
        <div className="loading-state">{tr("agents.loading")}</div>
      )}
      {catalog && settings && (
        <AgentSettings
          catalog={catalog}
          settings={settings}
          definitions={data.definitions}
          skills={data.skills.map((skill) => skill.name)}
          onSaved={setCatalog}
        />
      )}
    </>
  );
}
