// Getting in: create or import a wallet, set its password, unlock it. The unlocked wallet
// is `Wallet`.

import { useEffect, useRef, useState, type FormEvent } from "react";

import mark from "./assets/choice-mark.svg";
import { useBackend } from "./backend";
import { CheckIcon, EyeIcon, EyeOffIcon, GlobeIcon, LockIcon, SwapIcon, WarningIcon } from "./icons";
import { BackBar, Callout, clock, PasswordInput, Phrase, Screen, Segmented, useCountdown } from "./kit";
import type { NewSecret, Reply, Result, Status, UiRequest } from "./protocol";
import { prune } from "./tradingAccounts";
import { forgetTxNotes } from "./txNotes";
import { Wallet } from "./Wallet";

const UNREACHABLE = "The wallet didn't answer. Try again.";
const FOOTNOTE = "Pre-alpha. Not for real funds.";

type View =
  | { name: "loading" }
  | { name: "welcome" }
  | { name: "backup"; phrase: string }
  | { name: "confirm"; phrase: string }
  /** `value`: what was entered, when coming back to fix it. */
  | { name: "import"; what: "mnemonic" | "private_key"; value?: string }
  | { name: "password"; secret: NewSecret; created: boolean }
  | { name: "unlock"; phrase: string }
  | { name: "forgot"; phrase: string }
  /** Just made or restored: what to know before going in. */
  | { name: "done"; status: Status; created: boolean }
  | { name: "home"; status: Status };

const MIN_PASSWORD = 8;

