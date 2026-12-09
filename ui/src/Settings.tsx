// Settings, from the gear on Home: groups of rows. A switch or a choice takes effect at once,
// with nothing to save; anything longer opens its own screen, and coming back from one lands
// where the list was left. The servers' screen is ./Servers.tsx.

import { chainByKey } from "@choice-wallet/chain";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { useBackend } from "./backend";
import { BellIcon, BoltIcon, BookIcon, CheckIcon, ChevronRightIcon, ClockIcon, DollarIcon, ExpandIcon, GlobeIcon, KeyIcon, LifebuoyIcon, LockIcon, PanelIcon, PencilIcon, ServerIcon, ShieldIcon, TrashIcon, WalletIcon, WordsIcon } from "./icons";
import { BackBar, Screen, Segmented } from "./kit";
import type { Connection, NotifyMode, Settings, Status } from "./protocol";
import { useRequest } from "./request";
import { ChangePasswordView, ResetView, RevealView, type SecurityView } from "./Security";
import { ServersView } from "./Servers";
import { TURBO_FOREVER, turboLeft, turboOn, turboUntil, type TurboChoice } from "./turbo";

type Choice<T> = { key: T; label: string; sub?: string };

const LOCK_AFTER: readonly Choice<number>[] = [
  { key: 5, label: "5 minutes" },
  { key: 15, label: "15 minutes" },
  { key: 60, label: "1 hour" },
  { key: 240, label: "4 hours" },
];

const NOTIFY: readonly Choice<NotifyMode>[] = [
  { key: "active", label: "This account", sub: "Tokens in and out" },
  { key: "all", label: "All accounts", sub: "Your endpoint sees them together" },
  { key: "off", label: "Off" },
];

/** How near liquidation a perp position must come for an alert: a share of the mark price. */
const LIQ: readonly (readonly ["0" | "5" | "10" | "20", string])[] = [
  ["0", "Off"],
  ["5", "5%"],
  ["10", "10%"],
  ["20", "20%"],
];
const LIQ_SAYS: Record<number, string> = {
  0: "No liquidation checks.",
  5: "When the mark is within 5% of liquidation.",
  10: "Within 10% of liquidation, and again at 5%.",
  20: "Within 20% of liquidation, and again at 10%.",
};

/** Turbo: standing swap approvals, off or for a while (ui/src/turbo.ts). */
const TURBO: readonly (readonly [TurboChoice, string])[] = [
  ["off", "Off"],
  ["1d", "1 day"],
  ["7d", "7 days"],
  ["30d", "30 days"],
  ["forever", "No end"],
];

