<p align="center">
  <img src="assets/brand/yuyuan-plugin-icon.png" alt="Metasteer Host — Yuyuan chibi icon" width="112" height="112">
</p>

<h1 align="center">Metasteer Host · dsh-yuyuan-m</h1>

<p align="center"><strong>DeepSeek Harness from your desktop, phone, tablet, and watch — securely, in real time.</strong></p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="docs/governance/BRANCHING.md">Branching &amp; review</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="SUPPORT.md">Support</a>
</p>

<p align="center">
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/releases/tag/v0.0.1"><img src="https://img.shields.io/github/v/release/su-jiner/dsh-yuyuan-m?style=for-the-badge&amp;logo=github" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/su-jiner/dsh-yuyuan-m?style=for-the-badge" alt="AGPL-3.0-only"></a>
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/su-jiner/dsh-yuyuan-m/ci.yml?branch=main&amp;style=for-the-badge&amp;logo=githubactions" alt="CI status"></a>
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/stargazers"><img src="https://img.shields.io/github/stars/su-jiner/dsh-yuyuan-m?style=for-the-badge&amp;logo=github" alt="GitHub stars"></a>
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/releases/tag/v0.0.1"><img src="https://img.shields.io/github/downloads/su-jiner/dsh-yuyuan-m/total?style=for-the-badge&amp;logo=github" alt="Release downloads"></a>
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/issues"><img src="https://img.shields.io/github/issues/su-jiner/dsh-yuyuan-m?style=for-the-badge&amp;logo=github" alt="Open issues"></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-0F172A?style=for-the-badge" alt="Desktop platforms">
  <img src="https://img.shields.io/badge/mobile-iPhone%20%7C%20iPad%20%7C%20Watch%20%7C%20Duo-2563EB?style=for-the-badge" alt="Apple device family">
  <img src="https://img.shields.io/badge/ecosystem-Android%20%7C%20HarmonyOS%20%7C%20Wear%20OS-22C55E?style=for-the-badge" alt="Android, HarmonyOS, and wearable ecosystem">
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/releases/tag/v0.0.1"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fsu-jiner%2Fdsh-yuyuan-m%2Fmain%2Fassets%2Fstats%2Fbadge-views.json&amp;style=for-the-badge" alt="Repository views"></a>
</p>

<p align="center">
  <a href="#what-it-does">What it does</a> ·
  <a href="#showcase">Showcase</a> ·
  <a href="#download">Download</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#connection-guide">Connection guide</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#security">Security</a> ·
  <a href="#compatibility">Compatibility</a> ·
  <a href="#development">Development</a>
</p>

<p align="center">
  <img src="assets/brand/repository-hero-ios.png" alt="Metasteer on iPhone, iPad, Apple Watch, and iPhone Duo" width="100%">
</p>
<p align="center"><sub>iPhone · iPad · Apple Watch · iPhone Duo — screenshots use demo data</sub></p>

> **Metasteer Host** (`dsh-yuyuan-m`) is a cross-platform host plugin for **DeepSeek Harness**. One codebase connects desktop DSH to iPhone, iPad, Apple Watch, iPhone Duo, Android, HarmonyOS, and mobile browsers. It adds secure device pairing, LAN-first access, remote tunnels, account P2P transport, watch companion support, and in-chat `/yym` customization — **without modifying DeepSeek Harness source code**.
>
> Version **0.0.1** · package and CLI `dsh-yuyuan-m` · panel name **驭元** · license **AGPL-3.0-only**.

## What it does

