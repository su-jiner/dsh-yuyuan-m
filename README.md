<p align="center">
  <img src="assets/brand/repository-hero-ios.png" alt="Metasteer interface on iPhone, iPad, Apple Watch, and iPhone Duo" width="100%">
</p>
<p align="center"><sub>iPhone, iPad, Apple Watch, and iPhone Duo interface showcase; screenshots use demo data</sub></p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="docs/governance/BRANCHING.md">Branching &amp; review</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="SUPPORT.md">Support</a>
</p>

<h1 align="center">Metasteer Host · dsh-yuyuan-m</h1>

<p align="center">Use DeepSeek Harness from your iPhone, iPad, Apple Watch, or iPhone Duo securely and in real time.</p>

<p align="center">
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/releases/tag/v0.0.1"><img src="https://img.shields.io/badge/version-0.0.1-2563EB" alt="Current version 0.0.1"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-0F172A" alt="AGPL-3.0-only"></a>
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/releases/tag/v0.0.1"><img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux%20%C2%B7%20arm64-111827" alt="Desktop support for macOS, Windows, and Linux including arm64"></a>
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/releases/tag/v0.0.1"><img src="https://img.shields.io/badge/mobile-iPhone%20%7C%20iPad%20%7C%20Apple%20Watch%20%7C%20Duo-2563EB" alt="Mobile support for iPhone, iPad, Apple Watch, and iPhone Duo"></a>
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/releases/tag/v0.0.1"><img src="https://img.shields.io/badge/DeepSeek%20Harness-plugin-22C55E" alt="DeepSeek Harness plugin"></a>
</p>

<p align="center">
  <a href="#what-it-does">What it does</a> ·
  <a href="#download">Download</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#connection-guide">Connection guide</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#security">Security</a> ·
  <a href="#compatibility">Compatibility</a> ·
  <a href="#development">Development</a>
</p>

> `dsh-yuyuan-m` (Metasteer Host) is a **local device-control plugin for DeepSeek Harness** with one codebase for desktop and mobile clients. Desktop support covers macOS (Intel and Apple silicon), Windows (x64 and arm64), and Linux (x64 and arm64); mobile support covers iPhone, iPad, Apple Watch, iPhone Duo, Android, HarmonyOS, and mobile browsers. Every pairing reports the real device name, model, and first-seen time.
>
> **Current version: 0.0.1.** The DSH sidebar and panel show “驭元”, while the package and CLI remain `dsh-yuyuan-m`. The account-service endpoint ships as an integrity-checked binary package; client UI never prints the server address. Pairing data and TLS certificates live in `$DSH_HOME/yuyuan-host/`, so upgrades do not require re-pairing. The repository is public under **AGPL-3.0-only**.

<p align="center">
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/releases/tag/v0.0.1"><img src="assets/brand/yuyuan-chibi-logo.svg" alt="Yuyuan chibi mascot logo" width="84" height="84"></a><br>
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/releases/tag/v0.0.1"><strong>Download release 0.0.1</strong></a><br>
  <sub>macOS / Windows / Linux · GitHub Release assets and SHA256</sub>
</p>

## What it does

- **One workspace everywhere** — continue the same sessions, workspaces, messages, and tools from desktop or mobile.
- **Paired, authenticated access** — dedicated HTTPS with device pairing; the iOS app pins a private LAN CA, public remote endpoints use system-trusted certificates, and self-signed FRP endpoints require pinning the remote CA during pairing.
- **One pairing, multiple paths** — LAN, FRP remote, and account P2P share one device pairing. Prefer direct LAN on the same Wi‑Fi and fall back to a ready remote path when you leave; a logged-in account with an online host is itself a usable remote path even when no FRP remote entry is configured. When the host reports FRP or account P2P readiness while you are on LAN, the client asks whether to keep remote access too; confirming stores both remote and LAN entries without overwriting either.
- **Built-in account service and P2P** — the account endpoint is packed as a binary blob with integrity checks and is never shown in the UI. After account login the client uses the built-in service automatically, and the account P2P channel carries gateway API, RPC, and event-mux traffic to reduce relay usage; the device connection panel shows the real active channel (LAN / remote entry / account P2P) instead of a stale origin address.
- **Device management** — the desktop panel lists real device names, models, and first-seen times; client apps keep every paired computer in one list.
- **Customization without touching DSH source** — run `/yym <request>` in a DSH conversation to customize the mobile interface or add host capabilities under `$DSH_HOME/yuyuan-host/`.
- **Watch-ready clients** — the mobile client family covers Apple Watch, HarmonyOS watches (legacy and HarmonyOS NEXT), and Wear OS / ColorOS / BlueOS / Vela watch adaptations, with account avatar, theme, conversation details, approval prompts, and voice input where the platform supports them.

