import { createContext, useContext } from "react";
export type Choice = {
  message: string;
  action: string;
  title?: string;
  danger?: boolean;
  cancel?: string;
};
export const ConfirmContext = createContext<
  ((choice: Choice) => Promise<boolean>) | null
>(null);
export function useConfirm() {
  const confirm = useContext(ConfirmContext);
  if (!confirm) throw new Error("A ConfirmProvider is required");
  return confirm;
}

export const MarkEdited = createContext<() => void>(() => {});
