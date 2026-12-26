import { SecretInput } from "@/components/ui/secret-input";
import { EditorDialog } from "@/components/ui/editor-dialog";
import { useConfirm } from "@/components/ui/form-context";
import { Select } from "@/components/ui/select";
import { useState, type FormEvent } from "react";
import {
  ArrowClockwiseIcon,
  GitBranchIcon,
  TrashIcon,
} from "@phosphor-icons/react";
import { api, type RepositoryInfo } from "../api";
import { Button } from "../components/ui/button";
import { EmptyState } from "../components/shared";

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
  const ask = useConfirm();
  const [error, setError] = useState("");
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
    setError("");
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
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <EditorDialog
      close={close}
      icon={<GitBranchIcon size={21} />}
      title={tr("apps.repos")}
      description={tr("extensions.repoHint")}
      busy={busy}
      error={error}
      onSubmit={saveRepo}
      dirty={
        !!(
          repoId ||
          repoUrl ||
          repoName ||
          repoSecret ||
          repoBranch !== "main" ||
          repoAuthMode !== "none"
        )
      }
      saveLabel={tr("extensions.repoAdd")}
    >
      <div className="form-columns">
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
      </div>
      <label>
        {tr("extensions.repoUrl")}
        <input
          required
          placeholder="https://github.com/org/repo.git"
          value={repoUrl}
          onChange={(e) => setRepoUrl(e.target.value)}
        />
      </label>
      <div className="form-columns">
        <label>
          {tr("extensions.repoBranch")}
          <input
            value={repoBranch}
            onChange={(e) => setRepoBranch(e.target.value)}
          />
        </label>
        <label>
          {tr("extensions.repoAuth")}
          <Select
            value={repoAuthMode}
            onValueChange={(next) =>
              setRepoAuthMode(next as "none" | "token" | "ssh")
            }
            options={[
              { value: "none", label: tr("ui.noAuth") },
              { value: "token", label: "HTTPS · Personal access token" },
              { value: "ssh", label: tr("ui.ssh") },
            ]}
          />
        </label>
      </div>
      {repoAuthMode !== "none" && (
        <label>
          {tr("extensions.repoSecret")}
          <SecretInput
            type="password"
            value={repoSecret}
            onChange={(e) => setRepoSecret(e.target.value)}
          />
        </label>
      )}
      <section className="ui-repos">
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
                  type="button"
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
                  type="button"
                  aria-label={tr("ui.deleteRepo") + " " + r.name}
                  size="sm"
                  variant="ghost"
                  onClick={async () => {
                    if (
                      !(await ask({
                        message: tr("extensions.remove", { v0: r.name }),
                        action: tr("ui.deleteRepo"),
                        danger: true,
                      }))
                    )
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
    </EditorDialog>
  );
}