export function App() {
  const backend = useBackend();
  const [view, setView] = useState<View>({ name: "loading" });
  /** The screen as of the last move. React draws it, and runs effects' cleanups, only later:
   *  a reply landing in between must already see it. */
  const at = useRef<View["name"]>("loading");
  const [error, setError] = useState<string | null>(null);
  /** When a refused password may be tried again (unix ms), if the host said. */
  const [retryAt, setRetryAt] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  function move(v: View) {
    at.current = v.name;
    setView(v);
  }
  function show(s: Status) {
    setError(null);
    // The page's own records (each account's trading account, what the wallet sent) go with
    // the accounts.
    if (!s.hasWallet) {
      prune(null);
      forgetTxNotes();
    } else if (s.unlocked) prune(new Set(s.accounts.map((a) => a.addresses["cosmos:injective-1"] ?? "")));
    move(s.unlocked ? { name: "home", status: s } : s.hasWallet ? { name: "unlock", phrase: s.phrase } : { name: "welcome" });
  }
  function go(v: View) {
    setError(null);
    move(v);
  }

  async function run<R extends UiRequest>(req: R, then: (reply: Reply<R>) => void, failed?: (code: string) => string | void) {
    setError(null);
    setBusy(true);
    let r: Result<Reply<R>>;
    try {
      r = await backend.send(req);
    } catch {
      setError(UNREACHABLE);
      return;
    } finally {
      setBusy(false);
    }
    if (r.ok) then(r.result);
    else {
      const said = failed?.(r.error.code);
      setRetryAt(r.error.retry_at ?? null);
      setError(said ? said : r.error.code === "wrong_password" && !r.error.retry_at ? "Wrong password." : r.error.message);
    }
  }

  useEffect(() => {
    void run({ type: "status" }, show);
  }, []);

  // A lock (auto-lock, or another page) or a reset sends an open wallet page back to the
  // unlock screen, and whatever it showed, a revealed phrase or key included, goes with it.
  // Unlocked from another page, it comes back.
  const watching = view.name === "home" || view.name === "unlock" || view.name === "forgot" || view.name === "done" ? view.name : null;
  useEffect(() => {
    if (!watching) return;
    // A reply that lands after this page moved on (an erase here also refreshes every page)
    // mustn't take it off the screen it went to.
    let live = true;
    const stop = backend.onRefresh?.(() => {
      backend.send({ type: "status", poll: true }).then(
        (r) => {
          if (live && at.current === watching && r.ok && (r.result.unlocked !== (watching === "home" || watching === "done") || !r.result.hasWallet)) show(r.result);
        },
        () => {},
      );
    });
    return () => {
      live = false;
      stop?.();
    };
  }, [watching]);

  const err = error && <p className="error">{error}</p>;

  switch (view.name) {
    case "loading":
      return <Screen>{null}</Screen>;
    case "welcome":
      return (
        <Screen
          foot={
            <>
              {err}
              <button
                className="btn btn-gold"
                disabled={busy}
                onClick={() => void run({ type: "generate", words: 12 }, (r) => go({ name: "backup", phrase: r.phrase }))}
              >
                Create a new wallet
              </button>
              <button className="btn" onClick={() => go({ name: "import", what: "mnemonic" })}>
                I already have a wallet
              </button>
              <p className="footnote">{FOOTNOTE}</p>
            </>
          }
        >
          <div className="welcome">
            <span className="logo-glow">
              <img className="logo" src={mark} alt="" />
            </span>
            <h1 className="page-title">Welcome to Choice</h1>
            <p className="lead">Your crypto, all in one place.</p>
            <ul className="perks">
              <li>
                <SwapIcon size={18} /> Send, swap and stake in a few taps
              </li>
              <li>
                <GlobeIcon size={18} /> Injective, Solana, Base and more
              </li>
              <li>
                <LockIcon size={18} /> Only you hold the keys
              </li>
            </ul>
          </div>
        </Screen>
      );
    case "backup":
      return <Backup phrase={view.phrase} onNext={() => go({ name: "confirm", phrase: view.phrase })} onBack={() => go({ name: "welcome" })} />;
    case "confirm":
      return (
        <Confirm
          phrase={view.phrase}
          onDone={() => go({ name: "password", secret: { mnemonic: view.phrase }, created: true })}
          onBack={() => go({ name: "backup", phrase: view.phrase })}
        />
      );
    case "import":
      return (
        <Import
          key={view.what}
          what={view.what}
          {...(view.value ? { initial: view.value } : {})}
          error={error}
          onWhat={(what) => go({ name: "import", what })}
          onNext={(secret) => go({ name: "password", secret, created: false })}
          onBack={() => go({ name: "welcome" })}
        />
      );
    case "password":
      return (
        <SetPassword
          created={view.created}
          busy={busy}
          error={error}
          // Back is the step before: a created phrase's check (the phrase kept), or the import.
          onBack={() =>
            go(
              view.created && "mnemonic" in view.secret
                ? { name: "confirm", phrase: view.secret.mnemonic }
                : entered(view.secret),
            )
          }
          onSubmit={(password) =>
            void run(
              { type: "create", secret: view.secret, password, imported: !view.created },
              (status) => go({ name: "done", status, created: view.created }),
              // Only the vault knows a phrase's checksum: a wrong one goes back to be fixed.
              (code) => {
                if (view.created || code !== BAD_SECRET) return;
                move(entered(view.secret));
                return "mnemonic" in view.secret ? "That phrase doesn't work. Check the spelling and the order of your words." : "That key doesn't work. Check that you copied all of it.";
              },
            )
          }
        />
      );
    case "done":
      return <Done status={view.status} created={view.created} onOpen={() => show(view.status)} />;
    case "unlock":
      return <Unlock busy={busy} error={error} retryAt={retryAt} phrase={view.phrase} onForgot={() => go({ name: "forgot", phrase: view.phrase })} onSubmit={(password) => void run({ type: "unlock", password }, show)} />;
    case "forgot":
      return (
        <Forgot
          busy={busy}
          error={error}
          onBack={() => go({ name: "unlock", phrase: view.phrase })}
          onErase={() => void run({ type: "forgot_password", confirm: ERASE }, () => go({ name: "import", what: "mnemonic" }))}
        />
      );
    case "home":
      return (
        <Wallet
          status={view.status}
          onLock={() => void run({ type: "lock" }, show)}
          onStatus={(s?: Status) => (s ? show(s) : void run({ type: "status" }, show))}
        />
      );
  }
}

/** The vault's word for a phrase or key that isn't one. */
const BAD_SECRET = "keystore";

/** The import screen again, with what was entered. */
const entered = (secret: NewSecret): View =>
  "mnemonic" in secret ? { name: "import", what: "mnemonic", value: secret.mnemonic } : { name: "import", what: "private_key", value: secret.private_key };

