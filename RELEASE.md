# Release and Installation

[简体中文](RELEASE.zh-CN.md) · English

The Host plugin is distributed as an npm package plus platform release archives. Current version: **0.4.4**. See [CHANGELOG.md](CHANGELOG.md) for the English release summary and [CHANGELOG.zh-CN.md](CHANGELOG.zh-CN.md) for the full Chinese history.

## Download

- GitHub Releases: <https://github.com/su-jiner/dsh-yuyuan-m/releases>
- GitHub source repository: <https://github.com/su-jiner/dsh-yuyuan-m>
- Public download mirror: <https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads>

The repository became public on 2026-12-15; release assets can be downloaded anonymously, and the source is licensed under **AGPL-3.0-only**.

| File | Purpose |
|---|---|
| `dsh-yuyuan-m-0.4.4-macos.tar.gz` | macOS installer (one-step script + `.tgz`) |
| `dsh-yuyuan-m-0.4.4-linux.tar.gz` | Linux installer |
| `dsh-yuyuan-m-0.4.4-windows.zip` | Windows installer (double-click `install.cmd`) |
| `dsh-yuyuan-m-0.4.4-universal.zip` | Universal installer with scripts for all three platforms |

Each archive contains `manifest.json`, `SHA256SUMS`, `README-INSTALL.md`, and the plugin package.

## One-step install

```sh
# macOS / Linux
tar -xzf dsh-yuyuan-m-0.4.4-macos.tar.gz
cd dsh-yuyuan-m-0.4.4-macos && ./install.sh

# Windows: extract and double-click install.cmd
```

The installer locates DeepSeek Harness `dsh`, selects the `desktop` profile (falling back to `web`), and installs the plugin; `--with-setup` also initializes mobile access. Fully restart DeepSeek Harness afterward.

## 0.4.4 changes

- **Comment normalization**: all 296 TS/TSX files under `src/` have module-level responsibility headers; access control, rate limiting, file/process operations, and other core modules explain boundaries and rationale without template filler. New comment rules live in `CONTRIBUTING.md`, referencing GB/T 8567-2006, GB/T 25000.51-2016, Google TypeScript Style Guide, and OWASP Node.js security guidance.
- **Rate limiter performance**: `BoundedRateLimiter.take` no longer walks the entire Map on every request; expired buckets are reclaimed in amortized windows, reset inline when full, and keep the fail-closed “table full” semantics.
- **Access-control hot path**: `AccessController.reloadDevices` uses a Set for deduplication (O(n²) → O(n)); `createSession` evicts the oldest session with a linear scan instead of sorting the whole table.
- **Tests**: added `tests/rate-limiter.test.ts` covering window reset, full-table cleanup, mid-window expiry, and `retainKeys`.
- **Verification**: `npm run check:version`, `npm run typecheck`, `npm run build`, and `npm test` pass; four platform archives and `SHA256SUMS` were regenerated.

## 0.4.3 changes

- **Coexistence with official plugins**: `cordis.patch.yml` no longer disables `@deepseek-ai/dsh-host-directory-picker-auto` and no longer inserts `dsh-host-directory-picker-browse` / `dsh-client-ui-directory-picker-browse`; the patch only appends `dsh-yuyuan-m`, and the official adaptive directory picker chooses native or browse on Windows, macOS, and Linux by its own rules.
- **Removed ineffective platform gate**: deleted the `disabled` expressions depending on `!!js process.platform === 'win32'` and `ctx.get('desktopRuntime'/'desktopProfiles')`, avoiding DSH 0.3.0-rc.3 issues where browse overrides or duplicate `directoryPicker` service registration occurred.
- **Contract test**: added `tests/cordis-patch-coexistence.test.ts` to lock the “append plugin only, never disable official entries, no directory picker replacement rows” patch structure.
- **Installer fix**: `$old，` in `installer/install.sh` was parsed as a variable named `old，` under strict mode and exited with `unbound variable`; changed to `${old}` so legacy package detection works.
- **Verification**: typecheck, build, and tests pass (20 test files, 61 tests passed, 1 live test skipped by environment).

## 0.4.2 changes

- Runtime identical to 0.4.1; completed 0.4.1 / 0.3.4 records and documentation; rebuilt macOS, Linux, Windows, and Universal archives with `SHA256SUMS`, matching the 0.3.3 GitHub Release asset layout.
- README / RELEASE / CHANGELOG badges, filenames, install examples, and version table synchronized to 0.4.2; iOS reference updated to 0.0.2 (build 2026121701).

## 0.4.1 changes

- Added authenticated Harness routes in `src/control-bridge.ts`: `harness/capabilities`, `harness/providers`, `harness/inspect`, `harness/rpc`, `harness/rpc/invoke`, `harness/tools`, and `harness/tools/execute` for provider directories, official RPC enumeration/invocation, tool enumeration/execution, and Host/Client `cordisInspect`; new `tests/harness-universal.test.ts`.

