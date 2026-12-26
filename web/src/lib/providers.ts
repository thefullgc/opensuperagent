import type { ModelSelection } from "../api";
import { t as tr } from "../i18n";
export type ModelUse = ModelSelection & { label: string };

export function probeError(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  if (/HTTP (401|403)/.test(text)) return tr("model.authError");
  if (/HTTP 404/.test(text)) return tr("model.pathError");
  if (/HTTP 429/.test(text)) return tr("model.rateError");
  if (/fetch failed|timeout|timed out/i.test(text))
    return tr("model.networkError");
  if (
    /Invalid model list|Invalid JSON|not valid JSON|Unexpected token|empty probe/i.test(
      text,
    )
  )
    return tr("model.badResponse");
  if (/still in use|in use by/.test(text)) return tr("model.conflict");
  if (/Re-enter the API key/.test(text)) return tr("model.addressChanged");
  if (/Provider ID already exists/.test(text))
    return tr("ui.duplicateProvider");
  return text;
}
