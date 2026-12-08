// A choice from a short list, drawn by the wallet rather than the system: a pill that opens a
// menu under it. Arrows, Home and End move; Enter or Space picks; Escape, Tab or a click
// outside closes.

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";

import { CheckIcon, ChevronDownIcon } from "./icons";

export function Dropdown<K extends string>({ label, value, options, onChange, quiet = false }: { label: string; value: K; options: readonly { key: K; label: string }[]; onChange: (key: K) => void; /** The label for screen readers only: the choice speaks for itself. */ quiet?: boolean }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const pill = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();

  useEffect(() => {
    if (!open) return;
    (menu.current?.querySelector<HTMLElement>('[aria-selected="true"]') ?? menu.current?.querySelector<HTMLElement>("button"))?.focus();
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  const close = () => {
    setOpen(false);
    pill.current?.focus();
  };
  const onMenuKey = (e: KeyboardEvent) => {
    if (e.key === "Tab") return close();
    // Escape would otherwise close the extension's popup.
    if (e.key === "Escape") {
      e.preventDefault();
      return close();
    }
    const items = [...(menu.current?.querySelectorAll<HTMLElement>("button") ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const to = e.key === "ArrowDown" ? (at + 1) % items.length : e.key === "ArrowUp" ? (at - 1 + items.length) % items.length : e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : null;
    if (to === null) return;
    e.preventDefault();
    items[to]?.focus();
  };

  return (
    <div className="dropdown" ref={root}>
      <button
        ref={pill}
        type="button"
        className="dropdown-pill"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => {
          if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
          e.preventDefault();
          setOpen(true);
        }}
      >
        <span className={quiet ? "visually-hidden" : "dropdown-label"}>{label}</span>
        <span>{options.find((o) => o.key === value)?.label}</span>
        <ChevronDownIcon size={14} />
      </button>
      {open && (
        <div ref={menu} id={id} className="dropdown-menu" role="listbox" aria-label={label} onKeyDown={onMenuKey}>
          {options.map((o) => (
            <button
              key={o.key}
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={o.key === value}
              onClick={() => {
                // Picking the current one changes nothing, not even a reversed order.
                if (o.key !== value) onChange(o.key);
                close();
              }}
            >
              {o.label}
              {o.key === value && <CheckIcon size={16} />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