## 0.3.4 changes

- Unified P2P WebSocket opening through the mobile gateway in `src/metasteer-account.ts`, validating path and same-origin Origin, carrying gateway CA and session cookie, reserving `wsId` with handshake buffering, and forwarding `ws.close`; new `tests/host-p2p-relay.test.ts`.

## 0.3.3 changes

- Unified device union storage across LAN, remote FRP, and account P2P with hot reload; persistent loopback P2P gateway independent of LAN state; exponential backoff reconnect, 70-second half-open detection, serialized signaling, handshake buffering, same-origin headers, and CA-fingerprint-derived stable instance ID.
- iOS reference synced to 0.0.2 (build 2026121602); version 0.3.3 synchronized across badges and filenames.

## 0.3.2 changes

- Bundled server upgraded to Metasteer Server `0.2.2` (macOS arm64 and Linux amd64 binaries rebuilt and re-encrypted); entry initializes `/data` ownership, verifies UID 10001 write access, then drops privileges; Compose environment overrides supported.
- iOS reference synced to 0.0.2 (build 2026121601).

## 0.3.1 changes

- Production origin `https://metasteer.xiaoctl.ai.xyaax.com` built into the plugin; bundled AES-256-GCM encrypted macOS arm64 and Linux amd64 server binaries; `server list|verify|extract|run` CLI; `remote/status` exposes `connect.preferLan` / `connect.autoReconnect`.
- Fixed panel `display:flex` overriding `[hidden]`; added regression test.
- Known prerequisite: production domain was not yet deployed (DNS pointed to `198.18.1.51`); update DNS and start the server using `Metasteer/deploy/README.md` before relying on account P2P.

## 0.3.0 changes

- Access panel rebuilt as a 940×680 warm-paper console; left navigation + single workspace; flat separators; transparent high-contrast QR codes; two-column LAN device ledger; three-column remote index; flattened diagnostics and configuration pages.
- Quality: 15 test files, 45 tests passed, 1 live test skipped.

## 0.2.5 changes

- Three QR code styles with real dot/frame structure verified by Vision at 132px; transparent background; diagnostics survives failing optional `webserver/index-inject` listeners; real LAN and self-hosted FRP pairing verified.

## 0.2.3 changes

- Single-column 800×600 panel, compact pairing card (148px), 132px QR code; remote device history subview; 5s remote and 6s LAN refresh; real LAN and FRP pairing passed.

## 0.2.2 changes

- iOS 0.0.2 showcase images; iOS 0.0.2 (build 2026121401), iOS 17.0 minimum, Apple Watch, and iPhone Duo notes; iOS bridge corrected to WKWebView `WKScriptMessageHandler`; license switched to **AGPL-3.0-only**.

## 0.2.1 changes

- Sidebar, panel title, collapsed hint, and accessibility labels show “驭元”; package, CLI, data directory, and pairing protocol unchanged.

## 0.2.0 changes

- Package, CLI, plugin registration, and panel title unified as `dsh-yuyuan-m`; GitHub repository renamed from `dsh-mobile-apple`; state directory stays `~/.dsh/yuyuan-host`; installer removes legacy packages first.
- DSH 0.3 tree-boundary subagent contract, desktop management auth, FRP self-healing, LAN-first dual-channel hint, and medium widget border fix.

## 0.1.0 changes (historical)

- Package renamed `dsh-mobile-apple` → `yuyuan-host`; state directory migrated to `~/.dsh/yuyuan-host` while keeping the old directory for downgrade; `purge --yes` cleans both.
- iOS/iPadOS, Android, HarmonyOS pairings report `label` / `model` / `platform`; all five remote channel entries restored.

## Build from source

```sh
npm ci
npm run build
npm pack                 # produces dsh-yuyuan-m-<ver>.tgz
sh installer/build-release.sh
```

Artifacts land in `dist/release/`.

## Release process

1. `npm run check:version` confirms `package.json` and `package-lock.json` versions match.
2. `npm test` (baseline: 22 test files, including one environment-dependent live test skipped by default).
3. Run `npm pack` then `sh installer/build-release.sh`.
4. Commit and push `main`; create and push the `v<ver>` tag.
5. GitHub Actions `.github/workflows/release.yml` verifies the tag, rebuilds the four archives with `SHA256SUMS`, and publishes the GitHub Release; GitX tag pipelines build the same artifacts and publish a GitLab Release.
6. Compare each released asset hash against the local build before announcing.

`package.json` `engines.node` defines the runtime requirement; DSH compatibility follows verified versions (currently `0.3.0-rc.2` for 0.4.4).

## Verify downloads

```sh
curl -L -o pkg.tar.gz \
  https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.4.4/dsh-yuyuan-m-0.4.4-macos.tar.gz
shasum -a 256 pkg.tar.gz
```

The `SHA256SUMS` inside each archive records hashes for every file in that archive; verify with `shasum -a 256 -c SHA256SUMS`.
