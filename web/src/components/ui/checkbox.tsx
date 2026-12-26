import type { ComponentProps } from "react";
import { CheckIcon } from "@phosphor-icons/react";

export function Checkbox({
  toggle,
  ...props
}: Omit<ComponentProps<"input">, "type"> & { toggle?: boolean }) {
  return (
    <span className={toggle ? "ui-switch" : "ui-check"}>
      <input {...props} type="checkbox" role={toggle ? "switch" : undefined} />
      <span aria-hidden="true">
        {!toggle && <CheckIcon weight="bold" size={12} />}
      </span>
    </span>
  );
}
