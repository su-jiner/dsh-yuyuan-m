# Contributing

本仓库是 Metasteer 的 Host 插件库，源码托管在 GitHub：<https://github.com/su-jiner/dsh-yuyuan-m>。

## 基本原则

- 改动聚焦可观察行为，说明改了什么、影响了哪条连接/配对/安装路径。
- 不把真实凭据、设备令牌、证书私钥写进代码、测试或文档。
- 文档与代码一起更新；README、RELEASE、installer 说明不要保留过期版本号或旧仓库地址。

## 本地环境

Node 版本以 `package.json` 的 `engines.node` 为准（`^22.19.0` 或 `>=24`）。

```sh
npm ci
npm run build          # tsdown + 客户端 bundle 校验
npm test               # Vitest
npm run lint           # tsc --noEmit
npm run check:version  # 发布版本一致性
```

当前基线：14 个测试文件、42 项测试通过；1 项 live 集成测试在未配置真实环境时跳过。

## 提交前检查

1. `npm run check:version` 通过。
2. `npm test` 通过。
3. 涉及移动端布局、配对或网关的改动，补一条可复现的验证步骤。
4. 涉及发布包时，执行 `npm pack` 与 `sh installer/build-release.sh`，确认四个产物生成。

## 发布

版本号、tag 与发布包必须一致。发布流程见 [RELEASE.md](RELEASE.md)；安装脚本说明见 [installer/README-INSTALL.md](installer/README-INSTALL.md)。

公开下载库：<https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads>

## 许可

提交即表示同意以 AGPL-3.0-only 许可发布，见 [LICENSE](LICENSE)。
