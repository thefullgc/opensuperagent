import { SecretInput } from "@/components/ui/secret-input";
import { useConfirm } from "./ui/form-context";
import { Checkbox } from "@/components/ui/checkbox";
import { Select } from "@/components/ui/select";
import { t as tr, useLocale } from "../i18n";
import { useState, type FormEvent } from "react";
import { CircleNotchIcon, TrashIcon } from "@phosphor-icons/react";
import { api, type ChannelInstanceInfo } from "../api";
import { Button } from "./ui/button";
import { EditorDialog } from "@/components/ui/editor-dialog";
import { SourceIcon } from "./shared";

type Draft = {
  type: "discord" | "telegram";
  name: string;
  enabled: boolean;
  token: string;
  targets: string; // channels/chats allowlist, newline separated
  actors: string;
  answerAll: boolean;
};

function draftFrom(
  existing: ChannelInstanceInfo | null,
  preset?: "discord" | "telegram" | null,
): Draft {
  const cfg = (existing?.config ?? {}) as {
    token?: string;
    channels?: string[];
    chats?: string[];
    actors?: string[];
    answerAll?: boolean;
  };
  return {
    type: existing?.type ?? preset ?? "discord",
    name: existing?.name ?? "",
    enabled: existing?.enabled ?? true,
    token: "",
    targets:
      (existing?.type === "discord" ? cfg.channels : cfg.chats)?.join("\n") ??
      "",
    actors: cfg.actors?.join("\n") ?? "",
    answerAll: !!cfg.answerAll,
  };
}

