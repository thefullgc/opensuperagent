import { useState, type FormEvent } from "react";
import { ArrowUpRightIcon, TrashIcon, PlusIcon } from "@phosphor-icons/react";
import { api, type McpServerInfo, type Overview } from "../api";
import { t as tr } from "../i18n";
import type { AppTemplate } from "../appCatalog";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "./ui/dialog";

type Secret = { key: string; value: string; stored?: boolean };
export function AppEditor({
  server,
  template,
  servers,
  definitions,
  close,
  saved,
}: {
  server?: McpServerInfo;
  template?: AppTemplate;
  servers: McpServerInfo[];
  definitions: Overview["definitions"];
  close: () => void;
  saved: (
    result: Awaited<ReturnType<typeof api.saveMcpServer>>,
    id: string,
  ) => void;
}) {
  const [transport, setTransport] = useState(server?.transport ?? "http");
  const [enabled, setEnabled] = useState(server?.enabled ?? true);
  const [workers, setWorkers] = useState(() =>
    definitions
      .filter((d) => server && d.mcpServers?.includes(server.id))
      .map((d) => d.id),
  );
  const [secrets, setSecrets] = useState<Secret[]>(() =>
    (server
      ? server.transport === "http"
        ? server.headerKeys
        : server.envKeys
      : []
    ).map((key) => ({ key, value: "", stored: true })),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const preset = template && !server;
  const suggestedId =
    template && !servers.some((s) => s.id === template.id) ? template.id : "";
  function update(index: number, patch: Partial<Secret>) {
    setSecrets(secrets.map((s, i) => (i === index ? { ...s, ...patch } : s)));
  }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const field = (key: string) => String(form.get(key) ?? "").trim();
    const id = field("id");
    setBusy(true);
    setError("");
    try {
      if (!server && servers.some((s) => s.id === id))
        throw new Error(tr("extensions.duplicate"));
      const args = field("args");
      const connection =
        transport === "http"
          ? { url: field("url") }
          : {
              command: field("command"),
              args: args.startsWith("[")
                ? JSON.parse(args)
                : args.split(/\s+/).filter(Boolean),
            };
      const changed =
        server &&
        (server.transport !== transport ||
          (transport === "http"
            ? connection.url !== server.url
            : connection.command !== server.command ||
              JSON.stringify(connection.args) !== JSON.stringify(server.args)));
      const values: Record<string, string> = Object.create(null);
      if (preset)
        values.Authorization =
          "Bearer " + field("token").replace(/^Bearer\s+/i, "");
      for (const s of secrets) {
        const key = s.key.trim();
        if (
          !key ||
          Object.keys(values).some((k) =>
            transport === "http"
              ? k.toLowerCase() === key.toLowerCase()
              : k === key,
          )
        )
          throw new Error(tr("apps.invalidKey"));
        if (changed && s.stored && !s.value)
          throw new Error(tr("apps.reenter"));
        values[key] = s.value;
      }
      const result = await api.saveMcpServer(id, {
        name: field("name") || id,
        enabled,
        transport,
        ...connection,
        ...(transport === "http" ? { headers: values } : { env: values }),
        timeoutMs: Number(field("timeout")),
        allowedTools: field("tools")
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean),
        ...(server &&
        definitions
          .filter((d) => d.mcpServers?.includes(id))
          .map((d) => d.id)
          .sort()
          .join(",") === [...workers].sort().join(",")
          ? {}
          : { workerIds: workers }),
      });
      saved(result, id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogContent className="worker-editor app-editor">
        <DialogHeader>
          <DialogTitle>
            {server
              ? tr("extensions.edit") + " " + server.name
              : template
                ? tr("apps.configure") + " " + template.name
                : tr("apps.custom")}
          </DialogTitle>
          <DialogDescription>
            {template ? tr("apps." + template.id) : tr("apps.manual")}{" "}
            {template && (
              <a href={template.docs} target="_blank" rel="noreferrer">
                {tr("apps.docs")} <ArrowUpRightIcon />
              </a>
            )}
          </DialogDescription>
        </DialogHeader>
        <form className="settings-form" onSubmit={submit}>
          <div className="form-columns">
            <label>
              {tr("extensions.fieldName")}
              <input
                name="name"
                maxLength={100}
                defaultValue={server?.name ?? template?.name}
              />
            </label>
            <label>
              {tr("extensions.fieldId")}
              <input
                name="id"
                required
                pattern="[a-zA-Z0-9_\-]+"
                maxLength={60}
                readOnly={!!server}
                defaultValue={server?.id ?? suggestedId}
              />
            </label>
          </div>
          {!template && (
            <label>
              {tr("extensions.mcpTransport")}
              <select
                value={transport}
                onChange={(e) => {
                  setSecrets([]);
                  setTransport(e.target.value as McpServerInfo["transport"]);
                }}
              >
                <option value="http">Streamable HTTP</option>
                <option value="stdio">stdio</option>
              </select>
            </label>
          )}
          {transport === "http" ? (
            <label>
              URL
              <input
                name="url"
                required
                type="url"
                readOnly={!!template}
                defaultValue={server?.url ?? template?.url}
                placeholder="https://example.com/mcp"
              />
            </label>
          ) : (
            <>
              <label>
                {tr("extensions.mcpCommand")}
                <input
                  required
                  name="command"
                  defaultValue={server?.command}
                  placeholder="npx"
                />
              </label>
              <label>
                {tr("extensions.mcpArgs")}
                <input
                  name="args"
                  defaultValue={server ? JSON.stringify(server.args) : ""}
                />
              </label>
            </>
          )}
          {preset && (
            <label>
              {tr("apps.token")}
              <input
                type="password"
                required
                pattern=".*\S.*"
                name="token"
                autoComplete="new-password"
              />
              <small>{tr("apps.tokenHint")}</small>
            </label>
          )}
          {!preset && (
            <div className="app-secrets">
              {secrets.map((secret, i) => (
                <div key={i}>
                  <input
                    aria-label={tr("apps.key")}
                    required
                    readOnly={secret.stored}
                    placeholder={
                      transport === "http" ? "Authorization" : "API_KEY"
                    }
                    value={secret.key}
                    onChange={(e) => update(i, { key: e.target.value })}
                  />
                  <input
                    aria-label={tr("apps.value")}
                    type="password"
                    autoComplete="new-password"
                    required={!secret.stored}
                    placeholder={
                      secret.stored ? tr("apps.keep") : tr("apps.value")
                    }
                    value={secret.value}
                    onChange={(e) => update(i, { value: e.target.value })}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={tr("skills.delete") + " " + secret.key}
                    onClick={() =>
                      setSecrets(secrets.filter((_, idx) => idx !== i))
                    }
                  >
                    <TrashIcon />
                  </Button>
                </div>
              ))}
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setSecrets([...secrets, { key: "", value: "" }])}
              >
                <PlusIcon />
                {transport === "http"
                  ? tr("extensions.headers")
                  : tr("extensions.env")}
              </Button>
              {template && <p className="muted">{tr("apps.headerHint")}</p>}
            </div>
          )}
          <fieldset>
            <legend>{tr("apps.access")}</legend>
            <div className="check-list">
              {definitions.map((d) => (
                <label className="check-row" key={d.id}>
                  <input
                    type="checkbox"
                    checked={workers.includes(d.id)}
                    onChange={(e) =>
                      setWorkers(
                        e.target.checked
                          ? [...workers, d.id]
                          : workers.filter((w) => w !== d.id),
                      )
                    }
                  />
                  {d.id}
                </label>
              ))}
            </div>
          </fieldset>
          <details open={!!server?.allowedTools.length}>
            <summary>{tr("apps.advanced")}</summary>
            <label>
              {tr("extensions.mcpAllowedTools")}
              <input
                name="tools"
                defaultValue={server?.allowedTools.join(", ")}
                placeholder="search_issues, get_issue"
              />
            </label>
            <label>
              {tr("extensions.timeout")}
              <input
                type="number"
                name="timeout"
                min={1000}
                max={300000}
                required
                defaultValue={server?.timeoutMs ?? 30000}
              />
            </label>
          </details>
          {error && (
            <p className="error-banner" role="alert">
              {error}
            </p>
          )}
          <div className="dialog-actions">
            <label className="enable-adapter">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
              />
              {tr("apps.enable")}
            </label>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={close}
            >
              {tr("shell.cancel")}
            </Button>
            <Button type="submit" disabled={busy}>
              {tr("extensions.save")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