- **One pairing, every network** — LAN HTTPS, five remote channels (Tailscale Funnel, cpolar, cloudflared, self-hosted FRP, and origin/managed Caddy), and account P2P share one device record. LAN is preferred; when you leave the network the client falls back to a ready remote path automatically and returns to LAN when available, without overwriting credentials.
- **Large-frame P2P transport** — the account relay implements `chunk-v1` (512 KiB chunks, 8-chunk ACK window, ordered outbox) so large HTTP and WebSocket frames no longer hit the old single-frame ceiling. Older clients negotiate down to plain frames automatically, and active sessions renew without a fixed two-hour disconnect.
- **Built-in account service** — the account-service endpoint ships as an integrity-checked binary package with numeric key shares, is decrypted only inside the Host process, and is never printed in the client UI. After sign-in, clients automatically switch to the bundled endpoint.
- **Watch-ready companions** — iOS/iPadOS/watchOS/iPhone Duo, Android (Wear OS, ColorOS, BlueOS, Vela), and HarmonyOS (legacy and HarmonyOS NEXT) companions surface conversations, work status, approvals, notifications, voice input, account avatar, and theme where the platform allows.
- **Coexists with stock DSH** — `cordis.patch.yml` only appends the `dsh-yuyuan-m` entry. Official components such as the adaptive directory picker stay enabled and choose their own native or browse implementation on macOS, Windows, and Linux.
- **External context intelligence and persistent memory bank** — `POST /api/metasteer-context/intelligence` serves paired Metasteer clients only with token-budget pressure, prompt-cache stability, tiered memory, a work ledger, guarded compression advice, and context health. `POST /api/metasteer-context/memory` adds a plugin-owned, per-session persistent memory bank: four-network retain / recall / reflect, bi-temporal fact invalidation, Zettelkasten linking with evolution, hybrid dense + BM25 + graph + temporal retrieval fused by RRF, Weibull decay governance, secret redaction, and automatic dedupe / observation / archiving compaction. No DSH page, prompt section, tool, or official session is modified.
- **Agent Teams coordination and orchestration cockpit** — MetasteerTeams remains the senior orchestration layer for plan approval, member scheduling, quality gates, and audit history. `metasteer_teams_status` now returns read-only orchestration analysis: health score, ready tasks, critical path, workload balance, parallel waves, suggested assignments, and a shared blackboard. Running teams mirror their task DAG onto the official Agent Teams shared task board through `ctx.get('agentTeams')`, reconcile official-board changes in both directions, adopt orphan mirrors instead of duplicating tasks, and fall back silently on older DSH builds.
- **Customize from chat** — run `/yym <request>` in a DSH conversation. The agent snapshots `mobile.css`, `mobile.js`, and installed extensions, then writes only inside `$DSH_HOME/yuyuan-host/`.
- **Native plugin artwork** — the package manifest declares its icon, so DeepSeek Harness **Plugins** shows the Yuyuan chibi mark instead of the default illustration.

## Showcase

<p align="center">
  <img src="assets/screenshots/ios/iphone-home.png" alt="iPhone home" width="18%">
  <img src="assets/screenshots/ios/watch-home.png" alt="Apple Watch home" width="18%">
  <img src="assets/screenshots/ios/ipad-conversation.png" alt="iPad conversation" width="22%">
  <img src="assets/screenshots/ios/duo-home.png" alt="iPhone Duo home" width="24%">
</p>
<p align="center"><sub>iPhone · Apple Watch · iPad · iPhone Duo</sub></p>

<p align="center">
  <img src="assets/media/demo-overview.gif" alt="Animated overview of Metasteer Host interfaces" width="82%">
</p>
<p align="center"><sub>10-second interface tour · <a href="assets/media/demo-overview.mp4">MP4 video (240 KB)</a></sub></p>

### Repository pulse

<p align="center">
  <img src="assets/stats/overview.svg" alt="Repository overview: stars, views, downloads, forks, and daily views" width="100%">
</p>

<p align="center">
  <img src="assets/stats/star-history.svg" alt="GitHub star history chart" width="88%">
</p>

<p align="center"><sub>Charts and Shields payloads are generated from GitHub metadata, Releases, and traffic statistics by <code>scripts/update-repo-stats.mjs</code> (<code>npm run stats</code>).</sub></p>

## Download

