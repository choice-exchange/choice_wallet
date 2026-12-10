# Choice Wallet on iOS and Android

What it takes to ship the wallet as phone apps from the code the extension already runs. Written 2026-12-05 against main `47099e3`. DESIGN.md's [Platforms](DESIGN.md#platforms) section left two choices open, Tauri mobile or React Native with uniffi. This spec recommends Tauri 2 and plans the work.

## What carries over

| Layer | Lines (no tests) | On mobile |
| --- | --- | --- |
| Vault and chain crates (`crates/`) | ~33,500 | As is, linked natively (not WASM) |
| Chain client (`chain/`) | ~6,600 | As is |
| Host logic (`extension/src/host/`) | ~11,900 | As is, behind the same `createService` dependencies |
| React UI (`ui/`) | ~16,800 | As is. The popup layout (360 px, bottom tab bar) is already a phone layout |
| Chrome glue (`background.ts`, `popup.ts`, `relay.ts`, `inpage.ts`, `ledger.ts`, `notify.ts`) | ~1,100 | Rewritten for the app shell |

Two seams already exist and make this cheap:
- **`Backend`** (`ui/src/backend.ts`). The UI touches the platform only through it, and its tsconfig loads no platform types.
- **`createService(deps)`** (`extension/src/host/service.ts`). The host gets storage, alarms, windows, notifications and the vault as injected dependencies. `background.ts` is the only file that wires them to `chrome.*`.

## Recommendation: Tauri 2, one shell for desktop and mobile

The app is a Tauri 2 shell:
- The React UI and the TypeScript host run in its web view.
- The vault is linked into the Rust side.
- The same shell builds the planned desktop app (Linux first) and the iOS and Android apps.