## Download

Both GitHub and GitX publish `v0.0.1` with identical version notes, assets, and checksums.

| Source | Release page | Notes |
| --- | --- | --- |
| GitHub (global) | <https://github.com/su-jiner/dsh-yuyuan-m/releases/tag/v0.0.1> | English-first repository and release notes |
| GitX (China) | <https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1> | China-first release repository that also serves as the Host plugin distribution repo |

### Release assets

| Asset | GitHub | GitX (China mirror) |
| --- | --- | --- |
| macOS package | [dsh-yuyuan-m-0.0.1-macos.tar.gz](https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/dsh-yuyuan-m-0.0.1-macos.tar.gz) | [dsh-yuyuan-m-0.0.1-macos.tar.gz](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1/downloads/dsh-yuyuan-m-0.0.1-macos.tar.gz) |
| Linux package | [dsh-yuyuan-m-0.0.1-linux.tar.gz](https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/dsh-yuyuan-m-0.0.1-linux.tar.gz) | [dsh-yuyuan-m-0.0.1-linux.tar.gz](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1/downloads/dsh-yuyuan-m-0.0.1-linux.tar.gz) |
| Windows package | [dsh-yuyuan-m-0.0.1-windows.zip](https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/dsh-yuyuan-m-0.0.1-windows.zip) | [dsh-yuyuan-m-0.0.1-windows.zip](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1/downloads/dsh-yuyuan-m-0.0.1-windows.zip) |
| Universal package | [dsh-yuyuan-m-0.0.1-universal.zip](https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/dsh-yuyuan-m-0.0.1-universal.zip) | [dsh-yuyuan-m-0.0.1-universal.zip](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1/downloads/dsh-yuyuan-m-0.0.1-universal.zip) |
| Checksums | [SHA256SUMS-0.0.1.txt](https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/SHA256SUMS-0.0.1.txt) | [SHA256SUMS-0.0.1.txt](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1/downloads/SHA256SUMS-0.0.1.txt) |

Each archive contains `manifest.json`, `SHA256SUMS`, `README-INSTALL.md`, the Yuyuan chibi mascot `logo.png`, and the plugin package itself.

## Quick start

### Option 1: one-step release installer (recommended)

```sh
# macOS / Linux
curl -fL -O https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/dsh-yuyuan-m-0.0.1-macos.tar.gz
tar -xzf dsh-yuyuan-m-0.0.1-macos.tar.gz
cd dsh-yuyuan-m-0.0.1-macos && ./install.sh
```

```powershell
# Windows: extract dsh-yuyuan-m-0.0.1-windows.zip, then double-click install.cmd
```

The installer locates the DeepSeek Harness `dsh` command, selects the `desktop` profile (or `web` when unavailable), and installs the plugin. Add `--with-setup` to initialize mobile access at the same time. Fully quit and reopen DeepSeek Harness after installation.

### Option 2: DSH Desktop plugin page

Open **Plugin management → Install from package**, select the downloaded package, and restart DSH when prompted.

### Option 3: command line

```powershell
dsh plugin --profile web add file:./dsh-yuyuan-m-0.0.1.tgz
dsh plugin --profile web exec dsh-yuyuan-m setup
dsh --profile web
```

