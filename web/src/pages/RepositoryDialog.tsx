import { useState, type FormEvent } from "react";
import {
  ArrowClockwiseIcon,
  GitBranchIcon,
  PlusIcon,
  TrashIcon,
} from "@phosphor-icons/react";
import { api, type RepositoryInfo } from "../api";
import { Button } from "../components/ui/button";
import { EmptyState } from "../components/shared";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "../components/ui/dialog";
import { t as tr } from "../i18n";

export function RepositoryDialog({
  repos,
  notify,
  onChanged,
  close,
}: {
  repos: RepositoryInfo[];
  notify: (text: string, error?: boolean) => void;
  onChanged: () => void;
  close: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [repoId, setRepoId] = useState("");
  const [repoName, setRepoName] = useState("");
  const [repoUrl, setRepoUrl] = useState("");
  const [repoBranch, setRepoBranch] = useState("main");
  const [repoAuthMode, setRepoAuthMode] = useState<"none" | "token" | "ssh">(
    "none",
  );
  const [repoSecret, setRepoSecret] = useState("");

  const saveRepo = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      if (repos.some((r) => r.id === repoId.trim()))
        throw new Error(tr("apps.duplicateRepo"));
      await api.saveRepo(repoId.trim(), {
        name: repoName.trim() || repoId.trim(),
        url: repoUrl.trim(),
        defaultBranch: repoBranch.trim() || "main",
        authMode: repoAuthMode,
        ...(repoAuthMode !== "none" && repoSecret
          ? { secret: repoSecret }
          : {}),
      });
      setRepoId("");
      setRepoName("");
      setRepoUrl("");
      setRepoSecret("");
      setRepoAuthMode("none");
      setRepoBranch("main");
      notify(tr("extensions.repoSaved"));
      onChanged();
    } catch (err) {
      notify(String(err), true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent className="repo-dialog">
        <DialogHeader>
          <DialogTitle>{tr("apps.repos")}</DialogTitle>
          <DialogDescription>{tr("extensions.repoHint")}</DialogDescription>
        </DialogHeader>
        <div className="settings-grid">
          <section className="panel settings-panel">
            <h2>
              <GitBranchIcon /> {tr("extensions.repoAdd")}
            </h2>
            <form className="settings-form" onSubmit={saveRepo}>
              <label>
                {tr("extensions.fieldId")}
                <input
                  required
                  pattern="[a-zA-Z0-9_\-]+"
                  placeholder="backend"
                  value={repoId}
                  onChange={(e) => setRepoId(e.target.value)}
                />
              </label>
              <label>
                {tr("extensions.fieldName")}
                <input
                  placeholder="Backend Service"
                  value={repoName}
                  onChange={(e) => setRepoName(e.target.value)}
                />
              </label>
              <label>
                {tr("extensions.repoUrl")}
                <input
                  required
                  placeholder="https://github.com/org/repo.git"
                  value={repoUrl}
                  onChange={(e) => setRepoUrl(e.target.value)}
                />
              </label>
              <label>
                {tr("extensions.repoBranch")}
                <input
                  value={repoBranch}
                  onChange={(e) => setRepoBranch(e.target.value)}
                />
              </label>
              <label>
                {tr("extensions.repoAuth")}
                <select
                  value={repoAuthMode}
                  onChange={(e) =>
                    setRepoAuthMode(e.target.value as "none" | "token" | "ssh")
                  }
                >
                  <option value="none">none</option>
                  <option value="token">token (HTTPS PAT)</option>
                  <option value="ssh">ssh (Private Key / Path)</option>
                </select>
              </label>
              {repoAuthMode !== "none" && (
                <label>
                  {tr("extensions.repoSecret")}
                  <input
                    type="password"
                    value={repoSecret}
                    onChange={(e) => setRepoSecret(e.target.value)}
                  />
                </label>
              )}
              <Button type="submit" disabled={busy}>
                <PlusIcon /> {tr("extensions.save")}
              </Button>
            </form>
          </section>
          <section className="panel settings-panel">
            <h2>{tr("extensions.repoList")}</h2>
            {!repos.length && <EmptyState title={tr("extensions.repoEmpty")} />}
            {repos.map((r) => (
              <div
                key={r.id}
                style={{
                  padding: "10px 0",
                  borderBottom: "1px solid var(--border)",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 8,
                  }}
                >
                  <div>
                    <strong>{r.name}</strong> <code>{r.id}</code>{" "}
                    <span className="tag">{r.defaultBranch}</span>
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        void api
                          .syncRepo(r.id)
                          .then((res) =>
                            notify(
                              tr("extensions.repoSyncOk", {
                                v0: res.latencyMs,
                              }),
                            ),
                          )
                          .catch((err) => notify(String(err), true));
                      }}
                    >
                      <ArrowClockwiseIcon size={14} /> {tr("extensions.sync")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        if (!confirm(tr("extensions.remove", { v0: r.name })))
                          return;
                        void api
                          .deleteRepo(r.id)
                          .then(() => {
                            onChanged();
                          })
                          .catch((err) => notify(String(err), true));
                      }}
                    >
                      <TrashIcon size={14} />
                    </Button>
                  </div>
                </div>
                <small className="muted">{r.url}</small>
              </div>
            ))}
          </section>
        </div>
      </DialogContent>
    </Dialog>
  );
}