/** How far along: a bar for each step. */
function Steps({ at, of }: { at: number; of: number }) {
  return (
    <div className="step-bar" role="img" aria-label={`Step ${at} of ${of}`}>
      {Array.from({ length: of }, (_, i) => (
        <span key={i} className={i < at ? "on" : ""} />
      ))}
    </div>
  );
}

/** A new recovery phrase, to write down. The words aren't drawn until asked for, so nobody
 *  beside the user sees them before they're ready. */
export function Backup({ phrase, title = "New wallet", steps = 3, onNext, onBack }: { phrase: string; title?: string; steps?: number; onNext: () => void; onBack: () => void }) {
  const [shown, setShown] = useState(false);
  return (
    <Screen
      top={<BackBar title={title} onBack={onBack} />}
      foot={
        shown ? (
          <button key="next" className="btn btn-gold" onClick={onNext}>
            I wrote them down
          </button>
        ) : (
          <button key="show" className="btn btn-gold" onClick={() => setShown(true)}>
            <EyeIcon size={18} /> Show my words
          </button>
        )
      }
    >
      <Steps at={1} of={steps} />
      <h1 className="page-title">{shown ? "Write these down" : "Save your recovery phrase"}</h1>
      {shown ? (
        <>
          <p className="lead">In order, on paper. Keep it somewhere safe.</p>
          <div className="surface">
            <ol className="words">
              {phrase.split(" ").map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ol>
          </div>
          <Callout level="amber">Anyone with these words can take your funds.</Callout>
        </>
      ) : (
        <>
          <p className="lead">Next you&apos;ll see {phrase.split(" ").length} words. They&apos;re the only way to get your wallet back if you lose this device or forget your password.</p>
          <ul className="tips">
            <li>
              <CheckIcon size={18} />
              <span>Grab a pen and paper</span>
            </li>
            <li>
              <EyeOffIcon size={18} />
              <span>Make sure nobody can see your screen</span>
            </li>
            <li>
              <LockIcon size={18} />
              <span>Never share them. Choice will never ask for them, and nobody can recover them for you</span>
            </li>
          </ul>
        </>
      )}
    </Screen>
  );
}

/** A random number below `n`. */
function below(n: number): number {
  const rnd = new Uint32Array(1);
  crypto.getRandomValues(rnd);
  return (rnd[0] ?? 0) % n;
}

/** Three of the words, each beside two others from the phrase, for `Confirm` to ask. */
function drawQuestions(words: string[]): { i: number; options: string[] }[] {
  const idx = new Set<number>();
  while (idx.size < 3) idx.add(below(words.length));
  return [...idx]
    .sort((a, b) => a - b)
    .map((i) => {
      const others = [...new Set(words)].filter((w) => w !== words[i]);
      const options = [words[i]!];
      while (options.length < 3 && others.length > 0) options.push(...others.splice(below(others.length), 1));
      // Shuffled, so the right one isn't always first.
      for (let k = options.length - 1; k > 0; k--) {
        const j = below(k + 1);
        [options[k], options[j]] = [options[j]!, options[k]!];
      }
      return { i, options };
    });
}

/** Three of the words to pick out, each beside two others from the phrase, so a phrase that
 *  wasn't written down is noticed before the wallet is used. Nothing says which pick is right
 *  until Continue, and a slip draws three new questions: tapping until something turns green
 *  doesn't get through. */
export function Confirm({
  phrase,
  title = "New wallet",
  steps = 3,
  busy = false,
  error = null,
  onDone,
  onBack,
}: {
  phrase: string;
  title?: string;
  steps?: number;
  busy?: boolean;
  error?: string | null;
  onDone: () => void;
  onBack: () => void;
}) {
  const words = phrase.split(" ");
  const [asked, setAsked] = useState(() => drawQuestions(words));
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [missed, setMissed] = useState(false);
  const answered = asked.every(({ i }) => answers[i] !== undefined);
  const check = () => {
    if (asked.every(({ i }) => answers[i] === words[i])) return onDone();
    setAsked(drawQuestions(words));
    setAnswers({});
    setMissed(true);
  };
  return (
    <Screen
      top={<BackBar title={title} onBack={onBack} />}
      foot={
        <>
          {error && <p className="error">{error}</p>}
          <button className="btn btn-gold" disabled={!answered || busy} onClick={check}>
            {busy ? "Adding…" : "Continue"}
          </button>
          <button className="btn btn-quiet" onClick={onBack}>
            Show the words again
          </button>
        </>
      }
    >
      <Steps at={2} of={steps} />
      <h1 className="page-title">Quick check</h1>
      <p className="lead">Look at your paper and tap the right word.</p>
      {asked.map(({ i, options }) => (
        <div key={i} className="field" role="group" aria-label={`Word ${i + 1}`}>
          <span className="eyebrow">Word {i + 1}</span>
          <div className="word-choices">
            {options.map((w) => {
              const picked = answers[i] === w;
              return (
                <button key={w} type="button" className={picked ? "picked" : ""} aria-pressed={picked} onClick={() => setAnswers({ ...answers, [i]: w })}>
                  {w}
                </button>
              );
            })}
          </div>
        </div>
      ))}
      <p className="error" role="status">
        {missed ? "That didn't match your words. Check your paper: these are new ones to find." : ""}
      </p>
    </Screen>
  );
}

/** Words a recovery phrase can have. */
const PHRASE_WORDS = [12, 15, 18, 21, 24];

export function Import({
  what,
  title = "I already have a wallet",
  initial = "",
  busy = false,
  error = null,
  onWhat,
  onNext,
  onBack,
}: {
  what: "mnemonic" | "private_key";
  title?: string;
  initial?: string;
  busy?: boolean;
  error?: string | null;
  /** Switch between a phrase and a key; left out, there is no switch. */
  onWhat?: (what: "mnemonic" | "private_key") => void;
  onNext: (s: NewSecret) => void;
  onBack: () => void;
}) {
  const [value, setValue] = useState(initial);
  const [shown, setShown] = useState(false);
  const phrase = what === "mnemonic";
  const words = value.trim() ? value.trim().split(/\s+/).length : 0;
  const ok = phrase ? PHRASE_WORDS.includes(words) : /^(0x)?[0-9a-f]{64}$/i.test(value.trim());
  function submit(e: FormEvent) {
    e.preventDefault();
    if (!ok || busy) return;
    const v = phrase ? value.trim().toLowerCase().split(/\s+/).join(" ") : value.trim();
    onNext(phrase ? { mnemonic: v } : { private_key: v });
  }
  return (
    <form onSubmit={submit} style={{ height: "100%" }}>
      <Screen
        top={<BackBar title={title} onBack={onBack} />}
        foot={
          <>
            {error && <p className="error">{error}</p>}
            <button className="btn btn-gold" type="submit" disabled={!ok || busy}>
              {busy ? (phrase ? "Looking for its accounts…" : "Adding…") : "Continue"}
            </button>
          </>
        }
      >
        {onWhat && (
          <Segmented
            label="What you have"
            options={[
              ["mnemonic", "Recovery phrase"],
              ["private_key", "Private key"],
            ]}
            value={what}
            onChange={onWhat}
          />
        )}
        <h1 className="page-title">{phrase ? "Enter your recovery phrase" : "Enter your private key"}</h1>
        <p className="lead">{phrase ? "Type or paste your words with a space between each." : "A long code of letters and numbers for a single account."}</p>
        {phrase ? (
          <textarea
            className={shown ? "textarea phrase-entry" : "textarea phrase-entry masked"}
            rows={4}
            aria-label="Recovery phrase"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            autoFocus
            placeholder="Your words, in order"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
        ) : (
          <input className="input mono" type={shown ? "text" : "password"} aria-label="Private key" autoComplete="off" spellCheck={false} autoFocus placeholder="Your private key" value={value} onChange={(e) => setValue(e.target.value)} />
        )}
        <div className="entry-row">
          <span className={ok ? "meta good" : "meta"} role="status">
            {phrase ? (words === 0 ? "Usually 12 or 24 words" : ok ? `${words} words` : `${words} ${words === 1 ? "word" : "words"} so far`) : value.trim() && !ok ? "64 letters and numbers, 0 to 9 and a to f" : ""}
          </span>
          <button type="button" className="link" onClick={() => setShown(!shown)}>
            {shown ? "Hide" : "Show"}
          </button>
        </div>
        <Callout level="info">It stays on this device, encrypted. Choice never sees it.</Callout>
      </Screen>
    </form>
  );
}

function SetPassword({
  created,
  busy,
  error,
  onBack,
  onSubmit,
}: {
  created: boolean;
  busy: boolean;
  error: string | null;
  onBack: () => void;
  onSubmit: (password: string) => void;
}) {
  const [a, setA] = useState("");
  const [b, setB] = useState("");
  const [shown, setShown] = useState(false);
  const length = [...a].length;
  const ok = length >= MIN_PASSWORD && a === b;
  const mismatch = b.length > 0 && a !== b && b.length >= a.length;
  const short = MIN_PASSWORD - length;
  return (
    <form
      style={{ height: "100%" }}
      onSubmit={(e) => {
        e.preventDefault();
        if (ok && !busy) onSubmit(a.normalize("NFC"));
      }}
    >
      <Screen
        top={<BackBar title={created ? "New wallet" : "I already have a wallet"} onBack={onBack} />}
        foot={
          <>
            {error && <p className="error">{error}</p>}
            <button className="btn btn-gold" type="submit" disabled={!ok || busy}>
              {busy ? "Securing your wallet…" : created ? "Create wallet" : "Restore wallet"}
            </button>
          </>
        }
      >
        <Steps at={created ? 3 : 2} of={created ? 3 : 2} />
        <h1 className="page-title">Set a password</h1>
        <p className="lead">It unlocks Choice on this device. If you forget it, only your {created ? "recovery phrase" : "recovery phrase or private key"} gets you back in.</p>
        <PasswordInput aria-label="Password" autoFocus placeholder="Password" shown={shown} onShow={setShown} value={a} onChange={(e) => setA(e.target.value)} />
        <div className="entry-row">
          <span className={length >= MIN_PASSWORD ? "meta good" : "meta"} role="status">
            {length === 0 ? `At least ${MIN_PASSWORD} characters` : short > 0 ? `${short} more ${short === 1 ? "character" : "characters"}` : length < 16 ? "Long enough. Longer is safer" : "Great length"}
          </span>
        </div>
        <PasswordInput aria-label="Repeat the password" placeholder="Type it again" shown={shown} value={b} onChange={(e) => setB(e.target.value)} />
        {mismatch && <p className="error">The passwords don&apos;t match yet.</p>}
        <span className="meta">Tip: a few random words are strong and easy to remember.</span>
      </Screen>
    </form>
  );
}

/** Made or restored, with the safety words if they're turned on. */
function Done({ status, created, onOpen }: { status: Status; created: boolean; onOpen: () => void }) {
  const n = status.accounts.length;
  return (
    <Screen
      foot={
        <button className="btn btn-gold" autoFocus onClick={onOpen}>
          Open my wallet
        </button>
      }
    >
      <div className="welcome">
        <span className="done-mark">
          <CheckIcon size={36} />
        </span>
        <h1 className="page-title">{created ? "You're all set" : "Your wallet is back"}</h1>
        <p className="lead">{created || n === 1 ? "Your wallet is ready to use." : `We found ${n} accounts with history.`}</p>
        {status.phrase && (
          <div className="surface safety">
            <span className="eyebrow">Your safety words</span>
            <strong>{status.phrase}</strong>
            <span className="meta">You&apos;ll see these when you unlock or approve something. If they&apos;re wrong or missing, it&apos;s a fake. They aren&apos;t your recovery phrase.</span>
          </div>
        )}
      </div>
    </Screen>
  );
}

/** What the user types to erase the wallet. */
const ERASE = "ERASE";

/** The password can't be recovered: erase the wallet, then restore it from its phrase. */
function Forgot({ busy, error, onBack, onErase }: { busy: boolean; error: string | null; onBack: () => void; onErase: () => void }) {
  const [typed, setTyped] = useState("");
  const ok = typed.trim().toUpperCase() === ERASE;
  return (
    <form
      style={{ height: "100%" }}
      onSubmit={(e) => {
        e.preventDefault();
        if (ok && !busy) onErase();
      }}
    >
      <Screen
        top={<BackBar title="Forgot password" onBack={onBack} />}
        foot={
          <>
            {error && <p className="error">{error}</p>}
            <button className="btn btn-danger" type="submit" disabled={!ok || busy}>
              {busy ? "Erasing…" : "Erase and restore"}
            </button>
            <button className="btn btn-quiet" type="button" onClick={onBack}>
              Go back
            </button>
          </>
        }
      >
        <h1 className="page-title">Forgot your password?</h1>
        <p className="lead">It can&apos;t be recovered. You can erase this wallet, then restore it with your recovery phrase and set a new password.</p>
        <Callout level="red">This removes every wallet from Choice Wallet. Without its recovery phrase or private key, a wallet and its funds are lost for good. Ledger keys stay on the Ledger.</Callout>
        <p className="meta">Chrome may keep copies of what is erased until the extension is removed. To clear them, remove the extension and add it again.</p>
        <label className="field">
          <span className="eyebrow">Type {ERASE} to confirm</span>
          <input className="input" autoComplete="off" autoCapitalize="characters" spellCheck={false} value={typed} onChange={(e) => setTyped(e.target.value)} />
        </label>
      </Screen>
    </form>
  );
}

function Unlock({ busy, error, retryAt, phrase, onForgot, onSubmit }: { busy: boolean; error: string | null; retryAt: number | null; phrase: string; onForgot: () => void; onSubmit: (password: string) => void }) {
  return (
    <Screen foot={<p className="footnote">{FOOTNOTE}</p>}>
      <div className="welcome">
        <span className="logo-glow">
          <img className="logo" src={mark} alt="" />
        </span>
        <h1 className="page-title">Welcome back</h1>
        <Phrase phrase={phrase} />
        <UnlockForm busy={busy} error={error} retryAt={retryAt} onForgot={onForgot} onSubmit={onSubmit} />
      </div>
    </Screen>
  );
}

/** The password, its errors and the wait after wrong tries: the toolbar popup's unlock
 *  screen, and the approval window's when a site asks while the wallet is locked.
 *  `error` "Wrong password." says so in the button; anything else, under the field. */
/** `focus`: the field takes focus as it opens; not in an approval window, which a site opens
 *  while the user may be typing on its page (each Enter there would spend a try). */
export function UnlockForm({ busy, error, retryAt, onForgot, onSubmit, focus = true }: { busy: boolean; error: string | null; retryAt: number | null; onForgot?: () => void; onSubmit: (password: string) => void; focus?: boolean }) {
  const [p, setP] = useState("");
  /** Typing again puts the last error away; the next try shows its own. */
  const [typed, setTyped] = useState(false);
  /** Too many wrong tries: the button counts down the wait, and says so whatever is typed. */
  const wait = useCountdown(error ? retryAt : null);
  const wrong = (error !== null && !typed) || wait > 0;
  /** A wrong password says so in the button itself; anything else (the wallet unreachable)
   *  goes under the field, where a longer sentence fits. */
  const inButton = wrong && wait === 0 && error === "Wrong password.";
  return (
    <form
      className="unlock-form"
      onSubmit={(e) => {
        e.preventDefault();
        setTyped(false);
        onSubmit(p.normalize("NFC"));
      }}
    >
      <PasswordInput
        className={wrong ? "input invalid" : "input"}
        autoFocus={focus}
        placeholder="Password"
        aria-label="Password"
        aria-invalid={wrong}
        {...(wrong && !inButton ? { "aria-describedby": "unlock-error" } : {})}
        value={p}
        onChange={(e) => {
          setP(e.target.value);
          setTyped(true);
        }}
      />
      {wrong && !inButton && (
        <p className="field-error" id="unlock-error" role="alert">
          <WarningIcon size={14} />
          {wait > 0 ? "Too many wrong tries. Wait, then try again." : error}
        </p>
      )}
      <button className={inButton ? "btn btn-danger" : "btn btn-gold"} type="submit" disabled={!p || busy || wait > 0}>
        {busy ? "Unlocking…" : wait > 0 ? `Try again in ${clock(wait)}` : inButton ? <span role="alert">Wrong password</span> : "Unlock"}
      </button>
      {onForgot && (
        <button className="btn btn-quiet" type="button" disabled={busy} onClick={onForgot}>
          Forgot password?
        </button>
      )}
    </form>
  );
}
