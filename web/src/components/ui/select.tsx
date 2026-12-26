import { MarkEdited } from "./form-context";
import {
  useContext,
  useId,
  useRef,
  useState,
  useEffect,
  type KeyboardEvent,
} from "react";
import { Popover } from "radix-ui";
import {
  CaretDownIcon,
  CheckIcon,
  MagnifyingGlassIcon,
} from "@phosphor-icons/react";
import { t as tr, useLocale } from "../../i18n";

type Option = {
  value: string | number;
  label: string;
  group?: string;
  disabled?: boolean;
};
type Props = {
  value?: string | number;
  defaultValue?: string | number;
  options: (string | Option)[];
  onValueChange: (value: string) => void;
  disabled?: boolean;
  id?: string;
  "aria-label"?: string;
  placeholder?: string;
  editable?: boolean;
};

/** Select a fixed value or, for model identifiers, allow arbitrary text. */
export function Select({
  value,
  defaultValue,
  options,
  onValueChange,
  disabled,
  id,
  placeholder,
  editable,
  "aria-label": label,
}: Props) {
  useLocale();
  const changed = useContext(MarkEdited);
  const [internal, setInternal] = useState(defaultValue);
  const selected = String(value ?? internal ?? "");
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(-1);
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLSpanElement>(null);
  const items: Option[] = options.map((o) =>
    typeof o === "string" ? { value: o, label: o } : o,
  );
  const current = items.find((o) => String(o.value) === selected);
  const search = !editable && items.length > 7;
  const filter = query.toLocaleLowerCase().trim();
  const matches = (needle: string) =>
    needle
      ? items.filter((o) =>
          [o.label, o.value, o.group]
            .join(" ")
            .toLocaleLowerCase()
            .includes(needle),
        )
      : items;
  const visible = matches(filter);
  const active = visible[cursor] && !visible[cursor].disabled ? cursor : -1;
  const optionId = active < 0 ? undefined : listId + "-" + active;
  useEffect(() => {
    if (open && optionId)
      document.getElementById(optionId)?.scrollIntoView({ block: "nearest" });
  }, [open, optionId]);
  function toggle(next: boolean) {
    setOpen(next && !disabled);
    setQuery("");
    setCursor(items.findIndex((o) => o === current && !o.disabled));
  }
  function commit(next: string) {
    if (selected !== next) changed();
    setInternal(next);
    onValueChange(next);
  }
  function choose(o: Option) {
    if (o.disabled) return;
    commit(String(o.value));
    toggle(false);
    if (editable) input.current?.focus();
  }
  function keys(e: KeyboardEvent) {
    if (e.nativeEvent.isComposing) return;
    const key = e.key;
    if (!open) {
      if (key === "ArrowDown" || key === "ArrowUp") {
        e.preventDefault();
        toggle(true);
      }
      return;
    }
    if (key === "Enter" || (!editable && !search && key === " ")) {
      e.preventDefault();
      if (active >= 0) choose(visible[active]);
      else if (editable) toggle(false);
      return;
    }
    if (key === "Tab") {
      toggle(false);
      return;
    }
    if (key === "Escape") return;
    const direction = key === "ArrowDown" ? 1 : key === "ArrowUp" ? -1 : 0;
    if (direction) {
      e.preventDefault();
      let i = active < 0 && direction === -1 ? visible.length : active;
      do {
        i += direction;
      } while (visible[i]?.disabled);
      if (visible[i]) setCursor(i);
    } else if (!editable && !search) {
      if (key === "Home" || key === "End") {
        e.preventDefault();
        setCursor(
          key === "Home"
            ? visible.findIndex((o) => !o.disabled)
            : visible.findLastIndex((o) => !o.disabled),
        );
      } else if (key.length === 1 && !e.metaKey && !e.ctrlKey) {
        const i = visible.findIndex(
          (o) =>
            !o.disabled && o.label.toLowerCase().startsWith(key.toLowerCase()),
        );
        if (i >= 0) setCursor(i);
      }
    }
  }
  const listProps = {
    "aria-controls": open ? listId : undefined,
    "aria-activedescendant": open ? optionId : undefined,
  };
  return (
    <Popover.Root open={open} onOpenChange={toggle}>
      {editable ? (
        <Popover.Anchor asChild>
          <span ref={anchor} className="ui-combo">
            <input
              ref={input}
              id={id}
              role="combobox"
              aria-expanded={open}
              aria-autocomplete="list"
              {...listProps}
              autoComplete="off"
              value={selected}
              aria-label={label}
              disabled={disabled}
              placeholder={placeholder}
              onKeyDown={keys}
              onClick={() => toggle(true)}
              onChange={(e) => {
                const next = e.target.value;
                commit(next);
                setOpen(true);
                setQuery(next);
                setCursor(-1);
              }}
            />
            <button
              type="button"
              tabIndex={-1}
              disabled={disabled}
              aria-label={tr("ui.options")}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                input.current?.focus();
                toggle(!open);
              }}
            >
              <CaretDownIcon size={14} />
            </button>
          </span>
        </Popover.Anchor>
      ) : (
        <Popover.Trigger asChild>
          <button
            type="button"
            role="combobox"
            aria-haspopup="listbox"
            aria-expanded={open}
            aria-label={label}
            id={id}
            disabled={disabled}
            className="ui-select"
            aria-controls={open ? listId : undefined}
            onKeyDown={keys}
          >
            <span>
              {current?.label ?? (selected || placeholder || tr("ui.choose"))}
            </span>
            <CaretDownIcon size={14} />
          </button>
        </Popover.Trigger>
      )}
      <Popover.Portal>
        <Popover.Content
          className="ui-menu"
          align="start"
          sideOffset={5}
          collisionPadding={12}
          role="presentation"
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            if (!editable)
              (search ? input : menu).current?.focus({ preventScroll: true });
            if (optionId)
              document
                .getElementById(optionId)
                ?.scrollIntoView({ block: "nearest" });
          }}
          onInteractOutside={(e) => {
            if (anchor.current?.contains(e.target as Node)) e.preventDefault();
          }}
          onCloseAutoFocus={(e) => {
            if (editable) e.preventDefault();
          }}
          onKeyDown={keys}
        >
          {search && (
            <div className="ui-menu-search">
              <MagnifyingGlassIcon size={15} />
              <input
                ref={input}
                type="text"
                role="combobox"
                aria-expanded
                aria-autocomplete="list"
                {...listProps}
                aria-label={tr("ui.search")}
                placeholder={tr("ui.search")}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setCursor(
                    matches(
                      e.target.value.toLocaleLowerCase().trim(),
                    ).findIndex((o) => !o.disabled),
                  );
                }}
              />
            </div>
          )}
          <div
            id={listId}
            ref={menu}
            className="ui-options"
            role="listbox"
            aria-label={label ?? tr("ui.options")}
            tabIndex={-1}
            aria-activedescendant={optionId}
          >
            {!visible.length && (
              <div role="status" className="ui-no-match">
                {tr(editable ? "ui.custom" : "ui.noMatch")}
              </div>
            )}
            {visible.map((o, i) => (
              <div key={String(o.value)} role="presentation">
                {o.group && visible[i - 1]?.group !== o.group && (
                  <div className="ui-opt-group">{o.group}</div>
                )}
                <div
                  id={listId + "-" + i}
                  role="option"
                  aria-selected={o === current}
                  aria-disabled={o.disabled}
                  data-active={active === i}
                  className="ui-option"
                  onPointerMove={(e) => {
                    if (!o.disabled && e.pointerType === "mouse") setCursor(i);
                  }}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => choose(o)}
                >
                  <span>{o.label}</span>
                  {o === current && <CheckIcon weight="bold" size={15} />}
                </div>
              </div>
            ))}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
