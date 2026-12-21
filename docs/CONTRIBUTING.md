# 参与贡献

感谢你愿意改进 DSH Reader！这是一个 MIT 许可的开源项目，欢迎 issue、文档、测试、跨平台验证与新功能。

## 开发环境

- Node.js ≥ 22.18（开发用 24）；
- pnpm 或 npm；
- Windows 上的 DeepSeek Harness Desktop `0.3.0-rc.2` 用于真实集成测试。

```powershell
pnpm install
pnpm verify
```

`pnpm verify` 依次执行：esbuild 构建 Host/Client → TypeScript 类型检查 → 全部单元测试 → 包结构与模块加载校验。

只跑某一层：

```powershell
pnpm build
pnpm test:core
pnpm test:host
pnpm test:client
```

## 目录所有权建议

- `src/shared/contracts.ts` 是跨层契约：改动前先想清楚是否真的必要；改动后同步核心、Host、Client、测试与文档。
- `src/core` 保持纯 TypeScript：不要引入 DOM、Electron、DSH 或网络依赖；位置范围以 `Chapter.text` 的 UTF-16 偏移为准。
- `src/host` 不直接 import `@deepseek-ai/*` 运行时包；通过 `ctx`（`sessionController`、`tools`、`systemPrompt`、`connection.fetch`）访问 DSH。真实 API 形状集中在 `session-bridge.ts`。
- `src/client` 只 external `react`；不要 import DSH 内部客户端 UI 包，不要修改其它插件 DOM。颜色只用 `--dsw-alias-*` / `--dsw-specific-*` token 及其 `color-mix` 派生。

## 提交前检查清单

1. `pnpm verify` 通过。
2. 新增/改变行为有对应测试；涉及真实 DSH 会话/路由/工具注册的改动，在 Windows DSH Desktop 中实际安装并验证。
3. 不提交 `node_modules/`、`dist/`、`release/`、本机绝对路径、`~/.dsh` 下的数据或任何真实书籍/账号内容。
4. 涉及 UI 的改动，检查明暗主题、窄窗口、键盘操作与文案本地化。
5. 不输出幻觉功能：更新 `README`、`docs/AGENT-TOOLS.md` 与 `CHANGELOG.md` 中受影响的描述与限制。

## 调试真实插件

- 修改源码后运行 `pnpm build`；如果已在 DSH 中安装本地目录，可在 DSH 插件管理器对本插件行重新启用/重载（或重启 DSH Desktop）让新的 `dist/` 生效。
- 查看 DSH 开发者工具或 Host 日志：`connection.fetch` 路由、`tools.register`、`systemPrompt.section` 在插件激活失败时会报告原因；优先检查 `package.json` 的 exports、`cordis.patch.yml` 名称、Host bundle 导出（`inject` / `apply`）与 Client 工厂返回的 plugin 形状。
- 不要手工改写 DSH profile 的 `package.json` 或 `cordis.patch.yml`；通过 DSH 的插件管理机制安装/启停。
- 真实 DSH 源码可通过 DSH 的 `app.asar` 用 read 工具直接阅读；`scripts/peek-dsh.mjs` 是辅助查阅脚本。

## 设计新功能时的边界

- **位置优先**：引用、标记、同步上下文都应以书内稳定位置为基础，而不是依赖复制文本或屏幕像素。
- **会话意识**：任何“AI 对话”都必须落到真实 DSH 会话；不要引入旁路模型调用或私有聊天存储冒充会话。
- **省上下文**：工具与系统提示默认简洁、有界、可续读；避免把整章/全书自动塞进每次请求。
- **同步节制**：只有用户正常翻下一页才触发自动同步；其它导航不触发。新增触发入口时请补同步矩阵测试。
- **跨平台**：Host 用 `node:path`、`os.homedir()`、环境变量等跨平台 API；不要写 Windows 盘符或 shell 命令。UI 不假设固定像素窗口。

## 报告问题

请附：DSH 版本、操作系统、复现步骤、预期/实际行为、浏览器或 Host 日志中的错误（去掉个人路径/会话内容/书籍内容）。安全或隐私问题请避免在公开 issue 里附带真实书稿或会话内容。