`setup` selects and remembers the current LAN address. Settings, certificates, paired devices, and customization files are stored in `$DSH_HOME/yuyuan-host/`.

### Mobile clients

| Client | Current version | Coverage |
| --- | --- | --- |
| iOS / iPadOS / watchOS / iPhone Duo | 0.0.2 (build 2026121705) | iPhone, iPad, Apple Watch, iPhone Duo |
| Android client family | 0.0.1 | Android phones and Wear OS / ColorOS / BlueOS / Vela watch adaptations |
| HarmonyOS client family | 0.0.2 | HarmonyOS phones and watches, including legacy HarmonyOS and HarmonyOS NEXT adaptations |

The iOS client is distributed through TestFlight internal testing. The iOS source is not maintained in this repository. You can also open the pairing link generated by the desktop panel in a mobile browser without installing an app. After pairing, choose LAN or remote access in the client; one computer keeps one pairing record, and the phone does not need an extra tunnel client.

## Connection guide

LAN and remote access are merged into one pairing record. The host keeps a single device identity per computer and all entries share device authorization; the client picks the best path for the current network instead of saving duplicate computers.

### One pairing, path switching

1. The first pairing — over LAN, FRP remote, or account login — creates the same device record. Changing IP, port, or entry later never requires re-pairing.
2. Prefer LAN on the same Wi‑Fi. When you leave, try the remote entry and account P2P automatically, falling back between them without showing an error to the user; if remote fails, return to LAN without overwriting either credential.
3. If the client is connected over LAN and sees a verified FRP entry or ready account P2P from the host, it asks whether to add outside access. Confirming keeps both the remote and LAN origins and applies “LAN first, remote fallback”. Starting from a remote pairing also keeps the LAN entry.
4. After account login or remote-access consent, gateway API, RPC, `/api/remote.mux` event traffic and native auth renewal can all be carried over the P2P data plane, switching automatically between LAN, FRP and account P2P (including returning to LAN when it becomes reachable again). The iOS client has no embedded browser: its console is fully native, so P2P covers every request. `remote/status` also returns `hostInstanceId` so a session paired through FRP maps back to the same account P2P host. Account P2P is shown as “账号 P2P · 无固定地址” because it has no fixed endpoint, while LAN and FRP entries show their addresses.

### LAN access

1. Connect the phone and computer to the same Wi-Fi, Ethernet, or hotspot network, then open **Mobile access → LAN** in the lower-left corner of DeepSeek Harness.
2. If LAN access is off, enable it, then choose **Generate and copy key**; the panel displays a pairing QR code.
3. In the mobile client, scan for the computer, select it, and scan the QR code or paste the pairing key.
4. After pairing, persistent device trust is established. Future sessions discover and reconnect automatically; switching Wi-Fi, hotspot, or DHCP address usually does not require re-pairing.

Ports: `dsh web --port` changes the DSH Web upstream port (default `3080`) and the plugin follows automatically; `dsh-yuyuan-m setup --port` changes the mobile HTTPS listener (default `3443`). The pairing QR code includes the actual port.

<details>
<summary>Headless hosts, internal proxies, and extra source networks</summary>

On headless Linux hosts, or when DSH Web is opened through a LAN IP or reverse proxy, the **Mobile access** control panel remains available. The management API still requires the TCP peer to be loopback (for example a local `socat` or reverse proxy connected to `127.0.0.1`); it never exposes the control panel to the public internet. Browser `Host` values may be `localhost`, RFC1918, or IPv4 link-local addresses; public IPs and arbitrary domains still receive `403`. Reverse proxies must only accept trusted local or intranet requests and must not forward `/api/mobile-access` to the internet. The separate mobile HTTPS listener (default `3443`) serves the mobile UI only.

If you already use a controlled routing network such as WireGuard, see [trusted networks](docs/TRUSTED_NETWORKS.md). It appends explicit source CIDRs only and does not create a VPN, routes, or Windows firewall rules.

