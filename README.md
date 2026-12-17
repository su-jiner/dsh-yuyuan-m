<p align="center">
  <img src="assets/brand/repository-hero-ios.png" alt="Metasteer interface on iPhone, iPad, Apple Watch, and iPhone Duo" width="100%">
</p>
<p align="center"><sub>iPhone, iPad, Apple Watch, and iPhone Duo interface showcase; App Store screenshots use demo data</sub></p>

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
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/releases"><img src="https://img.shields.io/badge/version-0.4.4-2563EB" alt="Current version 0.4.4"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-0F172A" alt="AGPL-3.0-only"></a>
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/releases"><img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux%20%C2%B7%20arm64-111827" alt="Desktop support for macOS, Windows, and Linux including arm64"></a>
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/releases"><img src="https://img.shields.io/badge/mobile-iPhone%20%7C%20iPad%20%7C%20Apple%20Watch%20%7C%20Duo-2563EB" alt="Mobile support for iPhone, iPad, Apple Watch, and iPhone Duo"></a>
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/releases"><img src="https://img.shields.io/badge/DeepSeek%20Harness-plugin-22C55E" alt="DeepSeek Harness plugin"></a>
  <a href="https://awesome-dsh-plugin.com/awesome-dsh-plugin"><img src="https://awesome-dsh-plugin.com/badge.svg" alt="Awesome DSH Plugin"></a>
</p>

<p align="center">
  <a href="#what-it-does">What it does</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#connection-guide">Connection guide</a> ·
  <a href="#extensions-and-customization">Extensions</a> ·
  <a href="#device-management">Devices</a> ·
  <a href="#third-party-plugin-compatibility">Compatibility</a> ·
  <a href="#security">Security</a> ·
  <a href="#compatibility-1">Support matrix</a> ·
  <a href="#development">Development</a> ·
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/releases">Releases</a>
</p>

