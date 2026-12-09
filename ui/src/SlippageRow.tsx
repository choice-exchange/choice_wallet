import { useEffect, useRef, useState } from "react";

import { parseSlippage, SLIPPAGE_PRESETS, slippageText } from "./slippage";

/** Price protection as one row: the presets, then a field of one's own as the last segment.
 *  Typing there picks it; a preset picks itself. While what's typed isn't a value, `onBad`
 *  says so (what's sent would be the last good value, not what's on screen) and its problem
 *  shows under the row. */
export function SlippageRow({
  value,
  onChange,
  onBad,
  range,
  presets = SLIPPAGE_PRESETS,
}: {
  /** Basis points. */
  value: number;
  onChange: (bps: number) => void;
  onBad: (bad: boolean) => void;
  /** Bounds for a typed value: perps' unless given. */
  range?: { min: number; max: number };
  /** The values offered: perps' unless given. */
  presets?: readonly number[];
}) {
  const preset = presets.includes(value);
  const [custom, setCustom] = useState(!preset);
  const [text, setText] = useState(preset ? "" : String(value / 100));
  const typed = custom ? parseSlippage(text, range) : null;
  const bad = typed !== null && "problem" in typed;
  useEffect(() => onBad(bad), [bad]);
  // The value set before this typing began. Typing commits each good value on the way ("4" of
  // "45"), so closed while what's typed isn't a value, the edit is dropped and this comes back:
  // what's sent is never a keystroke on the way to something refused.
  const before = useRef(value);
  const latest = useRef({ bad, onChange, onBad });
  latest.current = { bad, onChange, onBad };
  useEffect(
    () => () => {
      const l = latest.current;
      if (l.bad) l.onChange(before.current);
      l.onBad(false);
    },
    [],
  );
  const field = useRef<HTMLInputElement>(null);
  return (
    <>
      <div className="segmented slippage-row" role="group" aria-label="Price protection">
        {presets.map((b) => (
          <button
            key={b}
            type="button"
            aria-pressed={!custom && value === b}
            onClick={() => {
              setCustom(false);
              setText("");
              onChange(b);
            }}
          >
            {slippageText(b)}
          </button>
        ))}
        <label className={custom ? "slippage-own on" : "slippage-own"}>
          <input
            ref={field}
            className="num"
            inputMode="decimal"
            autoComplete="off"
            placeholder="Custom"
            aria-label="Price protection of your own, percent"
            value={text}
            onFocus={() => {
              // Starts from what's set, ready to type over.
              if (!custom) {
                before.current = value;
                setCustom(true);
                setText(String(value / 100));
                requestAnimationFrame(() => field.current?.select());
              }
            }}
            onChange={(e) => {
              setText(e.target.value);
              const r = parseSlippage(e.target.value, range);
              if ("bps" in r) onChange(r.bps);
            }}
          />
          {custom && text && <span aria-hidden="true">%</span>}
        </label>
      </div>
      {typed && "problem" in typed && <span className="error">{typed.problem}</span>}
    </>
  );
}