| | Tauri 2 (recommended) | React Native + uniffi | Capacitor + uniffi |
| --- | --- | --- | --- |
| UI | Reused | Rewritten in RN components: every screen, plus 1,100 lines of CSS | Reused |
| Host and chain client | Reused, in the web view | Reused in Hermes, which has no `AbortSignal.timeout` and needs WebCrypto polyfills (recheck on Hermes V1, React Native's default since 0.84) | Reused, in the web view |
| Vault | Linked in the Rust host, no bindings layer | uniffi to Swift and Kotlin, then JSI. Hermes has no WebAssembly | uniffi to Swift and Kotlin, through a Capacitor plugin |
| Desktop | Same shell | Separate app | Separate app (Electron) |
| Plugin maturity on phones | Younger. Official plugins for biometric, barcode, notification, deep-link, store, clipboard and haptics (all list iOS and Android). No official BLE plugin; the community has `tauri-plugin-blec` | Mature | Mature, including community BLE |
| Native feel | Web view | Native | Web view |

React Native costs a UI rewrite, which is most of the work, for a native feel the wallet doesn't need. Capacitor is the fallback if Tauri's mobile gaps bite (see Risks). Moving to it later keeps the UI, host and chain client, and only replaces the shell and the vault bindings.

## Architecture on a phone

```
┌──────────────── Tauri web view (trusted, our code only) ────────────────┐
│ React UI  ──Backend (direct calls)──▶  host: createService(deps)          │
│                                         chain client, dapp pipeline,      │
│                                         WalletConnect (Reown WalletKit)   │
└───────────────────────────────┬──────────────────────────────────────────┘
                     Tauri commands │ vault requests WITHOUT secrets
┌───────────────────────────────▼──────────────────────────────────────────┐
│ Rust host: adds the keystore and unlock key, calls vault handle(json).   │
│ Holds the unlock key in memory while unlocked. Biometric key wrap via a  │
│ Swift / Kotlin plugin (Secure Enclave, StrongBox).                       │
└───────────────────────────────────────────────────────────────────────────┘
   In-app browser (later): a separate native web view, untrusted, with inpage.js injected
```

- **Keys never enter the web view.** The host already sends vault requests without the keystore or unlock key ("Hosts add the secrets", DESIGN.md). On mobile the Rust side fills them in. Today the extension keeps the unlock key in `chrome.storage.session`. On mobile it lives only in Rust memory.
- **No message boundary between UI and host.** In the extension that boundary is between two of our own contexts. On mobile, `Backend.request` calls `service.handle` directly. The untrusted parties are WalletConnect peers and the in-app browser's pages, and neither runs in this web view.
- **A strict CSP** in the Tauri config: no remote scripts, and network access only to the user's endpoints and the disclosed services.

## Replacing the Chrome APIs

| Extension uses | Mobile |
| --- | --- |
| `chrome.storage.local` | `local` Store backed by the app's data directory (Tauri store plugin or a file the Rust side writes atomically) |
| `chrome.storage.session` | In-memory `session` Store, plus the unlock key in Rust |
| `chrome.alarms`: auto-lock | A timer while in the foreground. Lock when the app has been in the background longer than the chosen time, and lock at once if the OS kills it |
| `chrome.alarms`: activity watch every minute | Only while the app runs. iOS background refresh is opportunistic, and a push server breaks "no backend required". Say so in the app |
| `chrome.alarms`: clipboard clear | Clear on a timer and when the app goes to the background (clipboard plugin) |
| `chrome.windows.create`: approval popup | A full-screen approval sheet over the app. Its route (`?approve=id`) already renders by request id |
| `chrome.tabs.*`: telling connected pages | WalletConnect session events, and the in-app browser's tabs |
| `chrome.notifications` | Local notifications (notification plugin) |
| `chrome.action` badge | The app icon badge on iOS, nothing on Android |
| `chrome.sidePanel`, opening views in tabs | Not on phones. `Backend.openView` is left undefined, so the view menu hides |
| `chrome.offscreen` | Not needed |
| Ledger over WebHID | Bluetooth (see Ledger) |

## Connecting to dapps

1. **WalletConnect v2 (first).** Reown WalletKit runs in the host.
   - **Pairing:** a QR scan (barcode plugin), deep links (`choicewallet://wc?uri=…`) and universal links.
   - **Injective dapps use `eip155` only.** Checked in `@injectivelabs/wallet-wallet-connect` 1.20.41, which is built on Reown AppKit:
     - Its methods are `eth_sendTransaction`, `personal_sign`, `eth_signTypedData_v4` and `eth_chainId`.
     - Cosmos-side messages arrive as EIP-712 typed data through `eth_signTypedData_v4`.
     - `signCosmosTransaction`, `signAminoCosmosTransaction` and `getPubKey` throw "not supported by WalletConnect".
     - injective-ts puts WalletConnect on its EIP-712 v2-only list (`isEip712V2OnlyWallet`), so dapps send v2, which the vault already decodes.
     - No injective-ts PR is needed for WalletConnect. The `rdns` PR in DESIGN.md is only for the injected providers.
   - **Other namespaces:** add `cosmos` (`cosmos_getAccounts`, `cosmos_signDirect`, `cosmos_signAmino`, Reown's Cosmos RPC reference) for other Cosmos dapps later. Add `solana` when it's wanted.
   - **Same pipeline:** each request goes through the same dapp pipeline (`host/dapp/*`), with the same simulation, decode, risk rules and approval screen.
   - **The origin is self-declared.** A WalletConnect peer names its own URL. Reown's Verify gives each proposal and request a `verifyContext.verified` with `validation` of `VALID`, `INVALID` or `UNKNOWN`, and an `isScam` flag (`@walletconnect/types`). That feeds the risk rules:
     - not `VALID`: the approval shows the domain as unverified;
     - `isScam`: red.
   - **Relay:** the relay sees only encrypted traffic, as DESIGN.md already discloses.
2. **In-app browser (later).** This is a second, native web view with `inpage.js` injected at document start:
   - iOS injects it with a `WKUserScript`, Android with `addDocumentStartJavaScript`.
   - Native code takes each request's origin from the web view's committed URL, never from the page. This mirrors `sender.origin` today.
   - It needs a native plugin. Tauri's `WebviewBuilder::build`, which adds a child web view to a window, is `#[cfg(desktop)]` behind the `unstable` feature, so it doesn't exist on iOS or Android.

## Ledger

Phones reach a Ledger over Bluetooth: Nano X, Stax and Flex. An Android phone can also take a Nano S Plus over USB OTG, which iOS can't.

DMK takes a custom transport: `addTransport(factory: TransportFactory)`, where `TransportFactory = (args) => Transport`. Its `web-ble` transport is no use here, because neither system web view implements Web Bluetooth. Write a transport that sends APDU frames to a native BLE plugin:
- either a small Swift and Kotlin plugin of our own;
- or `tauri-plugin-blec`, a community plugin, after checking its mobile support and upkeep. The Cosmos signer kit and our own Ethereum and Solana commands stay as they are. The desktop app needs a Rust HID transport anyway, and both transports share the same DMK seam.

## Unlock and keys at rest

- **The password stays the root secret.** Argon2id with 64 MiB of memory runs natively. Nobody publishes a phone benchmark at these parameters. On a desktop, libsodium takes about 76 ms at 64 MiB and t=3, and our WASM build takes about 130 ms in Node. Budget Android phones will be several times slower, so M1 runs a timing check on a low-end device.
- **Biometric unlock:** after a password unlock, the app can wrap the vault key with a hardware key that requires biometrics:
  - iOS: a Secure Enclave key with `biometryCurrentSet`;
  - Android: a Keystore key, StrongBox where the phone has one, with `setUserAuthenticationRequired`.
  - Enrolling a new fingerprint or face invalidates the wrap, and the password is asked again.
  - On Android, Tauri's biometric plugin covers this with `biometricCipher`, which encrypts and decrypts with a key that needs biometrics (permission `biometric:allow-biometric-cipher`).
  - On iOS, its README says it has no biometric cryptography, only a prompt. So iOS needs a small Swift plugin for the Secure Enclave key or a Keychain item with that access control.
- **Screen protection:**
  - Phrase and key screens are hidden from screenshots and the app switcher: Android `FLAG_SECURE`, and a privacy cover on iOS.
  - Clipboard writes of secrets are marked local-only and expiring where the OS allows.

## Phone-specific work in the UI

- **Layout:** safe-area insets, the keyboard pushing content up, and touch targets of at least 44 px. The popup layout is the starting point.
- **Scanning:** a QR scanner for addresses (Send, Contacts) and for WalletConnect pairing.
- **Feedback:** haptics on approve and reject.
- **Approval button:** the extension's "pointer must arrive" rule is replaced by a hold-to-approve, or a delay plus a tap.
- **Back button:** Android's system back maps to the screens' back bars.

## Phases

The estimates are rough: one engineer with Claude, full time.

| Phase | Scope | Rough size |
| --- | --- | --- |
| M0. Shell | Tauri 2 app on Linux desktop first, for fast iteration: the Rust host links the vault, adds the secrets and holds the unlock key; the host runs in the web view with the stores; `Backend` is implemented as direct calls. Check the open questions below | 2 to 3 weeks |
| M1. Phones | iOS and Android builds, lifecycle auto-lock, the biometric key-wrap plugin, QR scanning, safe areas and back handling, notifications while running | 3 to 4 weeks |
| M2. WalletConnect | WalletKit in the host for the `eip155`, `cosmos` and `solana` namespaces, Verify API into the risk rules, deep and universal links | 2 to 3 weeks |
| M3. Ledger | The DMK Bluetooth transport, a native BLE plugin per OS, pairing UI | 2 weeks |
| M4. Release | Apple and Google accounts and listings, signing in CI (fastlane), a security review of the mobile boundary (Rust host, CSP, deep links, WalletConnect) and the run-8 audit, TestFlight and Play internal testing | 2 to 3 weeks |
| M5. In-app browser (optional) | A native web view plugin with `inpage.js` and native origin checks | 2 to 3 weeks |

A wallet with send, swap, staking, perps, WalletConnect and biometric unlock (M0 to M2 plus M4) is about 9 to 13 weeks. Adding Ledger and the in-app browser takes it to 13 to 19.

## Store requirements

- **Apple:**
  - Guideline 3.1.5(i): "Apps may facilitate virtual currency storage, provided they are offered by developers enrolled as an organization."
  - Guideline 3.1.5(iii): exchange features only "in countries or regions where the app has appropriate licensing and permissions to provide a cryptocurrency exchange". Whether in-wallet swaps and perps on Injective's on-chain venues count as an exchange needs legal advice before submitting.
  - Buying digital content with crypto is not allowed.
  - App Review has pushed back on in-app dapp browsers before, which is one more reason the browser comes last.
- **Google:** Play's financial-services and crypto declarations apply. Some countries also need a licence for an exchange or wallet listing: check where the app will be offered.
- **Open source:** the repo is public, so the mobile shell is too. Signing keys and store credentials stay out of the repo, in CI secrets.

## Checked (2026-12-05)

| Question | Answer |
| --- | --- |
| Multiple web views on phones in Tauri? | No. `WebviewBuilder::build` is desktop-only. The in-app browser is a native plugin |
| Do Injective dapps use WalletConnect's `cosmos` namespace? | No. `eip155` only, with Cosmos messages as EIP-712 v2 typed data (injective-ts 1.20.41) |
| Does Tauri's biometric plugin bind a key? | On Android, yes (`biometricCipher`). On iOS, no: a Swift plugin is needed |
| Can DMK take our own transport? | Yes, `addTransport(TransportFactory)` |
| WalletConnect Verify statuses? | `VALID`, `INVALID` or `UNKNOWN`, plus `isScam` |
| Apple's wallet rule? | 3.1.5(i): an organization account. 3.1.5(iii): exchange features need licensing per region |

## Still open

1. **Argon2id on a low-end Android:** M1 measures it. If 64 MiB is too slow there, keep the parameters (they protect the vault) and show a progress state.
2. **`tauri-plugin-blec`:** does it work on iOS and Android, and is it maintained? Otherwise write our own BLE plugin.
3. **Exchange licensing:** does Apple's 3.1.5(iii) apply to in-wallet swaps and perps? Needs legal advice.
4. **One host or two (decision):** does the TypeScript host stay in the web view for good, or move into Rust over time? Keeping it in TypeScript keeps one host for every platform. Moving it would put more logic outside the web view, at the cost of a rewrite.
5. **Store accounts (decision):** which legal entity publishes the apps?
6. **Which Injective dapps offer WalletConnect in their connect menus** (Helix, Hub and others): check in their live apps.

## Not covered here

- Push notifications. They need a server, which DESIGN.md's "no backend required" rules out.
- Trezor and Keystone on phones.
- Tablet layouts beyond the wide-tab CSS that already exists.
