## 变更内容

<!-- 用一两句话说明改了什么、为什么改。中文优先；附英文也可以。 -->

## 变更类型

- [ ] 缺陷修复
- [ ] 新功能
- [ ] 设备 / 平台适配
- [ ] 安装器 / 打包 / 发布
- [ ] 文档 / 仓库治理 / CI
- [ ] 重构或性能优化
- [ ] 安全加固

## 影响范围

<!-- 列出 Host 运行时、网关、访问面板、安装器、iOS/watchOS、Android/Wear OS、HarmonyOS/鸿蒙手表、OPPO/vivo/小米手表、文档或流水线。 -->

## 验证结果

<!-- 贴出实际执行的命令与结果；界面改动请附截图或录屏。 -->

- [ ] `npm run typecheck`
- [ ] `npm test`
- [ ] `npm run build`
- [ ] `npm run check:version`（涉及版本或发布文件时）
- [ ] 在受影响平台完成真实连接/配对验证

| 平台 | 版本/机型 | 结果 |
| --- | --- | --- |
|  |  |  |

## 兼容与安全

- [ ] 与官方 DeepSeek Harness 插件共存；`cordis.patch.yml` 不禁用官方组件。
- [ ] Windows、macOS、Linux 行为一致，或已说明平台差异。
- [ ] 未提交或打印凭据、设备令牌、Cookie、证书私钥和个人绝对路径。
- [ ] 协议、数据目录或存储格式变化保持向后兼容，或已补迁移说明。

## 文档与国际化

- [ ] 行为变化已同步更新中英文文档。
- [ ] GitHub 侧模板/文档保持英文优先，GitX 侧模板/文档保持中文优先。
- [ ] 涉及发布时已同步更新 `CHANGELOG.zh-CN.md` / `CHANGELOG.md` 与 `RELEASE.zh-CN.md` / `RELEASE.md`。

## 关联议题

<!-- 关闭或关联的 issue：Closes #... / Refs #... -->