export function ChannelDialog({
  open,
  existing,
  presetType,
  onClose,
  onSaved,
  onDeleted,
}: {
  open: boolean;
  /** null = creating a new channel */
  existing: ChannelInstanceInfo | null;
  /** When adding from a typed card, preselect + lock the platform. */
  presetType?: "discord" | "telegram" | null;
  onClose: () => void;
  onSaved: () => void;
  onDeleted: () => void;
}) {
  useLocale();
  const [draft, setDraft] = useState<Draft>(() =>
    draftFrom(existing, presetType),
  );
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const ask = useConfirm();

  // Reset the draft when the dialog opens or the target channel changes.
  // Adjusting state during render (instead of an effect) avoids a cascading
  // render and flashes of stale content.
  const [prevReset, setPrevReset] = useState({ open, existing, presetType });
  if (
    open !== prevReset.open ||
    existing !== prevReset.existing ||
    presetType !== prevReset.presetType
  ) {
    setPrevReset({ open, existing, presetType });
    if (open) {
      setDraft(draftFrom(existing, presetType));
      setError("");
      setNotice("");
    }
  }

  const isEdit = !!existing;
  const targetLabel =
    draft.type === "discord"
      ? tr("adapter.field.discordChannels")
      : tr("adapter.field.telegramChats");

  async function save(e?: FormEvent) {
    e?.preventDefault();
    if (!draft.name.trim() || busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const config: Record<string, unknown> = {
        token: draft.token,
        actors: draft.actors
          .split(/[\n,]/)
          .map((v) => v.trim())
          .filter(Boolean),
      };
      const targets = draft.targets
        .split(/[\n,]/)
        .map((v) => v.trim())
        .filter(Boolean);
      if (draft.type === "discord") {
        config.channels = targets;
        config.answerAll = draft.answerAll;
      } else {
        config.chats = targets;
      }
      await api.saveChannel(existing?.id ?? null, {
        type: draft.type,
        name: draft.name.trim(),
        enabled: draft.enabled,
        config,
      });
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function test() {
    setTesting(true);
    setError("");
    setNotice("");
    try {
      if (isEdit && !draft.token) {
        // Edit without re-entering the token: test the stored credential.
        const r = await api.testChannel(existing!.id);
        setNotice(
          `${tr("channels.testOk")} ${r.detail ?? ""} (${r.latencyMs}ms)`,
        );
      } else {
        if (!draft.token.trim()) throw new Error(tr("channels.tokenRequired"));
        const r = await api.probeChannel(draft.type, draft.token.trim());
        if (!r.ok) throw new Error(r.detail);
        setNotice(`${tr("channels.testOk")} ${r.detail} (${r.latencyMs}ms)`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  }

  async function remove() {
    if (!existing) return;
    setBusy(true);
    setError("");
    try {
      await api.deleteChannel(existing.id);
      onDeleted();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <EditorDialog
      open={open}
      close={onClose}
      key={String(open)}
      icon={<SourceIcon source={draft.type} size={21} />}
      title={isEdit ? tr("channels.editTitle") : tr("channels.createTitle")}
      description={tr("channels.dialogBody")}
      busy={busy}
      disabled={
        testing || !draft.name.trim() || (!isEdit && !draft.token.trim())
      }
      error={error}
      notice={notice}
      onSubmit={save}
      aside={
        <>
          {existing && (
            <Button
              type="button"
              variant="ghost"
              className="danger"
              disabled={busy || testing}
              onClick={async () => {
                if (
                  await ask({
                    action: tr("skills.delete"),
                    message: tr("ui.deleteChannel", { v0: existing.name }),
                    danger: true,
                  })
                )
                  void remove();
              }}
            >
              <TrashIcon size={15} />
              {tr("skills.delete")}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            disabled={testing || busy || (!isEdit && !draft.token.trim())}
            onClick={() => void test()}
          >
            {testing && <CircleNotchIcon className="spin" size={15} />}
            {tr("channels.test")}
          </Button>
        </>
      }
    >
      {!isEdit && (
        <label>
          {tr("channels.field.type")}
          <Select
            disabled={!!presetType}
            aria-label={tr("channels.field.type")}
            value={draft.type}
            onValueChange={(next) =>
              setDraft((d) => ({ ...d, type: next as Draft["type"] }))
            }
            options={[
              { value: "discord", label: "Discord" },
              { value: "telegram", label: "Telegram" },
            ]}
          />
        </label>
      )}
      <label>
        {tr("channels.field.name")}
        <input
          aria-label={tr("channels.field.name")}
          required
          maxLength={60}
          placeholder={tr(
            draft.type === "discord"
              ? "channels.nameDiscord"
              : "channels.nameTelegram",
          )}
          value={draft.name}
          onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
        />
      </label>
      <label>
        Bot Token
        {isEdit && (
          <small>
            {existing!.tokenConfigured
              ? tr("channels.tokenSaved")
              : tr("common.notConfigured")}
          </small>
        )}
        <SecretInput
          type="password"
          aria-label="channel bot token"
          autoComplete="new-password"
          required={!isEdit}
          placeholder={
            isEdit ? tr("channels.tokenKeep") : tr("channels.tokenPlaceholder")
          }
          value={draft.token}
          onChange={(e) => setDraft((d) => ({ ...d, token: e.target.value }))}
        />
        <small>
          {tr(
            draft.type === "discord"
              ? "adapter.field.discordTokenHelp"
              : "adapter.field.telegramTokenHelp",
          )}
        </small>
      </label>
      <label>
        {targetLabel}
        <textarea
          aria-label={targetLabel}
          rows={2}
          placeholder={tr("channels.targetsPlaceholder")}
          value={draft.targets}
          onChange={(e) => setDraft((d) => ({ ...d, targets: e.target.value }))}
        />
        <small>{tr("channels.targetsHint")}</small>
      </label>
      <label>
        {tr("channels.field.actors")}
        <textarea
          aria-label={tr("channels.field.actors")}
          rows={2}
          value={draft.actors}
          onChange={(e) => setDraft((d) => ({ ...d, actors: e.target.value }))}
        />
        <small>{tr("adapter.field.actorsHelp")}</small>
      </label>
      {draft.type === "discord" && (
        <label className="enable-adapter">
          <Checkbox
            toggle
            aria-label={tr("adapter.discordAnswerAll")}
            checked={draft.answerAll}
            onChange={(e) =>
              setDraft((d) => ({ ...d, answerAll: e.target.checked }))
            }
          />
          <span>
            <b>{tr("adapter.discordAnswerAll")}</b>
            <small>{tr("adapter.discordAnswerAllHint")}</small>
          </span>
        </label>
      )}
      <label className="enable-adapter">
        <Checkbox
          toggle
          aria-label={tr("common.enable")}
          checked={draft.enabled}
          onChange={(e) =>
            setDraft((d) => ({ ...d, enabled: e.target.checked }))
          }
        />
        <span>
          <b>{tr("channels.enableNow")}</b>
          <small>{tr("channels.enableHint")}</small>
        </span>
      </label>
    </EditorDialog>
  );
}