/** Turbo's state in a few words: off, its end date, or no end. */
function turboLabel(until: number): string {
  if (until === 0) return "Off";
  if (until >= TURBO_FOREVER) return "On";
  return `Until ${new Date(until * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
}

type Page = "servers" | "sites" | "notify" | "lock" | "turbo" | SecurityView;

/** How far down the list was when one of its screens was opened, for the way back. */
let left = 0;

export function SettingsView({
  status,
  onStatus,
  onRefresh,
  onLock,
  onApprovals,
  onContacts,
  onRescue,
  onBack,
}: {
  status: Status;
  onStatus: (s: Status) => void;
  /** Read the status again: what was saved is part of it. */
  onRefresh: () => void;
  onLock: () => void;
  /** Open Approvals and grants. */
  onApprovals: () => void;
  /** Open the address book. */
  onContacts: () => void;
  /** Open the rescue address. */
  onRescue: () => void;
  /** Back to where Settings was opened from. */
  onBack: () => void;
}) {
  const { run, error } = useRequest();
  const backend = useBackend();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [sites, setSites] = useState<Connection[] | null>(null);
  const [page, setPage] = useState<Page | null>(null);
  const list = useRef<HTMLDivElement>(null);
  // Saves go one after another, so the last tap is the one that stays.
  const saving = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    void backend.send({ type: "connections" }).then((r) => setSites(r.ok ? r.result : []));
    void run({ type: "settings" }).then((s) => s && setSettings(s));
  }, []);

  const body = () => list.current?.closest(".body");
  useLayoutEffect(() => {
    const b = body();
    if (b) b.scrollTop = left;
  }, [settings === null, page]);
  const keep = () => {
    left = body()?.scrollTop ?? 0;
  };
  const open = (p: Page) => {
    keep();
    setPage(p);
  };
  const away = (go: () => void) => () => {
    keep();
    go();
  };
  const close = () => setPage(null);
  /** Out of Settings, once what was tapped is kept, so Home reads it. */
  const leave = (go: () => void) => () => {
    left = 0;
    void saving.current.then(go);
  };

  /** Drawn at once, then kept; put back as the host has it if that fails. */
  function change(patch: Partial<Pick<Settings, "prices" | "autoLock" | "notify" | "liqAlert" | "safetyWords">>) {
    if (!settings) return;
    setSettings({ ...settings, ...patch });
    saving.current = saving.current.then(async () => {
      // No network: the host saves on the one in use now (this page may be older than it).
      if (await run({ type: "save_settings", ...patch })) {
        if (patch.safetyWords !== undefined) onRefresh();
        return;
      }
      const now = await backend.send({ type: "settings" }).catch(() => null);
      if (now?.ok) setSettings(now.result);
    });
  }

  const account = status.accounts[status.active];
  /** The chain picked on Home, whose servers the servers screen shows. */
  const picked = chainByKey(status.network, status.chain) ?? chainByKey(status.network, "injective")!;
  // The wallet of the account in use (the first, for a watched address).
  const wallet = status.wallets.find((w) => w.id === account?.wallet) ?? status.wallets[0];

  switch (page) {
    case "phrase":
    case "key":
      return <RevealView what={page} wallet={wallet} status={status} onBack={close} />;
    case "password":
      return (
        <ChangePasswordView
          onDone={(s) => {
            onStatus(s);
            close();
          }}
          onBack={close}
        />
      );
    case "reset":
      return <ResetView onRemoved={onStatus} onBack={close} />;
    case "servers":
      if (!settings) break;
      return (
        <ServersView
          picked={picked}
          settings={settings}
          onSaved={(s) => {
            setSettings(s);
            close();
          }}
          onStatus={(s) => {
            onStatus(s);
            close();
          }}
          onBack={close}
        />
      );
    case "sites":
      return (
        <SitesView
          sites={sites ?? []}
          onDisconnect={(origin) => void run({ type: "disconnect", origin }).then((r) => r && setSites(r))}
          error={error}
          onBack={close}
        />
      );
    case "notify":
      if (!settings) break;
      return (
        <Screen top={<BackBar title="Notifications" onBack={close} />}>
          <section className="setting-section">
            <h2 className="eyebrow">Watch</h2>
            <Choices label="Watch" choices={NOTIFY} value={settings.notify} onPick={(notify) => change({ notify })} />
            <p className="meta setting-note">Checked each minute on your own endpoints, even while locked.</p>
          </section>
          <section className="setting-section">
            <h2 className="eyebrow">Liquidation alerts</h2>
            {settings.notify === "off" ? (
              <p className="meta setting-note">Turn on Watch for alerts when a perp position nears liquidation.</p>
            ) : (
              <>
                <Segmented label="Liquidation alerts" options={LIQ} value={String(settings.liqAlert) as (typeof LIQ)[number][0]} onChange={(v) => change({ liqAlert: Number(v) })} />
                <p className="meta setting-note">{LIQ_SAYS[settings.liqAlert] ?? ""} Checked every 2 minutes.{settings.liqAlert > 0 ? " Liquidations are found through Injective's indexer, which sees the accounts watched." : ""}</p>
              </>
            )}
          </section>
        </Screen>
      );
    case "turbo": {
      if (!settings) break;
      const now = Math.floor(Date.now() / 1000);
      const on = turboOn(settings.turbo, now);
      const picked: TurboChoice = !on ? "off" : settings.turbo >= TURBO_FOREVER ? "forever" : turboLeft(settings.turbo, now);
      return (
        <Screen top={<BackBar title="Turbo" onBack={close} />}>
          <p className="lead">Approve a token once, then swap it again in one step.</p>
          <Segmented
            label="Turbo"
            options={TURBO}
            value={picked}
            onChange={(turbo) => {
              setSettings({ ...settings, turbo: turboUntil(turbo, now) });
              saving.current = saving.current.then(async () => {
                const r = await run({ type: "save_settings", turbo });
                if (r) setSettings(r);
              });
            }}
          />
          <p className="meta setting-note">
            {!on ? "Off: each swap approves exactly what it spends." : settings.turbo >= TURBO_FOREVER ? "On, with no end date." : `On until ${new Date(settings.turbo * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}.`}
          </p>
          <div className="setting-group turbo-terms">
            <p>Each token&apos;s first swap approves all of it to Permit2, with no end, and lets Choice&apos;s swap contracts take it through Permit2 until Turbo ends.</p>
            <p>Until you revoke it, a bug in Permit2 or those contracts could reach that token, and so could a Permit2 permit you sign later.</p>
            <p>
              Turning it off stops new approvals. Revoke the ones given in{" "}
              <button type="button" className="link" onClick={away(onApprovals)}>
                Approvals
              </button>
              .
            </p>
          </div>
        </Screen>
      );
    }
    case "lock":
      if (!settings) break;
      return (
        <ChoiceView
          title="Auto-lock"
          lead="Lock the wallet after this long without use."
          choices={LOCK_AFTER}
          value={settings.autoLock}
          onPick={(autoLock) => {
            change({ autoLock });
            close();
          }}
          onBack={close}
        />
      );
  }

  return (
    <Screen
      top={
        <>
          <BackBar title="Settings" onBack={leave(onBack)} />
          <button type="button" className="pill lock-pill" onClick={leave(onLock)}>
            <LockIcon size={14} /> Lock now
          </button>
        </>
      }
    >
      {/* Shown once the saved settings are read, so nothing chosen before then is put back. */}
      {!settings ? (
        error ? <p className="error">{error}</p> : [208, 138, 276].map((h) => <div key={h} className="skeleton" style={{ height: h }} />)
      ) : (
        <div className="settings" ref={list}>
          {error && <p className="error">{error}</p>}
          <Group title="General">
            <SwitchRow icon={<DollarIcon />} label="Show USD values" checked={settings.prices} onChange={(prices) => change({ prices })} />
            <LinkRow icon={<BellIcon />} label="Notifications" value={NOTIFY.find((n) => n.key === settings.notify)?.label} onClick={() => open("notify")} />
          </Group>
          {backend.openView && backend.view !== undefined && (
            <Group title="View">
              {backend.view !== "tab" && <LinkRow icon={<ExpandIcon />} label="Open in tab" onClick={() => backend.openView?.("tab")} />}
              {backend.view !== "panel" && <LinkRow icon={<PanelIcon />} label="Open in side panel" onClick={() => backend.openView?.("panel")} />}
            </Group>
          )}
          <Group title="Connections">
            <LinkRow icon={<GlobeIcon />} label="Connected sites" value={sites ? (sites.length === 0 ? "None" : String(sites.length)) : ""} onClick={() => open("sites")} />
            <LinkRow icon={<BookIcon />} label="Address book" onClick={away(onContacts)} />
          </Group>
          <Group title="Security">
            <LinkRow icon={<BoltIcon />} label="Turbo" sub="Approve a token once for swaps" value={turboLabel(settings.turbo)} onClick={() => open("turbo")} />
            <LinkRow icon={<ClockIcon />} label="Auto-lock" value={LOCK_AFTER.find((l) => l.key === settings.autoLock)?.label} onClick={() => open("lock")} />
            <LinkRow icon={<PencilIcon />} label="Change password" onClick={() => open("password")} />
            <LinkRow icon={<ShieldIcon />} label="Approvals and grants" sub="Who can spend your tokens" onClick={away(onApprovals)} />
            <LinkRow icon={<LifebuoyIcon />} label="Rescue address" sub="If this key is lost or stolen" onClick={away(onRescue)} />
            <SwitchRow
              icon={<WordsIcon />}
              label="Show safety words"
              sub="Proof it's the real wallet"
              checked={settings.safetyWords}
              onChange={(safetyWords) => change({ safetyWords })}
            >
              {settings.safetyWords && (
                <div className="safety">
                  <strong>{settings.words}</strong>
                  <span>Only the real wallet knows these words. It shows them when you unlock or approve: if they&apos;re wrong or missing, the window is a fake. They aren&apos;t your recovery phrase.</span>
                </div>
              )}
            </SwitchRow>
          </Group>
          {wallet && wallet.type !== "ledger" && (
            <Group title="Backup">
              <LinkRow
                icon={wallet.type === "mnemonic" ? <WalletIcon /> : <KeyIcon />}
                label={wallet.type === "mnemonic" ? "Recovery phrase" : "Private key"}
                value={wallet.name}
                onClick={() => open("phrase")}
              />
              {wallet.type === "mnemonic" && account?.wallet === wallet.id && account.account.derivation === "default" && (
                <LinkRow icon={<KeyIcon />} label="Private key" value={account.name} onClick={() => open("key")} />
              )}
            </Group>
          )}
          <Group title="Advanced">
            <LinkRow icon={<ServerIcon />} label="Network servers" value={picked.name} onClick={() => open("servers")} />
            <LinkRow icon={<TrashIcon />} label="Reset Choice Wallet" danger onClick={() => open("reset")} />
          </Group>
          <p className="footnote">Choice Wallet 0.1.0. Pre-alpha. Not for real funds.</p>
        </div>
      )}
    </Screen>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="setting-section" aria-label={title}>
      <h2 className="eyebrow">{title}</h2>
      <div className="setting-group">{children}</div>
    </section>
  );
}

function RowText({ label, sub }: { label: string; sub?: string | undefined }) {
  return (
    <span className="setting-text">
      <span className="setting-label">{label}</span>
      {sub && <span className="setting-sub">{sub}</span>}
    </span>
  );
}

/** A row that opens a screen, with what is set there now. */
function LinkRow({ icon, label, sub, value, danger, onClick }: { icon: ReactNode; label: string; sub?: string; value?: string | undefined; danger?: boolean; onClick: () => void }) {
  return (
    <button type="button" className={danger ? "setting danger" : "setting"} onClick={onClick}>
      <span className="setting-icon">{icon}</span>
      <RowText label={label} sub={sub} />
      {value && <span className="setting-value">{value}</span>}
      <ChevronRightIcon size={16} className="setting-go" />
    </button>
  );
}

/** A row that is on or off, with more under it, if any. */
function SwitchRow({ icon, label, sub, checked, onChange, children }: { icon: ReactNode; label: string; sub?: string; checked: boolean; onChange: (v: boolean) => void; children?: ReactNode }) {
  return (
    <div className="setting-item">
      <button type="button" role="switch" aria-checked={checked} className="setting" onClick={() => onChange(!checked)}>
        <span className="setting-icon">{icon}</span>
        <RowText label={label} sub={sub} />
        <span className="switch" aria-hidden="true">
          <span />
        </span>
      </button>
      {children}
    </div>
  );
}

/** One of a few, each with what it means, as rows with a check. */
function Choices<T extends string | number>({ label, choices, value, onPick }: { label: string; choices: readonly Choice<T>[]; value: T; onPick: (v: T) => void }) {
  return (
    <div className="setting-group" role="radiogroup" aria-label={label}>
      {choices.map((c) => (
        <button key={c.key} type="button" role="radio" aria-checked={c.key === value} className="setting choice" onClick={() => onPick(c.key)}>
          <RowText label={c.label} sub={c.sub} />
          {c.key === value && <CheckIcon size={18} />}
        </button>
      ))}
    </div>
  );
}

/** A screen of one choice. Picking one goes back. */
function ChoiceView<T extends string | number>({ title, lead, choices, value, onPick, onBack }: { title: string; lead?: string; choices: readonly Choice<T>[]; value: T; onPick: (v: T) => void; onBack: () => void }) {
  return (
    <Screen top={<BackBar title={title} onBack={onBack} />}>
      {lead && <p className="lead">{lead}</p>}
      <Choices label={title} choices={choices} value={value} onPick={onPick} />
    </Screen>
  );
}

/** The sites allowed to see the account, each with its way out. */
function SitesView({ sites, onDisconnect, error, onBack }: { sites: Connection[]; onDisconnect: (origin: string) => void; error: string | null; onBack: () => void }) {
  return (
    <Screen top={<BackBar title="Connected sites" onBack={onBack} />}>
      {error && <p className="error">{error}</p>}
      {sites.length === 0 ? (
        <div className="empty-sites">
          <span className="setting-icon">
            <GlobeIcon size={22} />
          </span>
          <strong>No connected sites</strong>
          <span>When a site asks to connect, you&apos;ll see it in a window of its own.</span>
        </div>
      ) : (
        <div className="setting-group">
          {sites.map((c) => (
            <div className="setting" key={c.origin}>
              <span className="setting-icon">
                <GlobeIcon />
              </span>
              {/* Whole, wrapped if it must: a cut-off address can pass for another site's. */}
              <span className="setting-text site-name">{c.origin.replace(/^https:\/\//, "")}</span>
              <button type="button" className="pill" aria-label={`Disconnect ${c.origin}`} onClick={() => onDisconnect(c.origin)}>
                Disconnect
              </button>
            </div>
          ))}
        </div>
      )}
    </Screen>
  );
}
