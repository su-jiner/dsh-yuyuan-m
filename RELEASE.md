# Release and Installation

[简体中文](RELEASE.zh-CN.md) · English

`dsh-yuyuan-m` (Metasteer Host) is published as an npm package plus platform release archives. **Current version: 0.0.1.** Release `v0.0.1` is the only published release; older releases were removed while their Git tags remain.

## Download

- GitHub Release (global, English-first): <https://github.com/su-jiner/dsh-yuyuan-m/releases/tag/v0.0.1>
- GitX Release (China mirror): <https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads/-/releases/v0.0.1>
- GitX host repository: <https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin>
- GitHub source repository: <https://github.com/su-jiner/dsh-yuyuan-m>

The repository is public under **AGPL-3.0-only**.

| File | Purpose |
| --- | --- |
| `dsh-yuyuan-m-0.0.1-macos.tar.gz` | macOS installer archive (scripts and `.tgz`) |
| `dsh-yuyuan-m-0.0.1-linux.tar.gz` | Linux installer archive |
| `dsh-yuyuan-m-0.0.1-windows.zip` | Windows installer archive (run `install.cmd`) |
| `dsh-yuyuan-m-0.0.1-universal.zip` | Universal archive with scripts for all three platforms |
| `SHA256SUMS-0.0.1.txt` | SHA-256 checksums for all release assets |

Each archive contains `manifest.json`, `SHA256SUMS`, `README-INSTALL.md`, and the plugin package.

## One-step install

```sh
# macOS / Linux — replace the URL with the GitX mirror link for faster access in China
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

## What's new in 0.0.1

- Published under the corrected version sequence starting at `0.0.1`.
- `/yym <request>` replaces the old slash command and targets `$DSH_HOME/yuyuan-host/`.
- Release archives and SHA-256 checksums for macOS, Linux, Windows, and universal installs.
- Coexistence with official DSH components: `cordis.patch.yml` appends only `dsh-yuyuan-m` and leaves official directory pickers enabled on macOS, Windows, and Linux.
- Documentation synchronized for GitHub and GitX with both global and China download links.