> dsh-yuyuan-m (Metasteer Host) is a **local device-control plugin for DeepSeek Harness** with one codebase across clients: desktop support covers macOS (Intel and Apple silicon), Windows (x64 and arm64), and Linux (x64 and arm64); mobile support covers iPhone, iPad, Apple Watch, iPhone Duo, Android, HarmonyOS, and mobile browsers. The iOS client is currently **0.0.2 (build 2026121701)**, distributed through TestFlight internal testing. Every pairing reports the real device name and model.
>
> **Current version: 0.4.4.** The package was renamed from `yuyuan-host` to `dsh-yuyuan-m`; the DSH sidebar and panel title show “驭元” while the package and CLI remain `dsh-yuyuan-m`. To preserve paired devices and TLS certificates, the state directory stays `~/.dsh/yuyuan-host`, so upgrades do not require re-pairing. “Plugin management → Connected devices” shows real device names, models, and first-seen times, while the remote panel offers Tailscale / cpolar / cloudflared / self-hosted FRP. [Download and updates](https://github.com/su-jiner/dsh-yuyuan-m/releases). The repository became public on 2026-12-15 under **AGPL-3.0-only**. Since 0.3.1 the access panel uses a warm-paper console with left navigation and a single workspace, and bundles the production server endpoint and encrypted server binary.
>
> **Package name:** `dsh-yuyuan-m`. Upgrading from older releases removes `dsh-mobile-apple` or `yuyuan-host` before installing `dsh-yuyuan-m`; existing pairing data is still read from `~/.dsh/yuyuan-host`, and old and new packages never register the gateway at the same time.

<p align="center">
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/releases"><img src="assets/brand/app-icon-rounded.svg" alt="Metasteer app icon" width="72" height="72"></a><br>
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/releases"><strong>Download release 0.4.4</strong></a><br>
  <sub><a href="https://github.com/su-jiner/dsh-yuyuan-m/releases">macOS / Windows / Linux · GitHub Release assets and SHA256</a></sub>
</p>

dsh-yuyuan-m lets iPhone, iPad, Apple Watch, iPhone Duo, or a mobile browser connect to your computer over LAN or an optional remote channel — Tailscale Funnel, cpolar, cloudflared, self-hosted FRP, or your own reverse proxy — and continue using the same sessions, workspaces, messages, and tools. The desktop panel controls LAN and remote access independently and manages pairing authorization separately; the iOS app lists all paired computers and shows each phone's name, model, and first-seen time under “Connected devices”. The plugin does not modify DeepSeek Harness source code.

Mobile access uses dedicated HTTPS and device pairing. The iOS app pins a private LAN CA, public remote endpoints use system-trusted certificates, and self-signed FRP endpoints require pinning the remote CA during pairing.

You can also customize the mobile UI from a DSH conversation with `/mobile <request>`.

## What it does

- **Continue desktop work on your phone**: the same sessions, workspaces, messages, and tools, synchronized in real time.
- **Customize the mobile UI by chatting**: describe layout, interaction, or feature requests in a DSH conversation; mobile pages usually refresh after files change.
- **Purpose-built touch layouts**: session drawer, tool details, settings, question cards, and composer are reorganized for phones, tablets, and watches. The iOS app follows the system language (Simplified Chinese, English, Italian, German, Spanish, French, Japanese, Russian); the plugin UI follows the DSH language.
- **Multiple remote channels**: Tailscale, cpolar, cloudflared quick/named tunnels, self-hosted FRP, or your own reverse proxy. Windows/Linux x64 can also use plugin-managed Caddy HTTPS and certificates.
- **Pairing and multi-device management**: pair once by QR code, link, or key; connections usually recover after switching Wi-Fi, hotspot, or IP. The app shows LAN and remote computers in one list, checks reachability periodically, and supports switching, re-pairing, or deleting local records.
- **One-click diagnostics and allowlisting**: inspect versions, gateway, interfaces, firewall, and remote channel, and generate a redacted report. Blocked third-party plugin connections can be allowed by exact path.
- **Task system notifications**: task completion and pending-input alerts use iOS system notifications, enabled under DSH “General settings” in the app; lock-screen text is redacted.
- **Clear device history**: desktop “Manage paired devices” lists each phone's name, model (iPhone 18 Pro, iPad Pro 13-inch (M5), Apple Watch Series 12, and so on), first-seen time, and expiry; legacy records without a model are labeled explicitly rather than guessed.
- **Defense in depth**: private CA on LAN, trusted HTTPS on public remote endpoints, and pinned CA for self-signed FRP. Credentials stay in the iOS Keychain, device tokens are sent only to their exact Origin, and third-party WebSocket paths are blocked by default.

Paired devices can operate DeepSeek Harness on your computer and must be treated as fully trusted. Enable LAN access only on trusted networks, use a reliable HTTPS channel for remote access, and revoke the device from the desktop immediately if a phone is lost.

## Quick start

Install the plugin on your computer first, then pair the iOS app or a mobile browser. Choose the installation method that matches your DeepSeek Harness setup.

### Option 1: One-step release archive (recommended)

Download the archive for your platform from [Releases](https://github.com/su-jiner/dsh-yuyuan-m/releases) — **no login required**:

| Platform | Archive | Action |
|---|---|---|
| macOS | `dsh-yuyuan-m-0.4.4-macos.tar.gz` | Extract and run `./install.sh` |
| Linux | `dsh-yuyuan-m-0.4.4-linux.tar.gz` | Extract and run `./install.sh` |
| Windows | `dsh-yuyuan-m-0.4.4-windows.zip` | Extract and double-click `install.cmd` |
| Any | `dsh-yuyuan-m-0.4.4-universal.zip` | Contains scripts and plugin package for all three platforms |

The installer locates DeepSeek Harness `dsh`, chooses the `desktop` profile (falling back to `web`), and installs the plugin. After installation, **fully quit and reopen DeepSeek Harness**.

### Option 2: DSH Desktop plugin page

Open the app's **Plugins** page, install the local `.tgz`, and enable `dsh-yuyuan-m`; then open **Mobile access** to configure LAN or remote access. Desktop profiles are managed by the app, so the `--profile` commands below do not apply.

After installing or updating, quit Desktop from the application menu and reopen it normally; there is no need to clear sessions or pairing data.

### Option 3: Command line

```powershell
dsh plugin --profile web add file:./dsh-yuyuan-m-0.4.4.tgz
dsh plugin --profile web exec dsh-yuyuan-m setup
dsh --profile web
```

<details>
<summary>Using a DeepSeek Harness source checkout</summary>

Run inside the DeepSeek Harness source directory:

```powershell
pnpm install
pnpm dsh plugin --profile web add file:./dsh-yuyuan-m-0.4.4.tgz
pnpm dsh plugin --profile web exec dsh-yuyuan-m setup
pnpm dsh --profile web
```

The first time you open “Mobile access”, the page lists the computer's current networks; after confirming the interface, the plugin generates a private certificate and configures LAN access. Restart DSH once as prompted; no separate terminal `setup` run is required.

</details>

`setup` selects and remembers the current LAN interface automatically, and usually recovers after Wi-Fi, hotspot, or IP changes; use `--address 192.168.x.x` only when automatic selection fails. Settings, certificates, devices, and custom files live under `$DSH_HOME/yuyuan-host/`.

### Install the mobile app

The iOS client is currently **0.0.2 (build 2026121701)**. The main app bundles iPhone, iPad, Apple Watch, and iPhone Duo interfaces, and 0.0.2 has been distributed through TestFlight internal testing. iOS source code is not maintained in this repository; without the app you can still open the pairing link in a mobile browser. Then follow the [connection guide](#connection-guide) for LAN or remote access; no extra tunnel client is needed on the phone.

| Device | Current version | Form factor |
| --- | --- | --- |
| iPhone | 0.0.2 | Bottom three tabs, session drawer, and QR pairing |
| iPad | 0.0.2 | Fixed sidebar and three-column sessions |
| Apple Watch | 0.0.2 | Standalone watchOS app for status, approvals, and sessions |
| iPhone Duo | 0.0.2 | Adaptive cover screen and fully expanded three-column layout |

The plugin checks for new versions when loaded in the desktop UI and shows “Update plugin” next to the access panel title when an update exists; restart DSH after installing. Locally developed packages are not overwritten automatically, and the iOS app does not actively check or push version updates.

## Connection guide

LAN and remote access are two independent connections. Prefer LAN when you are near the computer for the lowest latency; enable remote access when you leave the current network. The desktop manages each switch and pairing authorization separately, while the iOS app groups all paired computers in one device list.

### LAN access

Suitable for the same Wi-Fi, Ethernet, or phone hotspot — the default and simplest connection.

1. Connect the phone and computer to the same LAN, then open **Mobile access → LAN** in the lower-left corner of DeepSeek Harness.
2. If LAN access is off, click **Enable LAN access**, then **Generate and copy key**; the panel displays a pairing QR code.
3. In the iOS app, open **LAN access**, scan for the computer and tap the device, then scan the QR code or paste the pairing key.
4. Pairing establishes persistent device trust. The app discovers and connects automatically later, and switching Wi-Fi, hotspot, or DHCP address usually does not require re-pairing.

Port notes: `dsh web --port` changes the DSH Web upstream port (default 3080) and the plugin follows it automatically; `dsh-yuyuan-m setup --port` changes the Mobile HTTPS listener port (default 3443), and the pairing QR code includes the actual port.

<details>
<summary>Headless hosts, intranet proxies, and extra source subnets</summary>

On a headless Linux host, or when DSH Web is opened through a LAN IP or reverse proxy, the lower-left **Mobile access** management endpoint remains available. The management API still requires the TCP peer to be loopback on the local machine (for example, local `socat` or a reverse proxy connecting to `127.0.0.1`) and never exposes the plugin to the public Internet. Browser Host values may be `localhost`, RFC1918, or IPv4 link-local addresses; public IPs and arbitrary domains still return 403. Reverse proxies must only be open to trusted local or intranet requests and must never forward `/api/mobile-access` publicly. The separate HTTPS entry used by phones (default 3443) serves the mobile UI, not the desktop management endpoint.

If you already have a controlled routed network such as WireGuard, the plugin supports [extra trusted subnets](docs/TRUSTED_NETWORKS.en.md). It only appends explicit source CIDRs; it does not create a VPN or routes, and does not modify Windows Firewall automatically.

</details>

You can also access without installing the app: click **Copy pairing link** and open it in a mobile browser. LAN uses a private certificate, so the browser may warn on first visit; continue only after confirming this is your own DSH gateway. Public-certificate remote endpoints should not show certificate warnings — if they do, inspect the channel and certificate rather than ignoring the warning.

The mobile browser pairing and reconnect pages follow the browser's `Accept-Language` (Simplified Chinese, English, or Italian); the iOS app follows the system language. The plugin control panel inside DSH continues to follow the current DSH language.

When pairing manually in a browser, enter the 43-character pairing code shown on the computer. Keys beginning with `dsh1.` or `dsh2.` are iOS app keys and must not be entered in the browser pairing box. Prefer the copied pairing link — it fills the code automatically; regenerate it on the computer if expired.

### Remote access

Use remote access when your phone leaves the computer's network. It is off by default; the phone does not need Tailscale, cpolar, cloudflared, or FRP installed separately.

Remote services may be limited by bandwidth and connection quotas: [cpolar free plan](https://svip.cpolar.com/pricing) is currently 1 Mbps, [Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel#requirements-and-limitations) also has non-configurable bandwidth limits, and cloudflared quick tunnels are free from Cloudflare with random addresses and rate limits. dsh-yuyuan-m improves responsiveness with gzip for static assets, persistent WebSocket connections, and on-demand top loading; session history window and pagination size are controlled by DSH, and the plugin cannot raise provider limits.

If the page opens but stays on “Reconnecting”, first distinguish WebSocket upgrade failures, slow data sync, and heartbeat timeouts as described in the slow-link and reconnect guide (`docs/SLOW_CONNECTIONS.en.md`). Version 0.5.4 also provides exact-path WebSocket compression, off by default; long sessions or metered networks can try it per the guide and compare actual transfer volume.

The references below come from the maintainer's long-term use in mainland China, not universal benchmarks; actual performance depends on your carrier, network, and plan — test on your own mobile network.

| Channel | Requirements | Address traits and caveats | Maintainer experience |
| --- | --- | --- | --- |
| cpolar | cpolar account and authtoken | Free temporary address may change | Free plan is noticeably rate-limited; daily loading and sync feel poor |
| cloudflared quick tunnel | No account or domain | Temporary random address; no SSE and [limited instant notifications](docs/CLOUDFLARE_TUNNEL.en.md#quick-tunnel-feature-limits); [officially intended for testing](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) | Frequently disconnects in long-term use for unconfirmed reasons; use only temporarily or for tests |
| cloudflared named tunnel | Cloudflare account and domain | Stable domain; [configuration guide](docs/CLOUDFLARE_TUNNEL.en.md) | Most stable channel in long-term use; try this first if you own a domain |
| Tailscale Funnel | Tailscale login and Funnel permission | Real availability depends on the network | Often needs a proxy helper on some networks and may still fail; not every user needs a proxy |
| Self-hosted FRP | Existing VPS, domain, or real public IPv4 | Server management required; [deploy](docs/SELF_HOSTED_FRP.en.md) or [attach existing frps](docs/ATTACH_EXISTING_FRPS.en.md) | Deployment and resources are more controllable; stability depends on VPS routing, config, and operations |
| Own reverse proxy | Existing public HTTPS proxy | Plugin provides only the private authenticated backend; [guide](docs/SELF_HOSTED_ORIGIN.en.md) | Reuse your existing proxy stack; stability depends on proxy, routing, and operations |
| Managed Caddy | Domain managed by Tencent Cloud DNSPod and public inbound | Plugin manages HTTPS and certificates; Windows/Linux x64; [guide](docs/CADDY_MANAGED.en.md) | Does not provide NAT traversal; verify inbound ports and mapping yourself; cloudflared users need not migrate |

1. Open **Mobile access → Remote** in the lower-left corner of DeepSeek Harness, choose a channel from the table, and complete login or configuration.
2. Once status shows “Remote access ready”, click **Generate remote pairing QR code**. In reverse-proxy mode, “backend listening” does not mean public readiness; confirm public HTTPS and WebSocket work first.
3. In the iOS app choose **Remote access** and scan the current QR code to pair; public-certificate endpoints can also be opened in a mobile browser.
4. The app reconnects automatically with the saved address and credentials. If a temporary address changes, scan the computer's current QR code to verify the new address without clearing app data; old device tokens are not sent to the new Origin.

<details>
<summary>Per-channel installation and login steps</summary>

After selecting a channel in the panel:
   - **Tailscale Funnel**: click **Enable remote access**, complete one Tailscale login on the official page, allow Funnel as prompted, and return to DSH to wait for readiness.
   - **cpolar**: click **Install official component**, sign in to the cpolar console for an authtoken, paste it, and click **Save and connect**. The component downloads into the plugin-private directory only after confirmation; free temporary addresses may change after DSH or cpolar restarts.
   - **Self-hosted FRP (advanced)**: with an existing VPS, expand **Self-hosted connection** and fill in frps details plus the public HTTPS domain or real public IPv4. You can copy a restricted frps + Caddy template for manual deployment or deploy with an SSH key on Ubuntu/Debian + systemd; password login is not supported. If you already run custom Caddy sites, deploy manually and merge the import as described in the guide. Verify the host fingerprint in the VPS console before deploying or cleaning up. Local `frpc` is downloaded and verified on demand; clean up VPS files separately. Requires iOS App 0.3.3 or later; see the [self-hosted FRP guide](docs/SELF_HOSTED_FRP.en.md) for certificates, ports, and steps.
   - **Own reverse proxy**: expand **Self-hosted connection → Own reverse proxy**, enter the public HTTPS URL (custom ports supported), private listen IPv4, separate HTTP backend port (default 3444), and proxy source CIDR, then click **Save and start backend**. Suitable for existing Lucky/Nginx/Caddy setups without a tunnel component; requires iOS App 0.4.0 or later. See the [reverse proxy guide](docs/SELF_HOSTED_ORIGIN.en.md).
   - **Managed Caddy**: choose **Managed Caddy** under **Self-hosted connection → Own reverse proxy**, click **Install managed Caddy** and confirm the download. Enter the public HTTPS URL, Tencent Cloud DNSPod credentials, and local HTTPS listen port, then click **Save and start Caddy**. Requires a domain and reachable public inbound; it cannot bypass CGNAT. See the [managed Caddy guide](docs/CADDY_MANAGED.en.md) for port mapping and full steps.
   - **cloudflared quick tunnel**: click **Install official component**; after confirmation the plugin downloads a pinned version from the official release page into its private directory and requests a temporary public address (quick tunnel) — **no registration or login**. Good for users who do not want an account; the quick-tunnel address changes on every reconnect, has rate limits and no availability guarantee, and is officially positioned for testing. Do not use it for production access that must remain reachable; it is only for temporary or validation scenarios.
   - **cloudflared named tunnel**: with a Cloudflare account and domain, switch tunnel type to **Named tunnel**, enter the connector token, public domain, and local forward port for a stable address across restarts (the token stays in the private directory and is passed to cloudflared only via environment variables). See [Cloudflare named tunnel](docs/CLOUDFLARE_TUNNEL.en.md).

</details>

<details>
<summary>Remote notifications, server operations, and security limits</summary>

> **Remote notifications**: browser `Notification` permission is granted per Origin and web system notifications appear only on the device running that page. iOS app task reminders are a separate 0.4.0 feature that must be enabled in the app under DSH **Settings → General settings**, and depend on the WebView page remaining alive; they are not a general background push service. For reliable background push, use a server-side webhook or bot channel you already run.

Funnel runtime components bind the public listener lifecycle to the parent process and restricted control channel; when the parent exits, the control channel closes, or access is explicitly stopped, the current generation ends and resources are cleaned up. Unfiled domains on mainland China VPS instances may be blocked by the cloud provider; use public IPv4 mode in that case. The plugin verifies pinned components downloaded on demand; locally managed configs and binaries stay in `$DSH_HOME/yuyuan-host/` and can be cleaned from the panel. Files on the VPS must be cleaned separately per the self-hosted guide.

Managed self-hosted FRP deployments use an HTTP vhost pointing at the DSH loopback gateway: the plaintext vhost on the VPS allows loopback access only, while Caddy provides public HTTPS. Version 0.4.6 adds “attach existing frps”, which neither installs nor modifies the server; the public-CA path still needs a restricted HTTP vhost and Caddy, while the self-signed path uses frps TCP passthrough to the computer's HTTPS gateway and requires a 0.4.6 iOS app to pin the CA during pairing. The self-signed path currently targets public IPv4 and older apps do not support it; neither path opens arbitrary FRP configuration. `proxyBindAddr` in frps is a global proxy listen setting and must not be changed for a new TCP entry while ignoring existing plaintext vhosts. See the [attachment guide](docs/ATTACH_EXISTING_FRPS.en.md).

The own-reverse-proxy HTTP backend must stay on a trusted private network; **do not map it to the public Internet, and do not bypass it to connect directly to DSH or LAN port 3443**. The source CIDR matches the proxy's direct TCP peer and does not trust forwarded headers; the proxy must preserve the external Host (including port), Origin, Cookie, and WebSocket headers. Clearing proxy configuration does not delete paired remote devices.

See [Compatibility](#compatibility-1) for OS and component support. Locally managed binaries, credentials, and configs can be cleaned from the panel; VPS files must be cleaned separately per the relevant guide.

</details>

## Extensions and customization

Type `/mobile <request>` in a DSH conversation and the current session's agent handles the customization; after files change, mobile pages usually refresh within seconds. For example:

```text
/mobile make the mobile UI look like an old terminal, with messages scrolling line by line like terminal output
```

You can also let the mobile UI call desktop capabilities, such as live machine monitoring:

```text
/mobile add a cyberpunk computer monitor panel to mobile, showing real-time CPU, memory, and disk usage
```

`/mobile` hands the request to the DSH conversation agent, which edits files under `$DSH_HOME/yuyuan-host/` directly; paired mobile pages check and apply changes automatically. Changes fall into two categories: UI and interaction live in `mobile.css` / `mobile.js`; desktop capabilities use extensions under `extensions/` whose `host.mjs` runs with the local user's permissions. DeepSeek Harness source code is never modified.

Customization must be entered through the **mobile access pairing entry**. Opening the ordinary DSH web page or resizing a browser to a phone viewport is not mobile pairing, and existing files do not guarantee the current page loaded them. If an extension endpoint returns `401`, verify the entry and pairing state first; never enable anonymous access or expose cookies or tokens.

Old `mobile.css` patches may override built-in fixes in newer versions. When debugging layout, back up the file first and compare the same session, orientation, and font size with and without the style instead of stacking more rules. When matching CSS Modules class names, scope to a verified ancestor region such as `[data-dsh-mobile-header] [class*="_titleRow"]`; never use bare suffix/substring selectors. Hiding an action area with `display: none` removes its functionality, which is not collapsing it. Thanks to [#219](https://github.com/saya-ch/dsh-mobile/issues/219) for the comparison notes.

Extension manifests, scripts, styles, and assets refresh by version identifier. When the plugin detects `/mobile` or extension file changes, it notifies the phone over the authenticated connection to update immediately; visibility-based checks every 45 seconds (visible) or 5 minutes (hidden) are only disconnect fallbacks. If Host staging fails, the existing version stays active; if Host updated but activating the new mobile UI fails, the extension is disabled and retried automatically to avoid mixing old and new capabilities.

Extension action `input` can be a Schemastery schema such as `api.schema.object(...)` or an adapter with `parse(value)`; mobile `api.host.invoke()` sends a JSON request and the input is validated and normalized on the computer before execution.

For attachments, prefer DSH's built-in file upload. Extensions that simulate drag-and-drop must provide iterable `items` in addition to `files`; do not build only a `files` array. Some WebViews have incomplete native drag-and-drop constructors; see the [plugin's file delivery implementation](https://github.com/saya-ch/dsh-mobile/blob/main/src/native-mobile.ts) for compatibility handling. A successful `dragover` accept or dispatched event does not prove the attachment was added; verify the attachment and preview in the composer.

The plugin can optionally enable [Worker execution mode](docs/EXTENSION_WORKERS.en.md) to constrain JavaScript blocking from trusted local extensions; off by default, selected per extension, explicitly recovered after failure, and actions are not replayed automatically. This is not a permission sandbox and does not require matching app versions.

<sub>You can even connect to a tavern running on your computer through an extension and open its simple mobile frontend from the same app.</sub>

> `host.mjs` has the same permissions as local programs; create and run only desktop extensions you understand and trust.

Example results:

<p align="center">
  <img src="assets/screenshots/crt-terminal-2.png" width="22%" alt="/mobile customized as an old terminal UI">
  <img src="assets/screenshots/crt-terminal-1.png" width="22%" alt="/mobile customized as an old terminal UI">
  <img src="assets/screenshots/cyberpunk-monitor-2.png" width="22%" style="margin-left:10px" alt="/mobile customized as a cyberpunk monitor panel">
  <img src="assets/screenshots/cyberpunk-monitor-1.png" width="22%" style="margin-left:8px" alt="/mobile customized as a cyberpunk monitor panel">
</p>

## Device management

Paired devices are visible from both sides: desktop **Mobile access → LAN → Manage paired devices**, and the iOS app's “Paired devices”.

### Desktop “Connected devices”

Each device record shows:

- **Device name**: the local name reported during phone pairing, such as “Xiaoxiao's iPhone”.
- **Device model**: model and platform, such as `iPhone 18 Pro` or `iPad Pro 13-inch (M5)`; legacy records without a model show “Model not reported” rather than inventing one.
- **First connection**: when this device first completed pairing (local time zone).
- **Expiry**: credential validity; re-pair after expiry.

| Field | Source | Notes |
| --- | --- | --- |
| Device name | iOS `UIDevice.name`; Android `Build.MODEL`; HarmonyOS `deviceInfo.marketName` | Prefer user custom name; fall back to readable model |
| Device model | iOS `hw.machine` mapping; Android `Build.MANUFACTURER + Build.MODEL`; HarmonyOS `marketName / productModel` | Public model table maps to market name; unknown models show system model plus hardware identifier |
| Platform | iOS `userInterfaceIdiom`; Android `android`; HarmonyOS `harmonyos` | Fall back to platform name when no model exists (iPhone / iPad / Android / HarmonyOS / browser) |
| First connection | `createdAt` stored at pairing | Renewals and upgrades never rewrite it |
| Expiry | `expiresAt` | Determined by device validity period |

**Revoke** on the right of a row immediately deletes the persisted record and token digest; the connected phone disconnects right away, and old tokens receive `401 authentication_failed` like any unknown token.

### Mobile “Paired devices”

The iOS app shows computers and their LAN/remote connection records together under “Paired devices”. Authorizations are independent, so one computer may have two records. Upgrades migrate old credentials without re-pairing; after verifying a changed address, records with the same identity merge and keep their name. Self-signed FRP uses a separate CA fingerprint and may remain a separate record. Tokens and pinned CAs are encrypted by the iOS Keychain; the pairing QR code contains short-lived pairing data, not long-lived device tokens or CA private keys.

Unless an identity is manually specified, new pairings on public-certificate remote endpoints use a random identity saved by the computer, preventing two computers with the same install path from overwriting each other's records. Existing connections do not need re-pairing or an iOS update; LAN and self-signed FRP remain distinguished by their CA. After updating, quit and restart DSH normally; before downgrading, read the [state backup notes](SECURITY.md#installation-identity-and-device-state-upgrades).

Each record shows custom name, connection type, Origin, periodically updated reachability, and last connection time. A green dot means “reachable”; gray means “checking”, “currently unreachable”, “pairing expired”, or “removed on computer”. Reachability checks DSH Gateway directly rather than relying on ICMP, and does not mistake temporary network loss for desktop revocation.

- **Startup behavior → Open DSH directly** (default): single device connects directly; multiple devices prefer the last used device, then the most recently connected valid device. After a bounded retry budget the app returns to the list instead of spinning forever.
- **Startup behavior → Show device list**: choose a computer on every launch, useful when switching among several devices. Change it under the list's top-right **Settings → Startup behavior**; saved immediately.
- Tap a row to connect; the trailing “…” menu and long press expose the same action panel for renaming, checking now, re-pairing, or deleting the local record. Delete asks for confirmation and offers a brief undo; undo restores only the local record, not computer-side revoked authorization.
- Open DSH **Settings → General settings → Switch computer** inside the WebView page to return to the paired-device list. After receiving a live desktop revocation notice, the app keeps the row labeled “Removed on computer”, stops auto-reconnect, and offers re-pairing and local deletion.
- The list keeps a stable order: new pairings append at the end, and upgrades preserve the visible order from previous versions. The action panel offers **Move up / Pin**; ordering is separate from startup selection. Long-press the top-left drawer button to return to the list; a short press still toggles the drawer. Mobile browsers have no such native gesture.

## Third-party plugin compatibility

dsh-yuyuan-m includes built-in question card adaptation: long questions, options, and footer buttons scroll together inside a height-limited card, and the title shows at most two lines when collapsed. Touch Enter in mobile browsers keeps line breaks, while the iOS app uses that behavior only when the software keyboard is open and no hardware keyboard is connected. Answer drafts remain managed by DSH and are not saved to browser localStorage. Question cards ship with the mobile layout, with no extra component install; uninstall or disable the plugin to restore the original card style.

dsh-yuyuan-m preserves workspace, task management, terminal, and file panel entry points; third-party plugins are still loaded by DSH. The mobile layer adapts layout and connectivity without modifying DeepSeek Harness source; how usable a specific plugin is on a small screen still depends on its own layout and interaction.

Third-party plugins must run in the DSH web page and use reachable HTTP/WebSocket endpoints. The mobile layer cannot automatically turn every plugin's custom layout into a phone layout, nor replace desktop-native windows a plugin depends on.

If a skin depends on native layout containers, its background or decorations may not mount in the dedicated mobile layout. You can exclude optional skins for only this device in “Mobile page modules” without uninstalling the desktop plugin; see skin compatibility (`docs/SKIN_COMPATIBILITY.en.md`) for backgrounds, colors, and troubleshooting boundaries.

### WebSocket allowlisting

- The gateway allows only DSH's built-in first-party WebSocket paths by default, including `/sidebar/ws/terminal`. Other paths used by community sidebar plugins are blocked by default and usually appear as pending items in diagnostics; `/sidebar/ws/agent-opens` and `/sidebar/ws/agent-terminals` in the screenshot are examples that require confirmation against the actual plugin.
- Under **Connection diagnostics → Third-party WebSocket paths**, click **Allow** only for verified exact paths. Query strings and fuzzy prefixes are rejected; “allow all” is discouraged. Allowed paths can be removed at any time, and LAN and remote connections share the same rules.
- Allowing a path only lets it pass through the authenticated, same-origin dsh-yuyuan-m gateway; it does not open arbitrary TCP/UDP ports or bypass device pairing. If a community plugin still fails, inspect the actual blocked path in diagnostics and allow one path at a time.

If another remote-access plugin shows its own “not paired” prompt on the dsh-yuyuan-m page, those are two separate authorizations. Temporarily disable the other plugin's remote access on the computer to confirm whether the Mobile link recovers; never enter a dsh-yuyuan-m key into its pairing page. Module exclusion options alone cannot guarantee removing request-rewrite scripts injected before page startup; see [#111](https://github.com/saya-ch/dsh-mobile/issues/111).

The gateway allowing some HTTP iframes does not mean the client loads them: content is unencrypted, and the iOS app still blocks HTTP mixed content inside an HTTPS page, as browsers may. Configure HTTPS whenever possible; opening the remote panel through the HTTPS management entry shows the same risk notice.

### Optional modules and advanced configuration

The plugin provides [mobile page module settings](docs/CLIENT_MODULES.en.md) with separate computer-default and current-device selections, without uninstalling desktop plugins. Changes apply the next time you open the page manually, not by refreshing sessions automatically; an invalid saved selection offers a restore entry.

<details>
<summary>Configuring excludedClientModules via profile</summary>

If an unneeded client plugin significantly increases initial mobile page traffic, advanced users can set `excludedClientModules` in the current profile's `mobile-access` plugin configuration with **exact package names** from the startup manifest; restart DSH to apply. It only changes the dedicated mobile page served by the gateway; desktop and `?frontend=stock` pages are unchanged. For example, if the current startup manifest includes both packages below, this configuration removes document preview and the “open in app” feature that depends on it:

```yaml
excludedClientModules:
  - '@deepseek-ai/dsh-client-ui-sidebar-documentpreview'
  - '@deepseek-ai/dsh-client-ui-open-in-app'
```

This is an advanced per-installation selection with no default exclusion list. The plugin rejects unknown packages, required startup modules, and packages still referenced by retained modules through `inject` or `external`; if the configuration does not match the current DSH or community plugins, the mobile page returns `409 excluded_client_modules_invalid` with conflict details and the desktop reports it too — remove or adjust the configuration to recover. Module contents and dependencies change across DSH versions; do not treat someone else's savings as your expected result.

Priority is current-device selection → computer default → plugin configuration. See the [module guide](docs/CLIENT_MODULES.en.md) for detailed apply/restore rules.

</details>

## App and mobile browser

| Option | Best for | Notes |
| --- | --- | --- |
| iPhone / iPad app | Daily use | Pairing offers LAN and remote entries; LAN auto-discovers, public remote certificates use system trust, and self-signed FRP pins the CA in the app |
| Apple Watch app | Glanceable status | Installed with the main app; view task status, pending approvals, and recent sessions; network requests relay through the paired iPhone |
| iPhone Duo | Foldable form factor | Cover screen uses phone layout, fully unfolded switches to three columns; folded state does not support landscape, like iPhone |
| Mobile browser | Temporary or cross-platform access | Open the HTTPS address shown in the “Mobile access” card; private LAN certificates may need manual confirmation, public remote certificates should not warn |

<p align="center">
  <img src="assets/screenshots/ios/iphone-sessions.png" width="31%" alt="iPhone session list and workspace">
  <img src="assets/screenshots/ios/ipad-profile.png" width="62%" alt="iPad profile page with devices and usage overview">
</p>
<p align="center"><sub>iPhone 0.0.2 session list and iPad 0.0.2 “Me” page (App Store screenshots using demo data)</sub></p>

The iOS app is a native Swift + WKWebView client and does not embed a second web app; Apple Watch uses a standalone watchOS app that receives state snapshots from the main app via WatchConnectivity; mobile browsers load the same page. Developers can append `?frontend=stock` to an authenticated mobile address to diagnose startup and layout behavior; that entry skips dedicated mobile startup rewriting and module selection but may still load client mobile adaptation and authenticated customizations, so it is not a plugin-free control page. Some API operations may be rejected and it is not a substitute for the normal mobile entry. See skin compatibility (`docs/SKIN_COMPATIBILITY.en.md`).

Before the first DSH startup script, the dedicated mobile page loads the gateway-authenticated, same-origin `/mobile-access/compat.js` synchronously, providing bundled compatibility for WebViews lacking `Iterator` / Iterator helpers, `Promise.withResolvers`, and `AbortSignal.any`. The compatibility layer preserves or patches native implementations by capability detection, does not depend on a CDN, and does not relax CSP; desktop pages and `?frontend=stock` do not load this gateway script. On WebViews supporting document-start injection, the iOS app also fills in `Promise.withResolvers` early for the exact paired Origin.

**Legacy engine limitation**: API polyfills cannot fix JavaScript syntax an engine cannot parse. The current DSH frontend contains class static blocks and needs a newer JavaScriptCore; system WebViews below iOS 17 may fail to parse it. If a device cannot update its OS, use a confirmed working mobile browser to open the computer's mobile address without clearing existing app pairing.

Plugin **0.4.4** keeps the compatibility layer and startup feedback without transpiling DSH, modifying DSH source, or automatically resending messages. The iOS app uses system WKWebView and currently requires iOS 17.0 minimum; older WebView engines may still fail to parse newer DSH frontend syntax. When reporting issues, include DSH / plugin / app and WebView versions, entry method, and the first redacted console error; do not send tokens or full pairing URLs.

## How it works

```mermaid
flowchart LR
  Phone["iOS App / mobile browser"] -->|"LAN HTTPS"| Lan["LAN gateway"]
  Phone -->|"Remote HTTPS"| Remote["Separate remote gateway"]
  Lan --> Gateway["dsh-yuyuan-m Gateway Core"]
  Remote --> Gateway
  Gateway -->|"Loopback proxy"| DSH["Native DSH Web and Host"]
  DSH -->|"Same workspace, sessions, and event stream"| Phone
```

The plugin has three layers: Host face handles discovery, pairing, HTTPS, loopback proxy, and extension registry; Client face provides the dedicated mobile layout and extension SDK; the iOS app provides a restricted native bridge using WKWebView's `WKScriptMessageHandler`, validating exact top-level Origin and main frame and limiting message size for every message. Android clients use `androidx.webkit` WebMessage rather than `addJavascriptInterface`. The plugin does not rewrite source or web files in the DeepSeek Harness installation directory; the mobile gateway serves the startup compatibility layer and dedicated layout per request, and installation/removal uses the plugin mechanism. The DSH Web upstream port defaults to 3080 and can be changed with `dsh web --port`.

## Security

- LAN listening is only for trusted home, office, or hotspot networks; do not add your own port forwarding.
- Remote addresses are reachable from the public Internet, but unpaired requests cannot enter DSH; turn remote access off when not in use.
- cpolar downloads a pinned official version only after user confirmation and verifies size and SHA-256; it does not install system services, modify PATH, or enable startup, and plugin cleanup removes its managed files.
- cloudflared likewise downloads a pinned version from official GitHub Releases only after confirmation, verifies exact size and SHA-256, and disables auto-update at launch so the verified binary is what runs; quick tunnels need no account, token, or DNS record; named-tunnel tokens stay in the plugin-private directory and are passed only via environment variables, and cleanup removes all managed files.
- Managed Caddy downloads the pinned component audited and published by dsh-yuyuan-m, requires confirmation, and verifies size, SHA-256, and core/DNS module versions. DNS credentials and certificates stay in the private directory; no system service, PATH change, or system trust modification is made. Removing the component does not delete other channels or device pairings.
- Self-hosted FRP downloads a pinned `frpc` from official Releases only after confirmation and verifies source, exact size, SHA-256, archive path, and executable version; the shared token never appears in status, diagnostics, or attach-list responses. Copying the server template, or explicitly copying an access config containing the token after re-entering it, puts the token on the system clipboard — clear it after pasting. Local cleanup removes only plugin-managed files; managed VPS deployments need the panel uninstall script or one-click cleanup, while attaching existing frps never modifies or cleans your VPS. Verify the SSH host fingerprint before automatic deployment and cleanup.
- Paired devices can control DeepSeek Harness on the computer and must be treated as fully trusted; revoke lost phones on the computer.
- The mobile gateway proxies requests as the local DSH operator and supports normal plugin-route methods `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`; write requests still validate pairing session, exact Origin, and CSRF. Third-party plugins cannot treat the upstream loopback Host as proof that a request came from the computer's physical local host.
- The mobile gateway listens on LAN only while enabled; after disabling, DeepSeek Harness keeps running normally on the computer.

See [SECURITY.md](SECURITY.md) for the full policy.

## Troubleshooting

- **Pairing a second computer overwrites the first**: see [#213](https://github.com/saya-ch/dsh-mobile/issues/213); upgrade to plugin 0.2.0 or newer and restart DSH normally, then scan each affected computer's current QR code. Overwritten local app credentials cannot be recovered automatically; old entries that still connect need no re-pairing. If two records exist for the same address, verify the new entry and delete only the extra local record in the app; do not reset remote access. Read the [device state backup and downgrade notes](SECURITY.md#installation-identity-and-device-state-upgrades) before upgrading.
- **Repeated re-pair prompts or renewal `401` after pairing**: other services on the same domain or old cookies may interfere. Update to the latest plugin and app, then retry from the current mobile entry; rescanning the current QR code updates this plugin's auth cookie without clearing all site data. If it still fails, inspect the failing request and redacted logs; other auth or proxy errors can also return `401`.
- **Invite claim cannot be confirmed or settings cannot be saved**: open DSH directly at its local address on the computer and inspect terminal logs or failed settings requests in Network. Connection diagnostics do not test settings writes; keep existing configuration and `settings.yaml.imported`, and troubleshoot the specific error. The same UI message may have different causes; see [DSH #860](https://github.com/deepseek-ai/deepseek-harness/discussions/860).
- **Settings request returns HTTP `403`**: check DSH Host/Origin trust validation and proxy responses. Inspect whether iframes, proxies, or browser extensions changed the request origin; verify with direct local access and keep trust checks enabled.
- **Error includes `profile reload requires the root Include entry`**: this occurs when DSH reloads the profile. [Issue #132](https://github.com/saya-ch/dsh-mobile/issues/132) reported two copies of `dsh-app-boot`, but the message alone does not confirm the cause. Verify the running DSH command, current profile version, and install path, keep configuration, and fix dependencies per [DSH docs](https://deepseek-harness.github.io/deepseek-harness/); if it still fails, submit versions, module paths, and the full redacted error upstream.
- **Settings error includes `EACCES`, `EPERM`, or lock-file failures**: check permissions on the reported file and file-operation tools injected by the launch environment. Lock cleanup failure can also happen after the write; verify the actual saved result first.
- **Phone shows another plugin's “enter pairing code” page**: `dsh-remote-web-ui` and dsh-yuyuan-m have separate remote channels and pairing codes and cannot be mixed. If desktop diagnostics report a third-party remote plugin, disable that plugin's remote access and refresh, then scan the current dsh-yuyuan-m QR code. Installing that plugin without enabling its remote takeover does not trigger this diagnostic.
- **Windows initialization hangs or fails during permission handling**: `sid-query` in logs means querying the current account SID; `acl-apply` means applying private file permissions, and the error records the full wait time for that stage. Do not disable permission checks or make sensitive files world-readable; provide redacted stage, timing, error code, and DSH version to continue diagnosing. Staged diagnostics do not mean the startup race in [#128](https://github.com/saya-ch/dsh-mobile/issues/128) is resolved.
- **Remote diagnostics say “computer reachable via proxy”**: diagnostics try a direct connection first and only then use an HTTP proxy from DSH process environment variables; `NO_PROXY` can exclude targets. This result only means the computer probed HTTPS through a proxy, not that the phone or actual tunnel works. Test over mobile data; if both direct and proxied probes fail, the report remains unreachable and never treats offline as ready.
- **LAN access unavailable after switching networks**: if logs say `saved LAN interface "XXX" is not connected`, the saved interface is disconnected. DSH keeps running, mobile access sleeps temporarily, and it retries automatically when the interface returns; if you switched to a new interface, configure LAN again or rerun `setup`. When you do not need mobile access temporarily, disable `mobile-access` in `cordis.patch.yml`.

## Compatibility

The plugin keeps its DSH host dependency declaration but does not block installation or startup based on the DSH version string alone. If mobile issues appear after a DSH upgrade, update the plugin first and check the verified range below; installable version numbers do not guarantee every feature works. Historical updates are in [CHANGELOG.md](CHANGELOG.md).

### Platform support matrix

| Channel | Windows x64 | Linux x64 | Linux arm64 | macOS |
| --- | --- | --- | --- | --- |
| LAN | Supported (firewall configured automatically) | Supported (manage firewall yourself) | Supported | Supported |
| Tailscale Funnel | Supported (bundled) | Supported (bundled) | Supported (bundled) | Not supported |
| cpolar | Supported (downloaded on demand) | Supported (downloaded on demand) | Supported (downloaded on demand) | Not supported |
| cloudflared quick/named tunnel | Supported (downloaded on demand) | Supported (downloaded on demand) | Supported (downloaded on demand) | x64/arm64 supported (downloaded on demand) |
| Self-hosted FRP | Supported (downloaded on demand) | Supported (downloaded on demand) | Supported (downloaded on demand) | Supported (downloaded on demand) |
| Own reverse proxy | Supported (configuration only) | Supported (configuration only) | Supported (configuration only) | Supported (configuration only) |
| Managed Caddy | Supported (downloaded on demand) | Supported (downloaded on demand) | Not supported | Not supported |

On macOS, LAN, cloudflared, self-hosted FRP, and own reverse proxy work; Tailscale Funnel and cpolar components are not covered for macOS, so their cards remain visible but select them shows an explicit “not supported on this platform” message rather than failing silently. Firewall checks in diagnostics currently cover Windows only; other systems show “not applicable”.

| dsh-yuyuan-m plugin | Verified DeepSeek Harness version and scope |
| --- | --- |
| `0.4.4` | macOS + DSH `0.3.0-rc.2`: all 296 TS/TSX files under `src/` have module-header comments; `access.ts` rate-limit bucket cleanup is amortized per window, and multi-gateway device merging and session eviction were optimized; new `tests/rate-limiter.test.ts`; `CONTRIBUTING.md` documents comment conventions (referencing GB/T 8567-2006, GB/T 25000.51-2016, Google TypeScript Style Guide, OWASP). |
| `0.4.3` | macOS + DSH `0.3.0-rc.2`: `cordis.patch.yml` is purely additive; removed the disable rule for official `@deepseek-ai/dsh-host-directory-picker-auto` and the inserted `dsh-host-directory-picker-browse` / `dsh-client-ui-directory-picker-browse` entries plus the ineffective `!!js` platform expression; the official adaptive directory picker is preserved on Windows, macOS, and Linux; added `tests/cordis-patch-coexistence.test.ts` contract test. |
| `0.4.2` | macOS + DSH `0.3.0-rc.2`: runtime code unchanged from 0.4.1; synced documentation and version history to 0.4.2 and rebuilt macOS / Linux / Windows / Universal archives with `SHA256SUMS`; README synced to iOS `0.0.2` (build `2026121701`). |
| `0.4.1` | macOS + DSH `0.3.0-rc.2`: `src/control-bridge.ts` adds authenticated full Harness routes (`harness/capabilities`, `harness/providers`, `harness/inspect`, `harness/rpc`, `harness/rpc/invoke`, `harness/tools`, `harness/tools/execute`) covering runtime/service/event/config/hot-reload provider directory, official RPC enumeration and invocation, tool enumeration and execution, and Host/Client `cordisInspect`; new `tests/harness-universal.test.ts`. |
| `0.3.4` | macOS + DSH `0.3.0-rc.2`: `src/metasteer-account.ts` routes P2P WebSocket through the mobile gateway, validates path and same-origin Origin, carries gateway CA and session cookie, reserves wsId before handshake and buffers messages, and forwards `ws.close`; new `tests/host-p2p-relay.test.ts`. |
| `0.3.3` | macOS + DSH `0.3.0-rc.2`: unified device union storage across LAN / remote FRP / account P2P with hot reload; persistent loopback P2P gateway; exponential backoff reconnect, 70-second half-open detection, serialized signaling, handshake buffering, CA-fingerprint-derived stable instance ID; README synced to iOS `0.0.2` (build `2026121602`). |
| `0.3.2` | macOS + DSH `0.3.0-rc.2`: bundled server upgraded to Metasteer Server `0.2.2` (macOS arm64 and Linux amd64 binaries rebuilt, encrypted, and verified); server entry fixes `/data` ownership and drops privileges after verifying UID 10001; Compose environment overrides; README synced to iOS `0.0.2` (build `2026121601`). |
| `0.3.1` | macOS + DSH `0.3.0-rc.2`: built-in production server origin `https://metasteer.xiaoctl.ai.xyaax.com`; bundled AES-256-GCM encrypted macOS arm64 and Linux amd64 server binaries with `server list/verify/extract/run`; `remote/status` exposes `connect.preferLan` / `connect.autoReconnect`; fixes panel auto-expand and close button bug. |
| `0.3.0` | macOS + DSH `0.3.0-rc.2`: rebuilt access panel as a 940×680 warm-paper console with left navigation and single workspace; flat separators, transparent high-contrast QR codes, two-column device ledger, three-column remote index. |
| `0.2.5` | macOS + DSH `0.3.0-rc.2`: three genuinely different QR code dot/viewfinder styles (square, rounded, diamond) with transparent background; fixed diagnostics 500 when third-party index-inject listener throws; real LAN and self-hosted FRP pairing verified. |
| `0.2.3` | macOS + DSH `0.3.0-rc.3`: single-column mobile access panel, compact pairing card, independent device history with auto-refresh, periodic remote/LAN status refresh, device history consistency fix. |
| `0.2.0` | macOS + DSH `0.3.0-rc.2`: package renamed to `dsh-yuyuan-m`, GitHub repo renamed, state directory kept at `~/.dsh/yuyuan-host`; coexistence with official directory picker contract, desktop admin auth, FRP self-healing, LAN-first dual-channel hints, and medium widget border fix verified. |
| `0.1.0` | macOS + DSH `0.2.1-rc.5`: package renamed from `dsh-mobile-apple` to `yuyuan-host`, state migration, full remote channel entry, device list with name/model/first connection, revoke, release-archive installation, iOS model/platform reporting, Android and HarmonyOS device identity reporting. |
| `0.8.1` | Control bridge (approvals, rewind, file read) verified with DSH `0.2.1-rc.5`; mobile connection self-check reads `version.features`. |

<details>
<summary>Upstream DSH Mobile historical verification record (reference only)</summary>

| Upstream plugin version | Verified DeepSeek Harness versions |
| --- | --- |
| `0.6.8` | `0.2.1-alpha.3` packaged mobile page, legacy WebView API simulation, WebSocket workspace read, mobile settings, module management, sidebar, and composer regressions; separate identity fix verified with real HTTP/TLS and legacy credential upgrade. |
| `0.6.5` | `0.2.0-rc.2`, `0.2.1-alpha.2` packaged module management and mobile settings regressions; Windows cpolar extraction and `maid-atelier` 0.1.7 layout fix. |
| `0.6.4` | `0.2.0-rc.2`: packaged install, isolated pairing, mobile page, WebSocket workspace read; 72 public composer slot layouts, Windows Desktop directory picker combination, and cross-platform regressions. |
| `0.6.0`–`0.6.6` | `0.1.7-alpha.2` through `0.2.1-alpha.2`: packaged install, isolated pairing, mobile page, WebSocket workspace read, composer/settings/extension worker timeout and recovery, old-WebView scroll and API negative controls, attachment preview. |
| `0.4.4`–`0.5.5` | `0.1.6-alpha.2` through `0.2.0-rc.2`: source contract checks, isolated pairing, mobile page startup, WebSocket workspace read, and desktop management entry. |
| `0.3.0`–`0.4.3` | `0.1.1-rc.2` through `0.1.7-rc.2`: contract checks, LAN/remote gateway integration, and renderer-v2 checks. |

</details>

Existing pairings need no rebuild: plugin upgrades preserve device records, first-seen times, and token digests. Plugin and iOS app versions do not have to match; connections check protocol and minimum version requirements, and specific native features state the required app version when needed.

The iOS app version and native updates are maintained separately in the Metasteer iOS project, currently outside this repository. After upgrading the plugin, legacy records without a model field show “Model not reported”; pair once more to fill in the real device name and model without clearing other devices.

## Uninstall

These are the two Web-profile uninstall options; choose one. For the official DSH Desktop, uninstall from the app's **Plugins** page. Uninstalling the plugin alone does not delete certificates, pairing records, or custom files under `$DSH_HOME/yuyuan-host/`.

Uninstall the plugin and keep local data:

```powershell
dsh plugin --profile web remove dsh-yuyuan-m
```

To remove local data too, first back up any extensions and custom files you want to keep, **run `purge --yes` before removing the plugin**, and do not run the standalone remove command above first. `purge` deletes the whole `$DSH_HOME/yuyuan-host/` directory and Windows firewall rules created by the plugin, but does not clean files on a VPS.

```powershell
dsh plugin --profile web exec dsh-yuyuan-m purge --yes
dsh plugin --profile web remove dsh-yuyuan-m
```

In source-checkout mode, replace `dsh` with `pnpm dsh`.

## Contributors

Thanks to community members who submitted PRs, reproduced issues, and proposed improvements. The [contributors list](CONTRIBUTORS.md) credits merged PRs, incorporated PR work, and issue feedback separately; the GitHub Contributors sidebar is generated automatically from commits that reach the default branch and cannot be manually edited to add issue-only reporters.

## Development

```powershell
npm ci
npm run typecheck
npm test
npm run build
npm run check:version
```

Build and release:

```powershell
npm run build              # tsdown + client bundle verification
npm test                   # Vitest unit and contract tests
npm run check:version      # release version consistency
sh installer/build-release.sh   # build three-platform archives and universal archive
```

Artifacts land in `dist/release/`, including the three platform archives, universal archive, `manifest.json`, and `SHA256SUMS`. See [RELEASE.md](RELEASE.md) for details and [installer/README-INSTALL.md](installer/README-INSTALL.md) for installation. Do not use real user configuration or production app data as test fixtures.

Licensed under GNU Affero General Public License v3.0 only (`AGPL-3.0-only`); see [LICENSE](LICENSE).

## Metasteer mobile control bridge (0.8.1)

The built-in `metasteer-control` extension provides:

- `GET approvals` / `POST approvals/decide`: online tool approval decisions (WS `approval/request` bridge, 10-minute timeout);
- `POST rewind/snapshot`, `GET rewind/timeline`, `GET rewind/diff`, `POST rewind/restore`: bare-git workspace snapshots and per-file rewind;
- `GET file/read`: workspace file reading (realpath validation, 16 MB limit, MIME mapping);
- `GET version`: returns 0.8.1 and features for mobile connection self-check.

## Vendored modules

`vendor/` bundles source for `dsh-agent-teams 0.1.28` and `dsh-context 0.78.2`; run `./scripts/install-vendor.sh` to install them into the current profile (only when missing). The mobile agents page reads `/plugins/dsh-agent-teams/state` from the installed module, and context data comes from session projection.

> Note: after changing the plugin, fully quit and reopen DeepSeek Harness so extension routes register again.
