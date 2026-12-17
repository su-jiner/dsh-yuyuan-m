# Contributing

[English](CONTRIBUTING.md) · 简体中文

本仓库是 Metasteer 的 Host 插件库，源码默认托管在 GitHub：<https://github.com/su-jiner/dsh-yuyuan-m>；中文优先的内部协作镜像在 GitX：<https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin>。GitHub 侧的 README、issue/PR 模板与工作流以英文优先，GitX 侧的 issue/MR 模板与项目说明以中文优先；两边共用同一套代码、契约与发布产物。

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

当前基线：22 个测试文件，含 1 项需真实环境的 live 测试默认跳过。

## 仓库协作与国际化

- 主分支 `main` 保持可发布状态；功能、修复、设备适配、文档和发布准备分别使用 `feat/*`、`fix/*`、`device/*`、`docs/*`、`chore/*`、`release/*`、`hotfix/*` 分支。
- GitHub 通过 Pull Request 合并，GitX 通过 Merge Request 合并；合并前必须通过对应平台的仓库治理检查与类型/测试/构建门禁。
- 提交信息遵循 Conventional Commits（如 `fix(watch): ...`、`docs(repo): ...`），一次提交只解决一个明确问题。
- 双语文件成对维护：根目录文档以 `README.md`、`CONTRIBUTING.md`、`SECURITY.md`、`SUPPORT.md`、`CODE_OF_CONDUCT.md`、`CHANGELOG.md`、`RELEASE.md` 为英文版，对应 `*.zh-CN.md` 为简体中文版；`docs/governance/*.md` 同理。中英文必须在同一个 PR/MR 中同步更新。
- GitHub 使用 `.github/` 的英文优先模板与英文标签；GitX 使用 `.gitlab/` 的中文优先模板与中文标签（`缺陷`、`功能`、`设备适配`、`文档`、`待分诊`），并补齐平台、版本、复现步骤与脱敏证据。
- 详细分支模型、评审与发布流程见 [docs/governance/BRANCHING.zh-CN.md](docs/governance/BRANCHING.zh-CN.md) 与 [docs/governance/I18N.zh-CN.md](docs/governance/I18N.zh-CN.md)；本地提交前运行 `node scripts/check-repo-governance.mjs`。

## 代码与注释约定

这套约定参考了 GB/T 8567-2006《计算机软件文档编制规范》、GB/T 25000.51-2016
对易理解性/可维护性的要求、ISO/IEC 25010 的可维护性模型，以及 Google TypeScript
Style Guide 和 Node.js/OWASP 的安全实践。落地时按下面的顺序取舍，别为了凑注释而注释。

1. **模块头写清职责和边界。** 每个 `src/**/*.ts(x)` 第一段用一两句中文说明“这个文件
   负责什么、不负责什么”。协议名、错误码、字段名保留英文原样，不硬翻。
2. **公开导出写 JSDoc。** `export` 出去的函数、类、接口至少说明参数含义、返回值、
   失败时会抛什么错；有副作用的（写文件、起进程、改全局状态）必须单写一句。
3. **注释解释“为什么”，不复述代码。** 优先记录踩过的坑、兼容旧版的妥协、安全边界
   和性能取舍，例如“这里不能用 `sort`，会话上限只有几十条”“旧版会留下撤销设备
   的 tombstone，升级时顺手清掉”。看到代码就能看懂的地方不要加 `// 循环遍历` 这类废话。
4. **安全相关注释写明威胁模型。** 认证、Cookie/CSRF、路径穿越、符号链接、下载校验、
   子进程参数这些位置，要说明攻击者能控制什么、失败时是拒绝还是回退，以及为什么这样
   不会把内部路径或令牌带进错误响应/日志。
5. **注释语气自然。** 用普通开发者平时说话的口吻，短句为主；中文里夹英文术语可以，
   不要用模板化的“本模块旨在……”“通过……以实现……”。英文注释只保留在外部 API
   契约或容易引起歧义的地方，同一文件内不要中英文混着写大段说明。
6. **删掉过期注释比补注释更重要。** 改逻辑时同步改同一函数里的注释；删除的功能连同
   对应注释一起删，不留“以前这里会……”的考古记录，除非它解释了兼容性原因。
7. **性能优化要有证据。** 改热点路径前先看调用频率和数据结构复杂度；像限流桶清理、
   多网关设备合并这类改动，补单元测试把边界锁住（见 `tests/rate-limiter.test.ts`）。

## 提交前检查

1. `npm run check:version` 通过。
2. `npm test` 通过。
3. 涉及移动端布局、配对或网关的改动，补一条可复现的验证步骤。
4. 涉及发布包时，执行 `npm pack` 与 `sh installer/build-release.sh`，确认四个产物生成。

## 发布

版本号、tag 与发布包必须一致。发布流程见 [RELEASE.zh-CN.md](RELEASE.zh-CN.md)；安装脚本说明见 [installer/README-INSTALL.md](installer/README-INSTALL.md)。

公开仓库：<https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin>

## 许可

提交即表示同意以 AGPL-3.0-only 许可发布，见 [LICENSE](LICENSE)。
