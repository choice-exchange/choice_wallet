// A small menu from an icon button: the ⋮ on a row, the sort on Home's tokens. It opens under
// the button at its right edge; arrows move, and Escape, Tab or a click outside closes it.

import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

/** One choice. `danger`: it removes something, and says so in red. */
export function MenuItem({ selected, danger, onClick, children }: { selected?: boolean; danger?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" role="menuitem" tabIndex={-1} aria-selected={selected} className={danger ? "danger" : undefined} onClick={onClick}>
      {children}
    </button>
  );
}

/** An icon button that opens a menu under it, at its right edge. Arrows move; Escape, Tab or a
 *  click outside closes. */
export function IconMenu({ label, icon, on, children }: { label: string; icon: ReactNode; on?: boolean; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    (menu.current?.querySelector<HTMLElement>('[aria-selected="true"]') ?? menu.current?.querySelector<HTMLElement>("button"))?.focus();
    const away = (e: PointerEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);
  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Tab") return close();
    // Escape would otherwise close the extension's popup.
    if (e.key === "Escape") {
      e.preventDefault();
      return close();
    }
    const items = [...(menu.current?.querySelectorAll<HTMLElement>("button") ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const to = e.key === "ArrowDown" ? (at + 1) % items.length : e.key === "ArrowUp" ? (at - 1 + items.length) % items.length : null;
    if (to === null) return;
    e.preventDefault();
    items[to]?.focus();
  };
  return (
    <div className="dropdown" ref={root}>
      <button ref={button} type="button" className={`icon-btn tool-btn${on ? " on" : ""}`} aria-label={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        {icon}
      </button>
      {open && (
        <div ref={menu} className="dropdown-menu tool-menu" role="menu" aria-label={label} onKeyDown={onKey}>
          {children(close)}
        </div>
      )}
    </div>
  );
}

export function MoreIcon() {
  return (
    <svg width={18} height={18} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="12" cy="5.5" r="1.7" />
      <circle cx="12" cy="12" r="1.7" />
      <circle cx="12" cy="18.5" r="1.7" />
    </svg>
  );
}
