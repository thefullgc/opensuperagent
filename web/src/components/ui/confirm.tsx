import { AlertDialog } from "radix-ui";
import { useState, type ReactNode } from "react";
import { WarningIcon, QuestionIcon } from "@phosphor-icons/react";
import { t as tr, useLocale } from "../../i18n";
import { Button } from "./button";

import { type Choice, ConfirmContext } from "./form-context";
export function ConfirmProvider({ children }: { children: ReactNode }) {
  useLocale();
  const [request, setRequest] = useState<
    (Choice & { finish: (ok: boolean) => void }) | null
  >(null);
  const ask = (choice: Choice) =>
    new Promise<boolean>((finish) => setRequest({ ...choice, finish }));
  function answer(ok: boolean) {
    setRequest(null);
    request?.finish(ok);
  }
  return (
    <ConfirmContext.Provider value={ask}>
      {children}
      {request && (
        <AlertDialog.Root
          open
          onOpenChange={(next) => {
            if (!next) answer(false);
          }}
        >
          <AlertDialog.Portal>
            <AlertDialog.Overlay className="ui-confirm-shade" />
            <AlertDialog.Content className="ui-confirm">
              <div
                className={
                  request.danger
                    ? "ui-confirm-symbol danger"
                    : "ui-confirm-symbol"
                }
              >
                {request.danger ? (
                  <WarningIcon size={21} />
                ) : (
                  <QuestionIcon size={21} />
                )}
              </div>
              <AlertDialog.Title>
                {request.title ?? request.action}
              </AlertDialog.Title>
              <AlertDialog.Description>
                {request.message}
              </AlertDialog.Description>
              <div className="dialog-actions">
                <AlertDialog.Cancel asChild>
                  <Button type="button" variant="outline">
                    {request.cancel ?? tr("shell.cancel")}
                  </Button>
                </AlertDialog.Cancel>
                <Button
                  type="button"
                  variant={request.danger ? "destructive" : "default"}
                  onClick={() => answer(true)}
                >
                  {request.action}
                </Button>
              </div>
            </AlertDialog.Content>
          </AlertDialog.Portal>
        </AlertDialog.Root>
      )}
    </ConfirmContext.Provider>
  );
}
