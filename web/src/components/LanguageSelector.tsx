import { Select } from "@/components/ui/select";
import {
  t as tr,
  useLanguagePreference,
  type LanguagePreference,
} from "../i18n";
export function LanguageSelector() {
  const { preference, setPreference } = useLanguagePreference();
  return (
    <label className="language-selector">
      <span>
        <b>{tr("lang.label")}</b>
        <small>{tr("ui.local")}</small>
      </span>
      <Select
        aria-label={tr("lang.label")}
        value={preference}
        onValueChange={(next) => setPreference(next as LanguagePreference)}
        options={[
          { value: "auto", label: tr("lang.auto") },
          { value: "zh", label: "中文" },
          { value: "en", label: "English" },
        ]}
      />
    </label>
  );
}
