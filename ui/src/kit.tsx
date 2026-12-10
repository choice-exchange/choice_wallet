// Layout and small controls every screen uses.

import { cw20Address, evmAddress, formatShort, formatUnits, shortDenom } from "@choice-wallet/chain";
import { useEffect, useState, type InputHTMLAttributes, type ReactNode } from "react";

import { BackIcon, EyeIcon, EyeOffIcon, InfoIcon, WalletIcon, WarningIcon } from "./icons";
import type { Level } from "./protocol";

/** A screen: a top bar, a scrolling body, a foot holding its action, and the tab bar on
 *  the screens it belongs to. */
export function Screen({ top, children, foot, tabs, overlay }: { top?: ReactNode; children: ReactNode; foot?: ReactNode; tabs?: ReactNode; overlay?: ReactNode }) {
  return (
    <div className="app">
      <div className="topbar">{top}</div>
      <div className="body slide-in">{children}</div>
      {foot && <div className="foot">{foot}</div>}
      {tabs}
      {overlay}
    </div>
  );
}

/** A top bar with a back button and the screen's name. */
export function BackBar({ title, onBack }: { title: string; onBack: () => void }) {
  return (
    <>
      <button type="button" className="icon-btn" aria-label="Back" onClick={onBack} style={{ marginLeft: -8 }}>
        <BackIcon size={20} />
      </button>
      <span className="title">{title}</span>
    </>
  );
}

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  label,
}: {
  options: readonly (readonly [T, string])[];
  value: T;
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map(([v, text]) => (
        <button key={v} type="button" aria-pressed={v === value} onClick={() => onChange(v)}>
          {text}
        </button>
      ))}
    </div>
  );
}

/** Tabs within a screen, as a row of pills: which part of it shows below them. */
export function PillTabs<T extends string>({
  options,
  value,
  onChange,
  label,
}: {
  options: readonly (readonly [T, string])[];
  value: T;
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div className="pill-tabs" role="tablist" aria-label={label}>
      {options.map(([v, text]) => (
        <button key={v} type="button" role="tab" aria-selected={v === value} className={v === value ? "pill pill-gold" : "pill"} onClick={() => onChange(v)}>
          {text}
        </button>
      ))}
    </div>
  );
}

/** An on/off setting that takes effect at once. */
export function Switch({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <button type="button" role="switch" aria-checked={checked} className="switch-row" onClick={() => onChange(!checked)}>
      <span>{label}</span>
      <span className="switch" aria-hidden="true">
        <span />
      </span>
    </button>
  );
}

export function Callout({ level, children }: { level: Level; children: ReactNode }) {
  return (
    <div className={`callout ${level}`} role={level === "info" ? undefined : "alert"}>
      {level === "info" ? <InfoIcon size={16} /> : <WarningIcon size={16} />}
      <span>{children}</span>
    </div>
  );
}

/** Beside a token on the wallet's own list: a token anyone could have named the same way gets
 *  none, so the mark is what tells the real USDT from another "USDT". */
export function ListedCheck({ label = "On the wallet's list" }: { label?: string }) {
  return (
    <span className="listed-check" role="img" aria-label={label} title={label}>
      <svg width={14} height={14} viewBox="0 0 16 16" aria-hidden="true">
        <path d="M8 .8l1.9 1.4 2.3-.1.7 2.2 1.9 1.4-.7 2.3.7 2.3-1.9 1.4-.7 2.2-2.3-.1L8 15.2l-1.9-1.4-2.3.1-.7-2.2L1.2 10.3 1.9 8 1.2 5.7l1.9-1.4.7-2.2 2.3.1z" fill="currentColor" />
        <path d="m5.2 8.2 1.9 1.9 3.8-3.9" fill="none" stroke="#1a1400" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}

/** The line under a token's symbol: its name if the wallet lists it; otherwise where it
 *  lives (its denom, or "EVM" and its contract), since an unlisted symbol proves nothing. */
export function tokenSub(t: { denom: string; name: string; known: boolean }): string {
  if (t.known) return t.name;
  if (evmAddress(t.denom)) return `EVM · ${shortDenom(t.denom)}`;
  if (cw20Address(t.denom)) return `CW20 · ${shortDenom(t.denom)}`;
  return shortDenom(t.denom);
}

/** An amount for a list or beside a button, short: 46.48M, 77.94K, 21.5831, 0.007289. Cut,
 *  never rounded up, like every amount the wallet shows. */
export function compactAmount(amount: string, decimals: number): string {
  const whole = (formatUnits(amount, decimals).split(".")[0] ?? "0").replace(/^0+(?=\d)/, "");
  if (whole.length < 4) return formatShort(amount, decimals, whole === "0" ? 6 : 4);
  const unit = Math.min(Math.floor((whole.length - 1) / 3), UNITS.length - 1);
  const cut = whole.length - unit * 3;
  const head = whole.slice(0, cut).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = whole.slice(cut, cut + 2).replace(/0+$/, "");
  return `${head}${frac ? `.${frac}` : ""}${UNITS[unit]}`;
}
const UNITS = ["", "K", "M", "B", "T"];

/** An amount to read at a glance: thousands grouped, and fewer decimals the larger it is
 *  (152,863.79; 1,234.5678; 0.123456). Cut, never rounded up. */
export function readableAmount(amount: string, decimals: number): string {
  const whole = (formatUnits(amount, decimals).split(".")[0] ?? "0").replace(/^0+(?=\d)/, "");
  return grouped(formatShort(amount, decimals, whole.length >= 6 ? 2 : whole.length >= 4 ? 4 : 6));
}

/** A plain decimal with its thousands grouped: "152099.479174" → "152,099.479174". */
export function grouped(n: string): string {
  const [w = "0", f] = n.split(".");
  return `${w.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${f !== undefined ? `.${f}` : ""}`;
}

/** The install's safety words, when turned on in Settings, on the wallet's own screens: a page drawing a
 *  look-alike can't know it. */
export function Phrase({ phrase }: { phrase: string | undefined }) {
  if (!phrase) return null;
  return (
    <p className="meta phrase-line">
      Your safety words: <strong>{phrase}</strong>. If they're wrong or missing, this isn't Choice Wallet.
    </p>
  );
}

/** `inj1npvwllfr…re90dz`: enough of both ends to check by eye. */
export function shortAddress(a: string): string {
  return a.length > 20 ? `${a.slice(0, 10)}…${a.slice(-6)}` : a;
}

const USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

/** A profit or loss in dollars, signed: `+$1.20`, `-$0.40`, under a cent `<$0.01`. */
export function signedUsd(v: number): string {
  return Math.abs(v) < 0.01 ? "<$0.01" : `${v >= 0 ? "+" : "-"}${formatUsd(Math.abs(v))}`;
}

/** `$1,234.56`; a non-zero value under a cent shows as `<$0.01`. */
export function formatUsd(v: number): string {
  if (v > 0 && v < 0.01) return "<$0.01";
  return USD.format(v);
}

const PCT_DAY = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** A day's move as a fraction, shown: "+1.68%", "−11.52%", "0.00%". */
export function dayText(f: number): string {
  const n = PCT_DAY.format(Math.abs(f) * 100);
  return n === "0.00" ? "0.00%" : `${f > 0 ? "+" : "−"}${n}%`;
}

/** The colour class for `dayText(f)`. */
export function dayDir(f: number): "up" | "down" | "" {
  return PCT_DAY.format(Math.abs(f) * 100) === "0.00" ? "" : f > 0 ? "up" : "down";
}

const COMPACT_USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 2 });

