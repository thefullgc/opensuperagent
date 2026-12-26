import { useState, type FormEvent, type ReactNode } from "react";
import { CircleNotchIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { t as tr, useLocale } from "../../i18n";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "./dialog";
import { MarkEdited, useConfirm } from "./form-context";
import { Button } from "./button";

type Props = {
  open?: boolean;
  suspended?: boolean;
  close: () => void;
  title: ReactNode;
  description: ReactNode;
  icon: ReactNode;
  className?: string;
  children: ReactNode;
  busy: boolean;
  disabled?: boolean;
  dirty?: boolean;
  error?: string;
  notice?: string;
  loading?: boolean;
  aside?: ReactNode;
  saveLabel?: string;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
};

export function EditorDialog({
  open = true,
  suspended = false,
  close,
  title,
  description,
  icon,
  className,
  children,
  busy,
  disabled,
  dirty,
  error,
  notice,
  loading,
  aside,
  saveLabel,
  onSubmit,
}: Props) {
  useLocale();
  const ask = useConfirm();
  const [validation, setValidation] = useState("");
  const [edited, setEdited] = useState(false);
  async function dismiss() {
    if (busy || suspended) return;
    if (
      (dirty ?? edited) &&
      !(await ask({
        title: tr("ui.unsaved"),
        message: tr("ui.discardHint"),
        cancel: tr("ui.continue"),
        action: tr("ui.discard"),
        danger: true,
      }))
    )
      return;
    close();
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) void dismiss();
      }}
    >
      <DialogContent
        className={"ui-editor " + (className ?? "")}
        showCloseButton={!busy}
      >
        <DialogHeader>
          <span className="ui-editor-icon">{icon}</span>
          <div>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </div>
        </DialogHeader>
        {loading ? (
          <div role="status" className="loading-state">
            {tr("shell.loading")}
          </div>
        ) : (
          <MarkEdited.Provider value={() => setEdited(true)}>
            <form
              className="ui-editor-form"
              noValidate
              onSubmit={(e) => {
                const form = e.currentTarget;
                e.preventDefault();
                const field = form.querySelector<
                  HTMLInputElement | HTMLTextAreaElement
                >("input:invalid, textarea:invalid");
                if (field) {
                  const section = field.closest("details");
                  if (section) section.open = true;
                  const name =
                    field.getAttribute("aria-label") ||
                    field.labels?.[0]?.firstChild?.textContent?.trim() ||
                    "";
                  setValidation(
                    (name ? name + " · " : "") +
                      (field.validity.valueMissing
                        ? tr("ui.required")
                        : field.validationMessage),
                  );
                  field.focus();
                  return;
                }
                setValidation("");
                if (!busy && !disabled) onSubmit(e);
              }}
              onClickCapture={(e) => {
                if ((e.target as Element).closest("[data-edits-form]"))
                  setEdited(true);
              }}
              onChangeCapture={(e) => {
                if (validation) setValidation("");
                if (
                  e.currentTarget.contains(e.target) &&
                  !(
                    e.target instanceof HTMLInputElement &&
                    e.target.type === "search"
                  )
                )
                  setEdited(true);
              }}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  e.target instanceof HTMLInputElement &&
                  e.target.type === "search"
                ) {
                  e.preventDefault();
                  return;
                }
                if (
                  e.key === "Enter" &&
                  !e.nativeEvent.isComposing &&
                  (e.ctrlKey || e.metaKey) &&
                  !e.defaultPrevented
                ) {
                  e.preventDefault();
                  e.currentTarget.requestSubmit();
                }
              }}
            >
              <fieldset disabled={busy} className="settings-form ui-form-body">
                {children}
              </fieldset>
              <footer className="ui-form-footer">
                {validation || error ? (
                  <div className="ui-form-error" role="alert">
                    <WarningCircleIcon size={16} />
                    {validation || error}
                  </div>
                ) : (
                  notice && (
                    <div className="save-notice" role="status">
                      {notice}
                    </div>
                  )
                )}
                <div className="dialog-actions">
                  {aside && <div className="ui-secondary">{aside}</div>}
                  <Button
                    variant="outline"
                    type="button"
                    disabled={busy}
                    onClick={() => void dismiss()}
                  >
                    {tr(
                      notice && dirty === false
                        ? "common.close"
                        : "shell.cancel",
                    )}
                  </Button>
                  <Button type="submit" disabled={busy || disabled}>
                    {busy && <CircleNotchIcon size={15} className="spin" />}
                    {busy
                      ? tr("common.saving")
                      : (saveLabel ?? tr("extensions.save"))}
                  </Button>
                </div>
              </footer>
            </form>
          </MarkEdited.Provider>
        )}
      </DialogContent>
    </Dialog>
  );
}