Both **GitHub** and **GitX** publish the same `v0.0.1` file set. Every release page exposes both download origins so GitHub users can choose the China mirror and GitX users can choose the global source.

| Source | Release page | Repository |
| --- | --- | --- |
| **GitHub** (global, English-first) | [v0.0.1 release](https://github.com/su-jiner/dsh-yuyuan-m/releases/tag/v0.0.1) | [su-jiner/dsh-yuyuan-m](https://github.com/su-jiner/dsh-yuyuan-m) |
| **GitX** (China-first) | [v0.0.1 release](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1) | [metasteer/metasteer-host-plugin](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin) |

### Release assets

| File | GitHub download | GitX (China) download |
| --- | --- | --- |
| macOS installer | [dsh-yuyuan-m-0.0.1-macos.tar.gz](https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/dsh-yuyuan-m-0.0.1-macos.tar.gz) | [dsh-yuyuan-m-0.0.1-macos.tar.gz](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1/downloads/dsh-yuyuan-m-0.0.1-macos.tar.gz) |
| Linux installer | [dsh-yuyuan-m-0.0.1-linux.tar.gz](https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/dsh-yuyuan-m-0.0.1-linux.tar.gz) | [dsh-yuyuan-m-0.0.1-linux.tar.gz](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1/downloads/dsh-yuyuan-m-0.0.1-linux.tar.gz) |
| Windows installer | [dsh-yuyuan-m-0.0.1-windows.zip](https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/dsh-yuyuan-m-0.0.1-windows.zip) | [dsh-yuyuan-m-0.0.1-windows.zip](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1/downloads/dsh-yuyuan-m-0.0.1-windows.zip) |
| Universal installer | [dsh-yuyuan-m-0.0.1-universal.zip](https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/dsh-yuyuan-m-0.0.1-universal.zip) | [dsh-yuyuan-m-0.0.1-universal.zip](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1/downloads/dsh-yuyuan-m-0.0.1-universal.zip) |
| npm plugin package | [dsh-yuyuan-m-0.0.1.tgz](https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/dsh-yuyuan-m-0.0.1.tgz) | [dsh-yuyuan-m-0.0.1.tgz](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1/downloads/dsh-yuyuan-m-0.0.1.tgz) |
| Checksums | [SHA256SUMS-0.0.1.txt](https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/SHA256SUMS-0.0.1.txt) | [SHA256SUMS-0.0.1.txt](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1/downloads/SHA256SUMS-0.0.1.txt) |

Each installer archive contains `manifest.json`, `SHA256SUMS`, `README-INSTALL.md`, the Yuyuan chibi `logo.png`, and the plugin package. Verify downloads with the `SHA256SUMS-0.0.1.txt` from the same release page.

## Quick start

### Option 1 — one-line installer (recommended)

```sh
# macOS / Linux · GitHub
curl -fL -O https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/dsh-yuyuan-m-0.0.1-macos.tar.gz && tar -xzf dsh-yuyuan-m-0.0.1-macos.tar.gz && cd dsh-yuyuan-m-0.0.1-macos && ./install.sh
```

```sh
# macOS / Linux · GitX China mirror
curl -fL -O https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1/downloads/dsh-yuyuan-m-0.0.1-macos.tar.gz && tar -xzf dsh-yuyuan-m-0.0.1-macos.tar.gz && cd dsh-yuyuan-m-0.0.1-macos && ./install.sh
```

```powershell
# Windows: extract dsh-yuyuan-m-0.0.1-windows.zip and run install.cmd
.\install.cmd
```

The installer locates the DeepSeek Harness `dsh` command, chooses the `desktop` profile (or `web` when unavailable), and installs the plugin. Add `--with-setup` to initialize mobile access at the same time. Fully quit and reopen DeepSeek Harness afterward.

### Option 2 — DSH Desktop plugin manager

Open **Plugins → Install from package**, choose the downloaded archive, and restart DeepSeek Harness when prompted. After installation, the **Plugins** list shows the Yuyuan chibi icon and the “驭元” panel entry.

### Option 3 — command line

```sh
dsh plugin --profile web add file:./dsh-yuyuan-m-0.0.1.tgz && dsh plugin --profile web exec dsh-yuyuan-m setup && dsh --profile web
```

`setup` selects and remembers the current LAN address. Settings, certificates, paired devices, and customization files live under `$DSH_HOME/yuyuan-host/`.

### Companion clients

| Client family | Version | Coverage |
| --- | --- | --- |
| iOS / iPadOS / watchOS / iPhone Duo | 0.0.2 (build 2026121705) | iPhone, iPad, Apple Watch, iPhone Duo |
| Android | 0.0.1 | Android phones plus Wear OS / ColorOS / BlueOS / Vela watch bridges |
| HarmonyOS | 0.0.2 | HarmonyOS phones and watches, including legacy HarmonyOS and HarmonyOS NEXT |

The iOS client is distributed through TestFlight internal testing; iOS source is not maintained in this repository. Without an app, open the desktop-generated pairing link in a mobile browser. After pairing, choose LAN or remote access in the client; one computer keeps one pairing record and needs no extra tunnel app on the phone.

## Connection guide

LAN and remote access are merged into one pairing record: the host keeps one device identity per computer, every entry shares device authorization, and clients choose the best path for the current network instead of storing duplicate computers.

### One pairing, automatic path switching

1. The first pairing — over LAN, a remote channel, or account login — writes the same device record. Changing IP, port, or entry later never requires re-pairing.
2. On the same Wi‑Fi, clients prefer LAN. When you leave, they try the configured remote channel and account P2P automatically; when remote fails they return to LAN without overwriting either credential.
3. If a LAN-connected client sees a verified FRP entry or ready account P2P from the host, it asks whether to add outside access. Confirming stores both remote and LAN origins and applies “LAN first, remote fallback”. Pairing from a remote origin also keeps the LAN origin.
4. After account login, gateway API, RPC, `/api/remote.mux` event traffic, and native auth renewal use the P2P data plane and switch between LAN, remote tunnel, and account P2P automatically. The device panel shows the active channel rather than a stale origin address.

### LAN access

1. Put the phone and computer on the same Wi‑Fi, Ethernet, or hotspot network, then open **Mobile access → Connection & pairing** in the lower-left corner of DeepSeek Harness.
2. If the connection master switch is off, enable it, then choose **Generate pairing code / copy**. The panel displays one QR code for the current entry.
3. In the mobile client, select the computer, scan the QR code, or paste the pairing key.
4. Persistent device trust is created after pairing. Future sessions discover and reconnect automatically; switching Wi‑Fi, hotspot, or DHCP address usually needs no re-pairing.

Ports: `dsh web --port` changes the DSH Web upstream port (default `3080`) and the plugin follows automatically; `dsh-yuyuan-m setup --port` changes the mobile HTTPS listener (default `3443`). The pairing QR code includes the actual port.

<details>
<summary>Headless hosts, internal proxies, and extra source networks</summary>

On headless Linux hosts, or when DSH Web is opened through a LAN IP or reverse proxy, the **Mobile access** panel remains available. The management API still accepts only loopback TCP peers (for example a local `socat` or reverse proxy connected to `127.0.0.1`), so the control surface is never exposed to the public internet. Browser `Host` values may be `localhost`, RFC1918, or IPv4 link-local addresses; public IPs and arbitrary domains receive `403`. Reverse proxies must accept only trusted local or intranet requests and must not forward `/api/mobile-access` to the internet. The separate mobile HTTPS listener (default `3443`) serves the mobile UI only.

If you already use a controlled routing network such as WireGuard, see [trusted networks](docs/TRUSTED_NETWORKS.md). It appends explicit source CIDRs only and does not create a VPN, routes, or Windows firewall rules.

</details>

Without an app, choose **Copy pairing link** and open it in a mobile browser. LAN uses a private certificate, so the browser may warn on first visit; continue only after confirming this is your own DSH gateway. Public-certificate remote endpoints should not show certificate warnings; if they do, check the tunnel and certificate instead of ignoring the warning.

Browser pairing uses the 43-character code shown on the desktop panel. Keys beginning with `dsh1.` or `dsh2.` belong to the iOS app and must not be pasted into the browser pairing field. Opening the copied pairing link fills the code automatically; regenerate it on the desktop if it expires.

### Remote access

Remote access is off by default and phones do not need Tailscale, cpolar, cloudflared, or FRP installed. The connection page merges LAN and remote controls into one view: enable the master switch, choose a channel, complete its setup, then enable the remote switch. The remote switch remains locked until the selected channel is ready, and the backend enforces the same per-channel checks.

| Channel | Requirements | Notes |
| --- | --- | --- |
| Tailscale Funnel | Tailscale login and Funnel authorization | Bundled; availability depends on network conditions |
| cpolar | cpolar account and Authtoken | Temporary free addresses may change; free tier is rate-limited |
| cloudflared quick tunnel | No account or domain | Random temporary address; no SSE and limited notifications; testing only |
| cloudflared named tunnel | Cloudflare account and domain | Fixed domain; usually the most stable tunnel |
| Self-hosted FRP | VPS, domain, or public IPv4 | See [self-hosted FRP](docs/SELF_HOSTED_FRP.md) or [attach to existing frps](docs/ATTACH_EXISTING_FRPS.md) |
| Own reverse proxy | Public HTTPS proxy | Plugin provides the authenticated backend; see [self-hosted origin](docs/SELF_HOSTED_ORIGIN.md) |
| Managed Caddy | Domain in Tencent Cloud DNSPod with public inbound access | Plugin manages HTTPS and certificates on Windows / Linux x64; see [managed Caddy](docs/CADDY_MANAGED.md) |

When a channel reports ready, the single pairing code switches to the remote entry and already-paired devices can connect from outside the LAN. For bring-your-own proxy mode, “backend listening” alone is not public readiness — verify public HTTPS and WebSocket connectivity. Temporary addresses can be refreshed by rescanning the current desktop QR code without clearing app data; device tokens never move to a new Origin.

If the page opens but stays on “Reconnecting”, use the [slow connections guide](docs/SLOW_CONNECTIONS.md) to distinguish WebSocket upgrade failures, slow data sync, and heartbeat timeouts.

## How it works

`dsh-yuyuan-m` is four cooperating layers. None of them modifies DeepSeek Harness source files or disables official DSH components.

```mermaid
flowchart LR
  A["Mobile client / browser<br/>iPhone · iPad · Watch · Duo · Android · HarmonyOS"] -->|"LAN HTTPS first · remote fallback"| B["Metasteer Host gateway"]
  B --> C["DSH local API & session event stream"]
  C --> D["DeepSeek Harness runtime"]
  B --> E["Unified pairing, trust & access control"]
  B --> H["Bundled account endpoint (binary)"]
  H -->|"Signaling + P2P relay · chunk-v1"| A
  F["/yym customization & extensions"] --> B
  F --> G["$DSH_HOME/yuyuan-host/"]
  T["Tailscale / cpolar / cloudflared / FRP / origin"] --> B
```

1. **Host plugin layer** — DeepSeek Harness loads `dsh-yuyuan-m` as a Cordis plugin. It registers the control panel, pairing service, local gateway, and mobile bridge. `cordis.patch.yml` only appends this plugin entry, leaving official components such as the adaptive directory picker enabled on every platform.
2. **Pairing and connection layer** — the gateway listens on a dedicated HTTPS port (default `3443`), a remote tunnel, or the account P2P data plane. All entries share one device store and access controller, so one pairing works across LAN, remote channels, and P2P. LAN uses a private CA pinned by the client; public remote entries use system-trusted certificates; self-signed FRP entries pin the remote CA during pairing.
3. **Session bridge layer** — authenticated HTTPS and WebSocket requests proxy to the local DSH API and event stream. Clients see the same sessions, workspaces, messages, tools, and approvals as the desktop, with no separate conversation store.
4. **Bundled service and customization layer** — the account endpoint and server runtime ship as ciphertext plus numeric manifests, and decryption stays inside the Host process. `/yym <task>` hands the current `$DSH_HOME/yuyuan-host/` snapshot to the DSH agent; edits stay inside that state directory.

## Extensions and customization

Run `/yym <request>` in a DSH conversation, for example `/yym switch the mobile interface to a dark theme`. The agent reads the current state of `mobile.css`, `mobile.js`, and installed extensions, then edits only files under `$DSH_HOME/yuyuan-host/`.

- `mobile.css` — mobile style overrides.
- `mobile.js` — mobile script loaded by the paired mobile page.
- `extensions/<id>/` — optional host extensions with `extension.json`, `host.mjs`, and optional mobile assets.
- In-process extensions are the default; worker execution is available for isolation. See [extension workers](docs/EXTENSION_WORKERS.md) and [client modules](docs/CLIENT_MODULES.md).

CSS and JS changes take effect on paired mobile pages within seconds; no page reload is required.

## Security

- Mobile access uses dedicated HTTPS and per-device pairing credentials, separate from ordinary DSH web login.
- The management panel API accepts loopback peers only and is never exposed through the mobile listener or a public reverse proxy.
- Device tokens are scoped to their paired Origin and are not forwarded when a remote address changes.
- The account endpoint and bundled server binary ship only as ciphertext plus numeric manifests; the client UI never displays the server address. Runtime decryption happens inside the Host process. This prevents casual disclosure, not reverse engineering by an operator with full local control.
- Never run untrusted code in `host.mjs`; host extensions inherit the local user's privileges.
- Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## Compatibility

| Area | Supported |
| --- | --- |
| Desktop OS | macOS (Intel / Apple silicon), Windows (x64 / arm64), Linux (x64 / arm64) |
| Node.js | 22 LTS and 24 LTS (CI uses Node 24) |
| DeepSeek Harness | 0.3.0-rc.2 and later compatible 0.3.x releases, including 0.3.0-rc.4 surfaces |
| Mobile clients | iOS / iPadOS / watchOS / iPhone Duo 0.0.2 (2026121705); Android 0.0.1; HarmonyOS 0.0.2 |
| Watch adaptations | Apple Watch, HarmonyOS watches (legacy and NEXT), Wear OS, ColorOS, BlueOS, Vela |
| Mobile browsers | Modern Safari, Chrome, Edge, and Chromium-based WebViews |
| Official component coexistence | `cordis.patch.yml` inserts only `dsh-yuyuan-m`; official directory pickers and other components remain enabled on macOS, Windows, and Linux |
| Plugin manager artwork | Package manifest `icon` + `./icon` export (`256×256`, under 256 KiB) |

## Documentation

- [Documentation index](docs/README.md) — connection, customization, and troubleshooting guides.
- [Release and installation](RELEASE.md) — release artifacts, checksums, and installer details.
- [Branching and review](docs/governance/BRANCHING.md) — branch model, review rules, and release flow.
- [Internationalization](docs/governance/I18N.md) — English-first GitHub and Chinese-first GitX rules.
- [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Support](SUPPORT.md) · [Code of Conduct](CODE_OF_CONDUCT.md).

## Development

```sh
npm ci --ignore-scripts && npm run check:version && node scripts/check-repo-governance.mjs && npm run typecheck && npm test && npm run build
```

Build local release archives:

```sh
npm pack --ignore-scripts && sh installer/build-release.sh
```

Refresh repository charts and badge endpoints locally:

```sh
GH_TOKEN=$(gh auth token) npm run stats
```

## Contributors

See [CONTRIBUTORS.md](CONTRIBUTORS.md).

## License

[AGPL-3.0-only](LICENSE).
