import { Checkbox } from "@/components/ui/checkbox";
import { Select } from "@/components/ui/select";
import { useEffect, useState } from "react";
import { ClockIcon } from "@phosphor-icons/react";
import {
  api,
  type Overview,
  type ScheduleInfo,
  type RepositoryInfo,
} from "../api";
import { t as tr, useLocale } from "../i18n";
import {
  fromCron,
  toCron,
  upcoming,
  offsetName,
  type Timing,
} from "../scheduleTime";

import { EditorDialog } from "@/components/ui/editor-dialog";
import { RepositoryDialog } from "./RepositoryDialog";

type Schedules = Awaited<ReturnType<typeof api.schedules>>;
export type EditorSeed = {
  showRepo?: boolean;
  row?: ScheduleInfo;
  objective?: string;
  mode?: Timing["mode"];
  at?: string;
  day?: number;
};
export function ScheduleEditor({
  seed,
  data,
  state,
  repos,
  refreshRepos,
  close,
  saved,
  notify,
}: {
  notify: (text: string, error?: boolean) => void;
  seed: EditorSeed;
  data: Overview;
  state: Schedules;
  repos: RepositoryInfo[];
  refreshRepos: () => Promise<RepositoryInfo[]>;
  close: () => void;
  saved: (id: string) => void;
}) {
  const locale = useLocale();
  const { row } = seed;
  const [draft, setDraft] = useState(() => ({
    id:
      row?.id ??
      "schedule-" + crypto.getRandomValues(new Uint32Array(1))[0].toString(16),
    objective: row?.objective ?? seed.objective ?? "",
    enabled: row?.enabled ?? true,
    definition: row?.definition ?? "",
    repoId: row?.repoId ?? "",
    notifyThread: row?.notifyThread ?? "",
  }));
  const [timing, setTiming] = useState<Timing>(() => {
    const offset = -new Date().getTimezoneOffset();
    return row
      ? fromCron(row.cron, offset)
      : {
          offset,
          at: seed.at ?? "09:00",
          mode: seed.mode ?? "weekdays",
          day: seed.day ?? 1,
          cron: "",
        };
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [manageRepos, setManageRepos] = useState(false);
  const [advanced, setAdvanced] = useState(
    !!(seed.showRepo || row?.repoId || row?.definition || row?.notifyThread),
  );
  const cron = toCron(timing);
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 10000);
    return () => clearInterval(timer);
  }, []);
  const preview = upcoming(cron, now);
  const dateFormat = new Intl.DateTimeFormat(locale, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  async function save() {
    if (!row && state.schedules.some((s) => s.id === draft.id)) {
      setAdvanced(true);
      setError(tr("extensions.duplicate"));
      return;
    }
    setBusy(true);
    try {
      await api.saveSchedule(draft.id, {
        cron,
        objective: draft.objective.trim(),
        enabled: draft.enabled,
        definition: draft.definition || null,
        repoId: draft.repoId || null,
        notifyThread: draft.notifyThread || null,
      });
      saved(draft.id);
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  }
  return (
    <>
      <EditorDialog
        suspended={manageRepos}
        className="schedule-editor"
        close={close}
        title={row ? tr("automation.edit") : tr("extensions.scheduleAdd")}
        description={tr("automation.editorHint")}
        icon={<ClockIcon size={21} />}
        onSubmit={() => void save()}
        error={error}
        busy={busy}
        disabled={!draft.objective.trim() || !preview.length}
        aside={
          <label className="enable-adapter">
            <Checkbox
              toggle
              checked={draft.enabled}
              onChange={(e) =>
                setDraft({ ...draft, enabled: e.target.checked })
              }
            />
            {tr("automation.enable")}
          </label>
        }
      >
        <label>
          {tr("extensions.scheduleObjective")}
          <textarea
            required
            rows={3}
            maxLength={4000}
            placeholder={tr("automation.placeholder")}
            value={draft.objective}
            onChange={(e) => setDraft({ ...draft, objective: e.target.value })}
          />
        </label>
        <div className="time-fields">
          <label>
            {tr("automation.frequency")}
            <Select
              value={timing.mode}
              onValueChange={(next) =>
                setTiming({
                  ...timing,
                  mode: next as Timing["mode"],
                  cron,
                })
              }
              options={["weekdays", "daily", "weekly", "custom"].map(
                (value) => ({ value, label: tr("automation." + value) }),
              )}
            />
          </label>
          {timing.mode === "weekly" && (
            <label>
              {tr("automation.day")}
              <Select
                value={timing.day}
                onValueChange={(next) =>
                  setTiming({ ...timing, day: Number(next) })
                }
                options={[1, 2, 3, 4, 5, 6, 0].map((value) => ({
                  value,
                  label: new Date(2024, 0, 7 + value).toLocaleDateString(
                    locale,
                    { weekday: "long" },
                  ),
                }))}
              />
            </label>
          )}
          {timing.mode === "custom" ? (
            <label>
              Cron (UTC)
              <input
                required
                maxLength={100}
                value={timing.cron}
                onChange={(e) => setTiming({ ...timing, cron: e.target.value })}
              />
            </label>
          ) : (
            <div
              className="ui-time"
              role="group"
              aria-label={tr("automation.time")}
            >
              <span>
                {tr("automation.time")} · {offsetName(timing.offset)}
              </span>
              <div>
                {[24, 60].map((max, i) => (
                  <Select
                    key={max}
                    aria-label={tr(i === 0 ? "ui.hour" : "ui.minute")}
                    value={timing.at.split(":")[i]}
                    options={Array.from({ length: max }, (_, j) =>
                      String(j).padStart(2, "0"),
                    )}
                    onValueChange={(v) => {
                      const parts = timing.at.split(":");
                      parts[i] = v;
                      setTiming({ ...timing, at: parts.join(":") });
                    }}
                  />
                ))}
              </div>
            </div>
          )}
        </div>
        <div className="schedule-preview" aria-live="polite">
          {preview.length ? (
            <>
              <span>
                <ClockIcon size={15} />
                {tr("automation.preview")}
              </span>
              <div>
                {preview.map((d) => (
                  <time key={d.toISOString()}>{dateFormat.format(d)}</time>
                ))}
              </div>
            </>
          ) : (
            <span role="alert">{tr("automation.invalidTime")}</span>
          )}
        </div>
        <details
          open={advanced}
          onToggle={(e) => setAdvanced(e.currentTarget.open)}
        >
          <summary>{tr("automation.advanced")}</summary>
          <div className="settings-form">
            <div className="form-columns">
              <label>
                {tr("ops.agent")}
                <Select
                  value={draft.definition}
                  onValueChange={(next) =>
                    setDraft({ ...draft, definition: next })
                  }
                  options={[
                    { value: "", label: tr("extensions.autoRoute") },
                    ...data.definitions.map((d) => d.id),
                  ]}
                />
              </label>
              <div>
                <div className="repo-label">
                  <label htmlFor="schedule-repo">
                    {tr("extensions.tabRepos")}
                  </label>
                  <button type="button" onClick={() => setManageRepos(true)}>
                    {tr("apps.repos")}
                  </button>
                </div>
                <Select
                  id="schedule-repo"
                  value={draft.repoId}
                  onValueChange={(next) => setDraft({ ...draft, repoId: next })}
                  options={[
                    { value: "", label: tr("extensions.none") },
                    ...repos.map((r) => ({ value: r.id, label: r.name })),
                  ]}
                />
              </div>
            </div>
            <label>
              {tr("automation.destination")}
              <Select
                value={draft.notifyThread}
                onValueChange={(next) =>
                  setDraft({ ...draft, notifyThread: next })
                }
                options={[
                  { value: "", label: tr("automation.console") },
                  ...state.targets.map((t) => ({
                    value: t.id,
                    label: t.source + " · " + t.id,
                  })),
                  ...(draft.notifyThread &&
                  !state.targets.some((t) => t.id === draft.notifyThread)
                    ? [draft.notifyThread]
                    : []),
                ]}
              />
              <small>{tr("automation.notifyHint")}</small>
            </label>
            {timing.mode !== "custom" && (
              <label>
                {tr("automation.zone")}
                <Select
                  value={timing.offset}
                  onValueChange={(next) =>
                    setTiming({ ...timing, offset: Number(next) })
                  }
                  options={Array.from({ length: 105 }, (_, i) => {
                    const value = (i - 48) * 15;
                    return { value, label: offsetName(value) };
                  })}
                />
              </label>
            )}
            <label>
              {tr("extensions.fieldId")}
              <input
                required
                readOnly={!!row}
                maxLength={60}
                pattern="[a-zA-Z0-9_\-]+"
                value={draft.id}
                onInvalid={() => setAdvanced(true)}
                onChange={(e) => setDraft({ ...draft, id: e.target.value })}
              />
            </label>
          </div>
        </details>
      </EditorDialog>
      {manageRepos && (
        <RepositoryDialog
          repos={repos}
          notify={notify}
          close={() => setManageRepos(false)}
          onChanged={() =>
            void refreshRepos()
              .then((list) =>
                setDraft((d) =>
                  d.repoId && !list.some((r) => r.id === d.repoId)
                    ? { ...d, repoId: "" }
                    : d,
                ),
              )
              .catch((e) => setError(String(e)))
          }
        />
      )}
    </>
  );
}
