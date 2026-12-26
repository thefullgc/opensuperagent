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
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "../components/ui/dialog";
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
    id: row?.id ?? "schedule-" + crypto.getRandomValues(new Uint32Array(1))[0].toString(16),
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
      <Dialog
        open
        onOpenChange={(v) => {
          if (!v && !busy) close();
        }}
      >
        <DialogContent className="worker-editor schedule-editor">
          <DialogHeader>
            <DialogTitle>
              {row ? tr("automation.edit") : tr("extensions.scheduleAdd")}
            </DialogTitle>
            <DialogDescription>{tr("automation.editorHint")}</DialogDescription>
          </DialogHeader>
          <form
            className="settings-form"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <label>
              {tr("extensions.scheduleObjective")}
              <textarea
                required
                rows={3}
                maxLength={4000}
                placeholder={tr("automation.placeholder")}
                value={draft.objective}
                onChange={(e) =>
                  setDraft({ ...draft, objective: e.target.value })
                }
              />
            </label>
            <div className="time-fields">
              <label>
                {tr("automation.frequency")}
                <select
                  value={timing.mode}
                  onChange={(e) =>
                    setTiming({
                      ...timing,
                      mode: e.target.value as Timing["mode"],
                      cron,
                    })
                  }
                >
                  {["weekdays", "daily", "weekly", "custom"].map((m) => (
                    <option key={m} value={m}>
                      {tr("automation." + m)}
                    </option>
                  ))}
                </select>
              </label>
              {timing.mode === "weekly" && (
                <label>
                  {tr("automation.day")}
                  <select
                    value={timing.day}
                    onChange={(e) =>
                      setTiming({ ...timing, day: Number(e.target.value) })
                    }
                  >
                    {[1, 2, 3, 4, 5, 6, 0].map((day) => (
                      <option key={day} value={day}>
                        {new Date(2024, 0, 7 + day).toLocaleDateString(locale, {
                          weekday: "long",
                        })}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {timing.mode === "custom" ? (
                <label>
                  Cron (UTC)
                  <input
                    required
                    maxLength={100}
                    value={timing.cron}
                    onChange={(e) =>
                      setTiming({ ...timing, cron: e.target.value })
                    }
                  />
                </label>
              ) : (
                <label>
                  {tr("automation.time")} · {offsetName(timing.offset)}
                  <input
                    required
                    type="time"
                    value={timing.at}
                    onChange={(e) =>
                      setTiming({ ...timing, at: e.target.value })
                    }
                  />
                </label>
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
                    Worker
                    <select
                      value={draft.definition}
                      onChange={(e) =>
                        setDraft({ ...draft, definition: e.target.value })
                      }
                    >
                      <option value="">{tr("extensions.autoRoute")}</option>
                      {data.definitions.map((d) => (
                        <option key={d.id}>{d.id}</option>
                      ))}
                    </select>
                  </label>
                  <div>
                    <div className="repo-label">
                      <label htmlFor="schedule-repo">
                        {tr("extensions.tabRepos")}
                      </label>
                      <button
                        type="button"
                        onClick={() => setManageRepos(true)}
                      >
                        {tr("apps.repos")}
                      </button>
                    </div>
                    <select
                      id="schedule-repo"
                      value={draft.repoId}
                      onChange={(e) =>
                        setDraft({ ...draft, repoId: e.target.value })
                      }
                    >
                      <option value="">{tr("extensions.none")}</option>
                      {repos.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                <label>
                  {tr("automation.destination")}
                  <select
                    value={draft.notifyThread}
                    onChange={(e) =>
                      setDraft({ ...draft, notifyThread: e.target.value })
                    }
                  >
                    <option value="">{tr("automation.console")}</option>
                    {state?.targets.map((t) => (
                      <option value={t.id} key={t.id}>
                        {t.source} · {t.id}
                      </option>
                    ))}
                    {draft.notifyThread &&
                      !state?.targets.some(
                        (t) => t.id === draft.notifyThread,
                      ) && (
                        <option value={draft.notifyThread}>
                          {draft.notifyThread}
                        </option>
                      )}
                  </select>
                  <small>{tr("automation.notifyHint")}</small>
                </label>
                {timing.mode !== "custom" && (
                  <label>
                    {tr("automation.zone")}
                    <select
                      value={timing.offset}
                      onChange={(e) =>
                        setTiming({ ...timing, offset: Number(e.target.value) })
                      }
                    >
                      {Array.from({ length: 105 }, (_, i) => (i - 48) * 15).map(
                        (v) => (
                          <option key={v} value={v}>
                            {offsetName(v)}
                          </option>
                        ),
                      )}
                    </select>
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
            {error && (
              <p className="error-banner" role="alert">
                {error}
              </p>
            )}
            <div className="dialog-actions">
              <label className="enable-adapter">
                <input
                  type="checkbox"
                  checked={draft.enabled}
                  onChange={(e) =>
                    setDraft({ ...draft, enabled: e.target.checked })
                  }
                />
                {tr("automation.enable")}
              </label>
              <Button
                type="button"
                variant="outline"
                onClick={close}
                disabled={busy}
              >
                {tr("shell.cancel")}
              </Button>
              <Button
                type="submit"
                disabled={busy || !draft.objective.trim() || !preview.length}
              >
                {tr("extensions.save")}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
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
