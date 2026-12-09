// A sheet over the screen it's opened on: a title, a close button, and what it holds.
// Escape, the close button or a tap outside closes it. It is drawn into the app's frame, not
// where it's opened: inside a scrolled list it would cover the list's top, off screen.

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { CloseIcon } from "./icons";

export function PanelSheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const sheet = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLSpanElement>(null);
  const [frame, setFrame] = useState<Element | null>(null);
  useLayoutEffect(() => setFrame(anchor.current?.closest(".app") ?? anchor.current?.parentElement ?? null), []);
  useEffect(() => {
    if (!frame) return;
    sheet.current?.focus({ preventScroll: true });
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Escape would otherwise close the extension's popup.
      e.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [frame]);
  const body = (
    <div className="sheet-backdrop" onClick={onClose}>
      <div ref={sheet} className="sheet panel-sheet" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head">
          <span className="title">{title}</span>
          <button type="button" className="icon-btn sheet-close" aria-label="Close" onClick={onClose}>
            <CloseIcon size={18} />
          </button>
        </div>
        <div className="panel-sheet-body">{children}</div>
      </div>
    </div>
  );
  return (
    <>
      <span ref={anchor} hidden />
      {frame && createPortal(body, frame)}
    </>
  );
}
