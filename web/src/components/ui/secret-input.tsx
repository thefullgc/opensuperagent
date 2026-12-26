import { useState, type ComponentProps } from "react";
import { EyeIcon, EyeSlashIcon } from "@phosphor-icons/react";
import { t as tr, useLocale } from "../../i18n";
export function SecretInput({
  type = "password",
  ...props
}: ComponentProps<"input">) {
  useLocale();
  const [shown, setShown] = useState(false);
  if (type !== "password") return <input {...props} type={type} />;
  return (
    <span
      className="ui-secret"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setShown(false);
      }}
    >
      <input {...props} type={shown ? "text" : "password"} />
      <button
        type="button"
        disabled={props.disabled}
        aria-label={tr(shown ? "ui.conceal" : "ui.reveal")}
        aria-pressed={shown}
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          setShown((v) => !v);
        }}
      >
        {shown ? <EyeSlashIcon size={16} /> : <EyeIcon size={16} />}
      </button>
    </span>
  );
}
