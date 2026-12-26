import { Checkbox } from "@/components/ui/checkbox";
import { t as tr, useLocale } from "../i18n";
import { useEffect, useState, type FormEvent } from "react";
import { BooksIcon } from "@phosphor-icons/react";
import { api, type Overview } from "../api";

import { EditorDialog } from "@/components/ui/editor-dialog";

type Draft = {
  name: string;
  description: string;
  body: string;
};

export function SkillEditor({
  existingNames,
  skill,
  definitions,
  open,
  onOpenChange,
  onSaved,
}: {
  existingNames: string[];
  /** Null creates a new skill; otherwise the skill name to edit. */
  skill: string | null;
  definitions: Overview["definitions"];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}) {
  useLocale();
  const editing = skill != null;
  const [assigned, setAssigned] = useState<string[]>();
  const agents =
    assigned ??
    definitions
      .filter((d) => skill && d.skills.includes(skill))
      .map((d) => d.id);
  const [draft, setDraft] = useState<Draft>({
    name: "",
    description: "",
    body: "",
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError("");
    setAssigned(undefined);
    setDraft({ name: skill ?? "", description: "", body: "" });
    if (!skill) return;
    setLoading(true);
    api
      .skillDetail(skill)
      .then((detail) => {
        const skillMd = detail.files.find((f) => f.path === "SKILL.md");
        // Strip the frontmatter; it is rebuilt from name/description on save.
        const body = (skillMd?.content ?? "")
          .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
          .replace(/^\n+/, "");
        setDraft({ name: detail.name, description: detail.description, body });
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, skill]);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!editing && existingNames.includes(draft.name.trim())) {
      setError(tr("ui.duplicateSkill"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api.saveSkill(draft.name.trim(), {
        description: draft.description.trim(),
        body: draft.body,
        agentIds: assigned,
      });
      onOpenChange(false);
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <EditorDialog
      open={open}
      close={() => onOpenChange(false)}
      title={editing ? tr("skills.editTitle") : tr("skills.createTitle")}
      icon={<BooksIcon size={21} />}
      description={tr("skills.editorBody")}
      busy={busy}
      loading={loading}
      error={error}
      onSubmit={save}
      saveLabel={tr("skills.save")}
    >
      <label>
        {tr("skills.field.name")}
        <small>{tr("skills.field.nameHint")}</small>
        <input
          required
          maxLength={80}
          pattern="[a-zA-Z0-9_\-]+"
          disabled={editing}
          value={draft.name}
          onChange={(e) => setDraft({ ...draft, name: e.target.value })}
        />
      </label>
      <label>
        {tr("skills.field.description")}
        <small>{tr("skills.field.descriptionHint")}</small>
        <input
          required
          maxLength={2000}
          value={draft.description}
          onChange={(e) => setDraft({ ...draft, description: e.target.value })}
        />
      </label>
      <label>
        {tr("skills.field.body")}
        <small>{tr("skills.field.bodyHint")}</small>
        <textarea
          rows={12}
          value={draft.body}
          onChange={(e) => setDraft({ ...draft, body: e.target.value })}
          placeholder={tr("skills.field.bodyPlaceholder")}
        />
      </label>
      <fieldset className="agent-checks">
        <legend>{tr("agents.mount")}</legend>
        {!definitions.length && <small>{tr("ui.noAgents")}</small>}
        {definitions.map((d) => (
          <label className="check-row" key={d.id}>
            <Checkbox
              checked={agents.includes(d.id)}
              onChange={(e) =>
                setAssigned(
                  e.target.checked
                    ? [...agents, d.id]
                    : agents.filter((id) => id !== d.id),
                )
              }
            />
            {d.id}
          </label>
        ))}
      </fieldset>
    </EditorDialog>
  );
}
