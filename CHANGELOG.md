# Changelog

[简体中文](CHANGELOG.zh-CN.md) · English

See [RELEASE.md](RELEASE.md) and [GitHub Releases](https://github.com/su-jiner/dsh-yuyuan-m/releases) for full release notes and installers. The Chinese file `CHANGELOG.zh-CN.md` keeps the complete historical archive.

## 0.4.4

- **Comment normalization**: all 296 TS/TSX files under `src/` now have module responsibility headers; security, file, and process modules document boundaries and rationale using the natural style defined in `CONTRIBUTING.md`.
- **Performance**: `BoundedRateLimiter` cleanup is amortized per window instead of scanning the whole Map per request, and expired buckets are reclaimed when full; `AccessController.reloadDevices` deduplicates with a Set instead of O(n²) scanning; session eviction scans linearly instead of sorting the whole Map.
- **Tests**: added `tests/rate-limiter.test.ts` (4 cases).
- **Verification**: `npm run check:version`, `npm run typecheck`, `npm run build`, and `npm test` pass.

## 0.4.3

- **Patch coexistence**: `cordis.patch.yml` now only appends the `dsh-yuyuan-m` plugin itself. It no longer disables the official `@deepseek-ai/dsh-host-directory-picker-auto` nor inserts `dsh-host-directory-picker-browse` / `dsh-client-ui-directory-picker-browse`; the official adaptive directory picker keeps its native/browse decision on Windows, macOS, and Linux.
- **Removed platform gate**: deleted the `!!js process.platform === 'win32' ...` expression that did not take effect in DSH 0.3.0-rc.3.
- **Regression test**: added `tests/cordis-patch-coexistence.test.ts` to lock the additive patch contract.
- **Installer fix**: `installer/install.sh` uses `${old}` so Chinese punctuation is not parsed as part of the variable name under `set -u`.
- **Verification**: typecheck, build, and tests pass (20 test files, 61 tests passed, 1 live test skipped by environment).

## 0.4.2

- **Release completion**: runtime identical to 0.4.1; rebuilt the four platform archives and `SHA256SUMS`, and completed 0.4.1 / 0.3.4 / 0.4.2 documentation and version history.
- **Docs**: README, RELEASE, badges, filenames, and examples synchronized to 0.4.2; iOS reference updated to 0.0.2 (build 2026121701).

## 0.4.1

- **Full Harness capability**: `src/control-bridge.ts` adds authenticated `harness/capabilities`, `harness/providers`, `harness/inspect`, `harness/rpc`, `harness/rpc/invoke`, `harness/tools`, and `harness/tools/execute` routes covering runtime/service/event/config/hot-reload provider directories, official RPC enumeration and generic invocation, tool enumeration and execution with live-session support, and Host/Client `cordisInspect` queries with a full capability snapshot.
- **Tests**: added `tests/harness-universal.test.ts`.

## 0.3.4

- **Unified P2P WebSocket gateway path**: `src/metasteer-account.ts` routes P2P WebSocket opening through the mobile gateway, validating path and same-origin Origin, carrying gateway CA and session cookie, reserving `wsId` before handshake while buffering messages, and forwarding `ws.close` on errors.
- **Tests**: added `tests/host-p2p-relay.test.ts`.

## 0.3.3

- **Unified device union storage**: new `src/storage.ts` shares one device list across LAN, remote FRP, and account P2P gateways and mirrors it to both legacy device files; `AccessController.reloadDevices()` hot-reloads after pairing, revocation, and refresh.
- **Persistent loopback P2P gateway**: `src/plugin.ts` decouples P2P from LAN state so Wi-Fi/interface changes do not stop external P2P access after account binding.
- **Account connection stability**: exponential backoff reconnect (1s → 30s with jitter), 70-second half-open detection, serialized signaling frames, handshake buffering, same-origin `Origin` / `Sec-Fetch-Site` headers, `ws.close` propagation, and CA-fingerprint-derived stable instance ID.
- **Panel copy**: account panel explains account-bound external direct connection, P2P preference, automatic renewal/reconnect, and LAN fallback.
- **Docs**: README iOS reference updated to 0.0.2 (build 2026121602); version 0.3.3 synchronized across docs and badges.

## 0.3.2

- **Bundled server 0.2.2**: recompiled and re-encrypted macOS arm64 and Linux amd64 Metasteer Server 0.2.2 binaries into `assets/server/` and `src/bundled-server-binary-data.ts`; `BUNDLED_SERVER_VERSION` updated from 0.2.0 to 0.2.2.
- **Server fixes included**: `/data` ownership and permission initialization with UID 10001 write check and privilege drop; Compose environment variables override server configuration (including `METASTEER_HTTP_ADDR`, `METASTEER_DEFAULT_DOMAIN`, and custom ports).
- **Docs**: README iOS reference updated to 0.0.2 (build 2026121601).

## 0.3.1

- **Built-in production endpoint**: `src/bundled-server-data.ts` uses a single production origin `https://metasteer.xiaoctl.ai.xyaax.com` consistent with the iOS client; regression test added.
- **Encrypted server binaries**: `scripts/bundle-server-binary.mjs` encrypts macOS arm64 and Linux amd64 server builds with AES-256-GCM into `assets/server/*.enc`, with platform-keyed masks and manifest; `src/server-binary.ts` decrypts, verifies length and SHA-256, and writes atomically with `0700`.
- **Server CLI**: `dsh-yuyuan-m server list|verify|extract|run`; `package.json` includes `assets/server/*.enc`.
- **Connection preferences**: `remote/status` returns `connect.preferLan` / `connect.autoReconnect`, consumed by iOS; remote-first prefers public entry then LAN renewal, while disabled auto-reconnect stops the watchdog.
- **Panel visibility fix**: `[hidden]` now forces `display: none !important` so the panel does not auto-expand and the close button works; added `tests/panel-visibility.test.ts`.
- **Known limitation**: the production DNS then pointed to `198.18.1.51` and was undeployed; encrypted binaries are a packaging layer, not strong DRM.

## 0.3.0

- **Access panel rebuilt from scratch**: 940×680 warm-paper console with left navigation and single workspace, aligned baseline across header/navigation/status/device history, no nested cards.
- **New visual system**: warm paper `#f3f1e9`, ink text, deep jade accent, thin separators; removed colored status pills, gradients, glassmorphism, and large shadows.
- **Pairing and QR codes**: 178px transparent QR code directly on paper with no white background or glow; square/rounded/diamond styles rendered in deep jade, berry red, and ochre high-contrast ink.
- **Devices and remote**: two-column LAN device ledger; remote device entry below pairing with separate subview; three-column remote channel index.
- **Diagnostics and config flattened**: thin-line lists and compact controls throughout.
- **Quality**: 15 test files, 45 tests passed, 1 live test skipped.

## 0.2.5

- Fixed self-hosted FRP remote diagnostics when `frps` accepts registration but loopback recheck fails due to NAT hairpinning/proxy path; now reports that the phone can connect directly over the public address instead of a false “public address unreachable”.
- QR code styles use genuinely different structures: square, rounded anime dots/frame, and diamond manga dots/cut frame; all decode with Vision at 132px; removed white halo background and style badges that covered code dots.
- Fixed diagnostics returning 500/`internal_error` when a third-party `webserver/index-inject` listener throws; diagnostics skip that optional check and return a complete report.
- Verified real LAN and self-hosted FRP pairing from the iOS simulator with updated device history; remote `health` and `metadata` return 200.
- Quality: 15 test files, 45 tests passed, 1 live test skipped.

## 0.2.4

- QR codes use three real dot structures (square, rounded frame, diamond cut frame); removed white glow plate and overlay badges.
- Diagnostics skip failing optional `index-inject` listeners.
- Real LAN and self-hosted FRP pairing verified from iOS simulator; device timestamps updated.

## 0.2.3

- Mobile access panel changed to an 800×600 single-column console; pairing card compressed to 148px, QR code 132px.
- QR code loses white background; square/rounded/diamond styles chosen randomly; LAN page shows only real LAN address, not `127.0.0.1`.
- Remote device history becomes a separate subview reading `remote/devices.json`, auto-refreshing after pairing; remote status refreshes every 5 seconds and LAN devices every 6 seconds.
- Real LAN and self-hosted FRP pairing passed; 14 test files, 43 tests passed.

## 0.2.2

- README showcase updated to iOS 0.0.2 iPhone, iPad, Apple Watch, and iPhone Duo screens; clarified iOS 0.0.2 (build 2026121401), iOS 17.0 minimum, and device support.
- iOS bridge description corrected to WKWebView `WKScriptMessageHandler`; removed inaccessible private iOS repository link.
- Source and npm package switched to **AGPL-3.0-only** with official AGPLv3 text in `LICENSE`.

## 0.2.1

- Sidebar entry, panel title, collapsed hint, and accessibility label all show “驭元”; package name, CLI, data directory, and pairing protocol stay unchanged.
- 0.2.1 FRP public entry failure after an upgrade was tracked as a VPS/network issue and not recorded as passed.

## 0.2.0

- Plugin package, CLI, and repository renamed to `dsh-yuyuan-m`; GitHub repository renamed from `dsh-mobile-apple`; state directory kept at `~/.dsh/yuyuan-host`.
- Installer removes old `dsh-mobile-apple` / `yuyuan-host` packages before installation to avoid duplicate gateway registration.
- DSH 0.3 tree-boundary subagent contract adapted; `metasteer-teams` and `metasteer-context` load normally.
- Desktop management requests under DSH 0.3 no longer misclassified as `forbidden`; QR refresh and copy pairing link restored.
- FRP self-healing: `frpc` reconnects after abnormal exit or DSH restart; LAN-first dual-channel hint and medium widget border fix.

## 0.1.0

- Package renamed `dsh-mobile-apple` → `yuyuan-host`; state directory moved from `~/.dsh/mobile-access-apple` to `~/.dsh/yuyuan-host` with automatic migration of `devices.json`, `setup.json`, `tls/`, `control.json`, and `extensions/`; old directory kept for downgrade.
- Installer removes `dsh-mobile-apple` first; iOS/iPadOS, Android, and HarmonyOS pairings report `label` / `model` / `platform`.
- All remote entries restored: Tailscale Funnel, cpolar, cloudflared, self-hosted FRP, and own reverse proxy/Caddy.
