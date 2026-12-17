# 分支、评审与发布规范

[English](BRANCHING.md) · 简体中文

本文是 `dsh-yuyuan-m` Host 插件仓库的默认协作流程。GitHub 与 GitX 两个远端共用同一套代码、成对维护的双语文档与发布产物：

- GitHub（公开，英文优先）：<https://github.com/su-jiner/dsh-yuyuan-m>
- GitX（内部镜像，中文优先）：<https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin>

## 1. 长期分支

- `main` 是唯一长期分支，任何提交都应保持可发布。
- 禁止直接向 `main` 推送；改动必须通过 GitHub Pull Request 或 GitX Merge Request 合入，并通过必需检查。
- `main` 禁用强制推送与删除。

不额外保留长期 `develop` 分支：Host 插件需要同时验证 macOS、Windows、Linux、iOS 与手表桥接，单条可发布主干更利于回归与发布。

## 2. 短期工作分支

从最新的 `main` 拉出分支，并尽早向 `main` 提交 PR/MR：

| 前缀 | 用途 | 示例 |
| --- | --- | --- |
| `feat/<scope>` | 新的用户可见能力 | `feat/watch-voice-input` |
| `fix/<scope>` | 可复现缺陷修复 | `fix/frp-reconnect-backoff` |
| `device/<platform>` | 平台或穿戴设备适配 | `device/harmonyos-watch-api10` |
| `docs/<scope>` | 文档与仓库治理 | `docs/bilingual-repo-standard` |
| `chore/<scope>` | 依赖、构建脚本、工程工具 | `chore/dependabot-groups` |
| `release/vX.Y.Z` | 版本升级与发布准备 | `release/v0.4.5` |
| `hotfix/vX.Y.Z` | 基于发布 tag 的紧急修复 | `hotfix/v0.4.5` |

分支命名要求：

- 只用小写 ASCII 字母、数字和连字符，范围词尽量短。
- 一个分支只做一类改动，不要混入无关修改。
- 定期把 `main` rebase 或合并进工作分支；最终 PR/MR 不得存在冲突。

## 3. 提交信息

使用 Conventional Commits，标题用简短祈使句：

```text
feat(watch): show account avatar and synced theme on watchOS
fix(host): keep official directory picker enabled in cordis.patch.yml
docs(repo): add bilingual governance and CI checks
```

常用类型：`feat`、`fix`、`docs`、`chore`、`refactor`、`perf`、`test`、`ci`、`build`、`release`。
一次提交只解决一个明确问题。发布提交必须保持 `package.json`、`package-lock.json`、`CHANGELOG.md`、`README.md`、`RELEASE.md` 版本一致。

## 4. PR / MR 门禁

两个平台共用同一套评审契约，并用各自模板的默认语言表达：

- GitHub：`.github/pull_request_template.md` 与 `.github/ISSUE_TEMPLATE/*`。
- GitX：`.gitlab/merge_request_templates/Default.md` 与 `.gitlab/issue_templates/*`。

GitHub 必需检查（`.github/workflows/ci.yml`）：

1. `repo-governance`：执行 `node scripts/check-repo-governance.mjs` 并校验安装脚本语法。
2. `typecheck-test`：在 Node 22 与 Node 24 上执行 `npm run typecheck` 与 `npm test`。
3. `build-package`：执行 `npm run check:version`、`npm run build`、`npm pack --dry-run --ignore-scripts` 与安装器检查。

GitX 必需检查（`.gitlab-ci.yml`）：

1. `repo_governance`：仓库治理、冲突标记与安装脚本语法检查。
2. `node_typecheck`：安装依赖并执行 TypeScript 类型检查。
3. `unit_test`：执行 Vitest 单元与契约测试。
4. `build_package`：构建并做打包预检。

评审规则：

- 至少需要 CODEOWNERS `@su-jiner` / `@Sujiner` 一次批准。
- 界面或设备适配改动必须附受影响平台的截图或录屏，并说明未验证的平台。
- 改动 `cordis.patch.yml`、安装器、认证、Origin 校验或下载校验时，必须在描述中写清安全边界。
- 禁止提交凭据、设备令牌、Cookie、证书私钥或个人绝对路径。

## 5. 发布流程

1. 从 `main` 切出 `release/vX.Y.Z`，同步更新 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`、`RELEASE.md`（中文成对文档中涉及版本号的位置也要同步）。
2. 本地执行：
   ```sh
   npm ci
   npm run typecheck
   npm test
   npm run build
   npm run check:version
   npm pack
   sh installer/build-release.sh
   ```
3. 将发布 PR/MR 合入 `main`。
4. 在发布提交上创建并推送 annotated tag `vX.Y.Z`。
5. `.github/workflows/release.yml` 校验 tag 与 `package.json` 一致，重新构建四平台发布包，生成 `SHA256SUMS-vX.Y.Z.txt`，并发布 GitHub Release。
6. GitX 上推送同名 `vX.Y.Z` tag 会触发 `release_artifacts` 作业，校验版本、构建发布包与校验和，并发布 GitLab Release。

紧急修复从 `hotfix/vX.Y.Z` 分支走同样流程，递增补丁版本号。

## 6. Issue 与分诊

- GitHub 使用英文优先表单，标签为 `bug`、`enhancement`、`device`、`documentation`、`needs-triage`、`dependencies`、`ci`。
- GitX 使用中文优先模板，标签为 `缺陷`、`功能`、`设备适配`、`文档`、`待分诊`。
- 安全漏洞必须通过 GitHub Security Advisories 私下报告（见 [SECURITY.zh-CN.md](../../SECURITY.zh-CN.md)），不得提交公开 issue。
- 缺陷报告需包含插件版本、Host 系统、客户端平台、连接通道、复现步骤、期望/实际结果与脱敏日志。

## 7. 仓库元数据与自动化

- GitHub 仓库描述英文优先；topics 覆盖插件、支持的电脑/移动平台与传输通道。
- GitX 项目描述、issue/MR 模板中文优先。
- Dependabot 按月分组更新 npm 依赖与 GitHub Actions；依赖 PR 同样需要通过完整 CI 门禁。
- 提 PR/MR 前在本地执行 `node scripts/check-repo-governance.mjs`；该脚本兼容 macOS、Windows 与 Linux。