</details>

Without an app, choose **Copy pairing link** and open it in a mobile browser. LAN uses a private certificate, so the browser may warn on first visit; continue only after confirming this is your own DSH gateway. Public-certificate remote endpoints should not show certificate warnings; if they do, check the tunnel and certificate instead of ignoring the warning.

Browser pairing uses the 43-character pairing code shown on the desktop panel. Keys starting with `dsh1.` or `dsh2.` are for the iOS app and must not be pasted into the browser pairing field. Prefer opening the copied pairing link, which fills the code automatically; regenerate it on the desktop if it expires.

### Remote access

Remote access is off by default and the phone does not need Tailscale, cpolar, cloudflared, or FRP installed. Remote services may have bandwidth or connection limits:

- [cpolar free plan](https://svip.cpolar.com/pricing): currently 1 Mbps.
- [Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel#requirements-and-limitations): has non-configurable bandwidth limits.
- cloudflared quick tunnels are free, use random addresses, and are rate-limited; Cloudflare positions them for development and testing.

| Channel | Requirements | Notes |
| --- | --- | --- |
| cpolar | cpolar account and Authtoken | Temporary free addresses may change; free tier is heavily rate-limited |
| cloudflared quick tunnel | No account or domain | Random temporary address; no SSE and limited instant notifications; testing only |
| cloudflared named tunnel | Cloudflare account and domain | Fixed domain; usually the most stable long-term tunnel |
| Tailscale Funnel | Tailscale login and Funnel authorization | Availability depends on network conditions |
| Self-hosted FRP | VPS, domain, or public IPv4 | Deploy with [self-hosted FRP](docs/SELF_HOSTED_FRP.md) or [attach to existing frps](docs/ATTACH_EXISTING_FRPS.md) |
| Own reverse proxy | Public HTTPS proxy | Plugin provides the authenticated backend; see [self-hosted origin](docs/SELF_HOSTED_ORIGIN.md) |
| Managed Caddy | Domain managed by Tencent Cloud DNSPod with public inbound access | Plugin manages HTTPS and certificates on Windows / Linux x64; see [managed Caddy](docs/CADDY_MANAGED.md) |

1. Open **Mobile access → Remote** in the lower-left corner of DeepSeek Harness, choose a channel, and complete sign-in or configuration.
2. When the status becomes “Remote access ready”, choose **Generate remote pairing QR code**. For bring-your-own proxy mode, “backend listening” does not mean public access is ready; verify public HTTPS and WebSocket connectivity.
3. In the mobile client, scan the current QR code to pair; public-certificate endpoints can also be opened in a mobile browser. Remote pairing and LAN pairing share the same device record.
4. Future sessions reconnect with the saved address and credentials. When a temporary address changes, rescan the current desktop QR code to verify the new address without clearing app data; old device tokens are never sent to a new Origin.

If the page opens but stays on “Reconnecting”, distinguish WebSocket upgrade failures, slow data sync, and heartbeat timeouts as described in [slow connections](docs/SLOW_CONNECTIONS.md).

## How it works

`dsh-yuyuan-m` is built as four cooperating layers. None of them modifies DeepSeek Harness source code or blocks official DSH components.

```mermaid
flowchart LR
  A["Mobile client / browser"] -->|"LAN HTTPS first, FRP / P2P remote fallback"| B["dsh-yuyuan-m gateway"]
  B --> C["DSH local API & session event stream"]
  C --> D["DeepSeek Harness desktop/web runtime"]
  B --> E["Unified pairing, trust & access control"]
  B --> H["Built-in account endpoint (binary)"]
  H -->|"Account signaling + P2P data plane"| A
  F["/yym customization & extensions"] --> B
  F --> G["$DSH_HOME/yuyuan-host/"]
```

1. **Host plugin layer** — DeepSeek Harness loads `dsh-yuyuan-m` as a Cordis plugin. It registers the control panel, pairing service, and local gateway, and appends only its own entry in `cordis.patch.yml` so official components such as the adaptive directory picker remain enabled and choose their own platform implementation.
2. **Pairing and connection layer** — the gateway listens on a dedicated HTTPS port (default `3443`), a remote tunnel, or the account P2P data plane. All entries share one device store and access controller, so one pairing switches across LAN, FRP, and P2P. LAN uses a private CA pinned by the client; public remote endpoints use system-trusted certificates; self-signed FRP endpoints require pinning the remote CA during pairing.
3. **Session bridge layer** — authenticated HTTPS and WebSocket requests are proxied to the local DSH API and event stream. The client therefore sees the same sessions, workspaces, messages, tools, and approvals as the desktop, with no separate copy of conversation state.
4. **Built-in service and customization layer** — the account-service endpoint is packed with an integrity-checked binary blob and numeric key shares; decryption happens only inside the Host process and the UI never echoes the address. `/yym <task>` steers the DSH agent with the current customization snapshot for `$DSH_HOME/yuyuan-host/`; changes stay inside the plugin state directory and never edit DSH source files.

## Extensions and customization

Run `/yym <request>` in a DSH conversation, for example `/yym switch the mobile interface to a dark theme`. The agent receives the current state of `mobile.css`, `mobile.js`, and installed extensions, then edits only files under `$DSH_HOME/yuyuan-host/`.

- `mobile.css` — mobile style overrides.
- `mobile.js` — mobile script loaded by the paired mobile page.
- `extensions/<id>/` — optional host extensions with `extension.json`, `host.mjs`, and optional mobile assets.
- In-process extensions are the default; worker execution is available for isolation. See [extension workers](docs/EXTENSION_WORKERS.md) and [client modules](docs/CLIENT_MODULES.md) for advanced configuration.

Changes take effect on paired mobile pages within seconds; a page reload is not required for CSS/JS updates.

## Security

- Mobile access uses dedicated HTTPS and per-device pairing credentials, separate from ordinary DSH web login credentials.
- The management panel API accepts loopback peers only and is never exposed through the mobile listener or a public reverse proxy.
- Device tokens are scoped to their paired Origin and are not forwarded when a remote address changes.
- The account endpoint and bundled server binary ship only as ciphertext plus numeric manifests, and the client UI never displays the server address. Runtime decryption happens inside the Host process; this prevents casual disclosure, not absolute reverse-engineering by an operator who fully controls the machine.
- Never place untrusted code in `host.mjs`; host extensions run with the local user's privileges.
- Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## Compatibility

| Area | Supported |
| --- | --- |
| Desktop OS | macOS (Intel / Apple silicon), Windows (x64 / arm64), Linux (x64 / arm64) |
| Node.js | 22 LTS and 24 LTS (CI uses Node 24) |
| DeepSeek Harness | 0.3.0-rc.2 and later compatible 0.3.x releases |
| Mobile clients | iOS / iPadOS / watchOS / iPhone Duo 0.0.2 (2026121705); Android 0.0.1; HarmonyOS 0.0.2 |
| Wearable adaptations | Apple Watch, HarmonyOS watches (legacy and NEXT), Wear OS, ColorOS, BlueOS, Vela |
| Mobile browsers | Modern Safari, Chrome, Edge, and Chromium-based WebViews |
| Official component coexistence | `cordis.patch.yml` inserts only `dsh-yuyuan-m`; official directory pickers and other components stay enabled on every platform |

## Development

```sh
npm ci --ignore-scripts
npm run check:version
node scripts/check-repo-governance.mjs
npm run typecheck
npm test
npm run build
```

To build local release archives:

```sh
npm pack --ignore-scripts
sh installer/build-release.sh
```

See [CONTRIBUTING.md](CONTRIBUTING.md), [RELEASE.md](RELEASE.md), and [docs/README.md](docs/README.md) for governance, branching, release, and architecture details.

## Contributors

See [CONTRIBUTORS.md](CONTRIBUTORS.md).

## License

[AGPL-3.0-only](LICENSE).