/** `$1.23M`, for turnover. */
export function compactUsd(v: number): string {
  return COMPACT_USD.format(v);
}


/** A figure with more to it, such as the exact fee and the endpoint that checked it: its
 *  title on hover, and under it on a tap or a key press, so touch and keyboard see it too. */
export function Detailed({ children, more }: { children: ReactNode; more: readonly string[] }) {
  const [open, setOpen] = useState(false);
  const lines = more.filter(Boolean);
  if (lines.length === 0) return <span className="num">{children}</span>;
  return (
    <span className="num detailed">
      <button type="button" className="detailed-toggle" title={lines.join("\n")} aria-expanded={open} onClick={() => setOpen(!open)}>
        {children}
      </button>
      {open && lines.map((l) => (
        <span key={l} className="detailed-more">
          {l}
        </span>
      ))}
    </span>
  );
}
/** What you hold, beside an amount field: a little wallet in place of the word "Balance" (read
 *  out as the word) and the amount short (77.94K), no symbol (the field's token says it). The
 *  exact amount on hover. */
export function WalletAmount({ amount, decimals }: { amount: string | bigint; decimals: number }) {
  const a = amount.toString();
  return (
    <span className="held" title={formatUnits(a, decimals)}>
      <WalletIcon size={13} />
      <span className="visually-hidden">Balance </span>
      {compactAmount(a, decimals)}
    </span>
  );
}

/** Seconds until `at` (unix ms), counting down each second; 0 once it's passed or with none. */
export function useCountdown(at: number | null | undefined): number {
  const left = () => (at ? Math.max(0, Math.ceil((at - Date.now()) / 1000)) : 0);
  const [s, setS] = useState(left);
  useEffect(() => {
    setS(left());
    if (!at) return;
    const t = setInterval(() => {
      const n = left();
      setS(n);
      if (n === 0) clearInterval(t);
    }, 250);
    return () => clearInterval(t);
  }, [at]);
  return s;
}

/** A wait as a clock: "0:27", "14:05". */
export const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

/** A password field with an eye that shows what's typed. `shown` and `onShow` share one
 *  eye between a password and its repeat; without them the field keeps its own. */
export function PasswordInput({ shown, onShow, className = "input", ...rest }: Omit<InputHTMLAttributes<HTMLInputElement>, "type"> & { shown?: boolean; onShow?: (v: boolean) => void }) {
  const [own, setOwn] = useState(false);
  const show = shown ?? own;
  const eye = onShow !== undefined || shown === undefined;
  return (
    <span className="password-field">
      <input {...rest} className={className} type={show ? "text" : "password"} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
      {eye && (
        <button
          type="button"
          className="icon-btn password-eye"
          aria-label={show ? "Hide password" : "Show password"}
          aria-pressed={show}
          // Keeps the caret in the field.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => (onShow ? onShow(!show) : setOwn(!show))}
        >
          {show ? <EyeOffIcon size={18} /> : <EyeIcon size={18} />}
        </button>
      )}
    </span>
  );
}
