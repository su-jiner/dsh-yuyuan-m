# Release and Installation

[简体中文](RELEASE.zh-CN.md) · English

`dsh-yuyuan-m` (Metasteer Host) is published as an npm package plus platform installer archives. **Current version: 0.0.1.** GitHub and GitX keep the same `v0.0.1` release content and checksums.

## Download

- GitX Host plugin release (China-first): <https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1>
- GitX host plugin repository: <https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin>
- GitHub Release (global, English-first): <https://github.com/su-jiner/dsh-yuyuan-m/releases/tag/v0.0.1>
- GitHub source repository: <https://github.com/su-jiner/dsh-yuyuan-m>

The repository is public under **AGPL-3.0-only**.

<p align="center">
  <img src="assets/brand/yuyuan-plugin-icon.png" alt="Yuyuan chibi mascot logo" width="84" height="84">
</p>

| File | Purpose |
| --- | --- |
| `dsh-yuyuan-m-0.0.1-macos.tar.gz` | macOS installer archive (scripts, `logo.png`, and `.tgz`) |
| `dsh-yuyuan-m-0.0.1-linux.tar.gz` | Linux installer archive |
| `dsh-yuyuan-m-0.0.1-windows.zip` | Windows installer archive (run `install.cmd`) |
| `dsh-yuyuan-m-0.0.1-universal.zip` | Universal archive with scripts for all three platforms |
| `dsh-yuyuan-m-0.0.1.tgz` | Direct npm plugin package for `dsh plugin add file:...` |
| `SHA256SUMS-0.0.1.txt` | SHA-256 checksums for all release assets |

Each archive contains `manifest.json`, `SHA256SUMS`, `README-INSTALL.md`, the Yuyuan chibi mascot `logo.png`, and the plugin package. Both release pages list GitHub and GitX download links for every asset.

## One-step install

```sh
# macOS / Linux — replace the URL with the GitX link for faster access in China
curl -fL -O https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/dsh-yuyuan-m-0.0.1-macos.tar.gz
tar -xzf dsh-yuyuan-m-0.0.1-macos.tar.gz
cd dsh-yuyuan-m-0.0.1-macos && ./install.sh
```

```powershell
# Windows: extract dsh-yuyuan-m-0.0.1-windows.zip and double-click install.cmd
```

The installer locates the DeepSeek Harness `dsh` command, selects the `desktop` profile (or `web` when unavailable), and installs the plugin. Use `--with-setup` to initialize mobile access at the same time. Fully quit and reopen DeepSeek Harness after installation.

## Command line

```powershell
dsh plugin --profile web add file:./dsh-yuyuan-m-0.0.1.tgz
dsh plugin --profile web exec dsh-yuyuan-m setup
dsh --profile web
```

Settings, certificates, paired devices, and customization files live in `$DSH_HOME/yuyuan-host/`.

## Highlights in 0.0.1

- Unified pairing model: LAN, FRP remote, and account P2P share one device identity and access controller. LAN is preferred, fallback to a ready remote entry is automatic, and switching never overwrites credentials.
- Outside-access consent: when the client is on LAN and the host reports a verified FRP entry, it asks before adding remote access. Confirming keeps both remote and LAN origins; pairing from remote also keeps the LAN origin.
- Account-service endpoints ship as a binary blob with numeric key shares and are never shown in the UI. After login the client uses the built-in address automatically.
- Account login keeps full HTTP / WebSocket sessions on the P2P data plane to reduce relay traffic.
- `/yym <request>` customization and the unified `$DSH_HOME/yuyuan-host/` state directory.
- `cordis.patch.yml` only appends the plugin entry; official directory pickers stay enabled on macOS, Windows, and Linux.
- macOS, Linux, Windows, and universal installer archives plus `SHA256SUMS-0.0.1.txt` are published on both GitHub and GitX.
- External-only context intelligence API (`POST /api/metasteer-context/intelligence`): token budget, prompt-cache stability, tiered memory with a structured work ledger, duplicate and stale tool-context detection, guarded compression advice that protects code, commands, error stacks, and precise values, and context-health signals. No DSH UI, prompt hook, or tool registration.
- Plugin-owned persistent memory bank (`POST /api/metasteer-context/memory`): per-session hashed storage under `$DSH_HOME/yuyuan-host/memory/`, four-network retain / recall / reflect, bi-temporal fact invalidation, Zettelkasten links with note evolution, hybrid dense + BM25 + graph + temporal retrieval with RRF reranking, Weibull decay governance, automatic dedupe / observation synthesis / archiving, peek / drill reads, and secret redaction.
- MetasteerTeams adds a read-only orchestration cockpit to `metasteer_teams_status` (health, ready tasks, critical path, workload balance, parallel waves, suggested assignments, shared blackboard) and coordinates with the official Agent Teams shared task board through `ctx.get('agentTeams')`, adopting orphan mirrors, rebalancing tasks, and surfacing bridge sync diagnostics.
