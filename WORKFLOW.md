# 仓库工作流（dsh-mobile-apple）

这是 `saya-ch/dsh-mobile` 的 Apple 端独立 fork。所有流程以本文件为准，不跟随上游。

## 远程仓库

| remote | 地址 | 用途 |
|---|---|---|
| `apple` | `github.com/su-jiner/dsh-mobile-apple` | **唯一可推送**，日常开发、tag、Release 都走这里 |
| `origin` | `github.com/saya-ch/dsh-mobile` | 上游只读，只用于 `git fetch origin` 同步上游修复，**永不 push** |

## 分支模型

- `main`：受保护分支，保持可发布状态，不直接在上面改代码。
- 新功能/修复：从 `main` 切 `feat/<简短名>` 或 `fix/<简短名>`，推到 `apple`，开 PR 合回 `main`。
- CI（`.github/workflows/ci.yml`）在 PR 和 push main 时跑：tsc → 单测 → build。CI 红了不合并。

## 发版（标准节奏）

1. 改 `package.json` 的 `version`（语义化：修 bug 升 patch，新功能升 minor）。
2. 同步 `package-lock.json`：`npm install --package-lock-only`。
3. 提交到 `main`：`chore(release): vX.Y.Z`。
4. 打 tag 并推送：
   ```
   git tag vX.Y.Z
   git push apple main
   git push apple vX.Y.Z
   ```
5. `.github/workflows/release.yml` 自动：校验 tag==版本 → 跑测试构建 → 创建 GitHub Release，上传 tgz + sha256。

**不发布到 npm**。安装方式是 pnpm 从 git/tag 直接装。

## 与原版 dsh-mobile 的隔离（必须保证）

- npm 包名：`dsh-mobile-apple`（不是 `dsh-mobile`）。
- 配置目录：`mobile-access-apple/`。
- 本地网关端口：`3453`（避开原版 3080/3443/3444/33080）。
- 客户端 bundle 注册 id：`dsh-mobile-apple`（不是 `dsh-mobile`），否则与原版同时加载会重复注册崩溃。
- tag 用纯 `vX.Y.Z`，不带上游的 `android-v` 前缀。
- CI 不下载上游 Caddy/cpolar 组件，不依赖上游 Release。
- 两个插件可以同时安装：原版管 Android，Apple 版管 iOS/Apple 端，互不干扰。
