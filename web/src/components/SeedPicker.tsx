import { SquaresFourIcon } from "@phosphor-icons/react";
import { Checkbox } from "@/components/ui/checkbox";
import { useState } from "react";
import { api, type Overview } from "../api";
import { t as tr, useLocale } from "../i18n";
import { Button } from "./ui/button";
import { EditorDialog } from "@/components/ui/editor-dialog";

export function SeedPicker({
  data,
  notify,
  refresh,
}: {
  data: Overview;
  notify: (text: string, error?: boolean) => void;
  refresh: () => Promise<void>;
}) {
  useLocale();
  const [open, setOpen] = useState(false);
  const [catalog, setCatalog] =
    useState<Awaited<ReturnType<typeof api.seedCatalog>>>();
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const choices = catalog?.definitions.filter(
    (d) =>
      ![...data.definitions, ...data.inactiveDefinitions].some(
        (existing) => existing.id === d.id,
      ),
  );
  const picked = choices?.filter((d) => selected.includes(d.id)) ?? [];
  const skills = [...new Set(picked.flatMap((d) => d.skills))].filter(
    (name) => !data.skills.some((s) => s.name === name),
  );
  async function show() {
    setSelected([]);
    setOpen(true);
    try {
      setCatalog(await api.seedCatalog());
    } catch (error) {
      setOpen(false);
      notify(String(error), true);
    }
  }
  async function save() {
    setBusy(true);
    try {
      const result = await api.importSeed({
        definitions: picked.map((d) => d.id),
        skills,
        onlyMissing: true,
      });
      await refresh();
      setOpen(false);
      const partial =
        result.definitions.length < picked.length ||
        result.skills.length < skills.length;
      notify(
        partial
          ? tr("ops.partial")
          : tr("ops.imported", {
              v0: result.definitions.length,
              v1: result.skills.length,
            }),
        partial,
      );
    } catch (error) {
      notify(String(error), true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Button variant="outline" onClick={show}>
        {tr("ops.templates")}
      </Button>
      <EditorDialog
        open={open}
        close={() => setOpen(false)}
        icon={<SquaresFourIcon size={21} />}
        title={tr("ops.templates")}
        description={tr("ops.templatesHint")}
        onSubmit={save}
        busy={busy}
        dirty={false}
        disabled={!picked.length}
        saveLabel={tr("ops.import", { v0: picked.length })}
      >
        <div className="ops-templates">
          {!choices
            ? tr("shell.loading")
            : !choices.length
              ? tr("ops.allImported")
              : choices.map((d) => (
                  <label key={d.id}>
                    <Checkbox
                      disabled={busy}
                      checked={selected.includes(d.id)}
                      onChange={(e) =>
                        setSelected(
                          e.target.checked
                            ? [...selected, d.id]
                            : selected.filter((id) => id !== d.id),
                        )
                      }
                    />
                    <span>
                      <strong>{d.id}</strong> ·{" "}
                      {tr(d.shell ? "agents.shellOn" : "agents.shellOff")}
                      {d.delegate && " · " + tr("ops.delegates")}
                      <small>{tr(d.description)}</small>
                      {!!d.skills.length && (
                        <small>{d.skills.join(" · ")}</small>
                      )}
                    </span>
                  </label>
                ))}
        </div>
      </EditorDialog>
    </>
  );
}
