# OpenCode 2.4.2 最终验收

验收日期为 2026-11-30，分支为 `feat/opencode-v2`。构建使用 Node 24.15.0 和 pnpm 10.27.0。Windows x64 验证使用真实 2.4.2 平台二进制、临时工作区和本地 mock Provider/MCP，模型费用为零。解包产物来自 Electron 40.8.0 的 `pnpm build:unpack`。

## 运行时行为

- 三套冒烟以私有 SQLite 和标准输入管道启动 2.4.2，检查进程身份、鉴权、配置来源及离线插件激活，再使用 v2 会话和 SSE 协议。三个脚本的模型请求均经 Zen 网关转发。
- 普通 Build 压缩沿用原生工作流。Zen 插件通过 v2 压缩钩子将图片和工具返回的文件转换为含类型及文件名的文本描述。附件测试核对摘要请求没有 Base64、原始历史仍可读取，以及下一轮同时收到检查点和最近交流。
- 模型上下文超限会触发原生压缩并继续执行。连续超限和空摘要保留原始历史。普通 HTTP 413 由 2.4.2 作为请求体过大错误结束，随后仍可继续已有会话。
- 诊断导出读取内置 CLI 的版本，安装产物使用随包运行时清单。外部 CLI 管理继续沿用 `CodeToolsService.ts` 的 `opencode-ai` npm 包名。检索命中的 `1.19.6` 均已核对为历史验收记录、升级测试夹具或无关的 `@types/body-parser` 版本。

## 零费用冒烟

| 命令或参数 | 验证内容 |
| --- | --- |
| `pnpm smoke:opencode` | 认证启动、私有配置、两个 HTTP MCP、Skills、迟加入 PATH 的私有工具、合成上下文延续、网关任务与额度令牌、用量、Code Mode 调用和工具审计、写入记录、压缩、模型切换、取消、分叉和撤回。 |
| `-- --lightweight` | 五个 MCP 工具的精确清单，调用白名单工具，拒绝 `execute`。 |
| `-- --permissions` | 工作区、临时目录和授权目录写入，外部目录一次性审批及拒绝，覆盖确认和备份，`rm`、`DEL`、`RD`、`remove-item` 删除审批。 |
| `-- --plan` | 原生工具清单为 `glob`、`grep`、`read`、`question`，尝试写入或执行均被拒绝。 |
| `-- --reasoning` | 标准变体 `high` 到达上游模型请求，原生 `patch` 写入经文件变更桥核验。 |
| `-- --capacity` | 100 万上下文、90 万输入和 12.8 万输出，网关收到 12.8 万输出上限，保留压缩预留。 |
| `-- --context-recovery` | 模型上下文超限恢复、持续超限失败、普通 HTTP 413 保留历史，以及 Plan 无损读取超大输入的起止段。 |
| `-- --completion-guard` | 已完成回答在压缩后不重启，工具执行中压缩后继续交付，项目插件隔离，原生 webfetch 和 Code Mode fetch 皆未访问 PDF 夹具。 |
| `-- --loop-recovery`、`-- --invalid-loop-recovery` | 重复的原生无效只读调用触发一次参数修正，再次失败后生成无工具总结，保留已验证证据，下一轮恢复 Build。 |
| `pnpm smoke:opencode:attachments` | 大图缩至 2000 像素、Base64 小于 5 MiB，多图与文本同时送达，完整读取 9,900,423 字节 PDF，原生和产品 SSE 客户端消费 13,201,282 字节事件，压缩叙事与失败回归。 |
| `pnpm exec tsx --tsconfig tsconfig.node.json scripts/opencode-collaboration-smoke.ts` | 两个 Explore 并发、子任务上限和归属、General 审批、原生多选和跳过表单、父会话先完成及后台结果续跑、精选 MCP 审批、文件恢复和中断。 |

除完整命令外，表中参数均附在 `pnpm smoke:opencode` 后。12 项均退出 0。源码普通场景为 12 次本地模型请求，附件为 17 次，协作为 27 次。质量检查的证据解析器也接受了源码和包内的两套结果。

## 构建与产物

- `pnpm build:check` 退出 0。全量 642 个测试文件通过，7,385 项通过，9 项跳过。
- 定向测试通过 43 个文件、419 项，覆盖 OpenCode 全量单元测试、`OpenCodeHistoryPersistence.test.ts`、`OpenCodeSessionReset.test.ts`、v1 升级隔离、诊断及脚本回归。
- `pnpm runtime:opencode`、`pnpm typecheck:node`、`pnpm typecheck:web`、`pnpm exec electron-vite build` 与 `pnpm build:unpack` 均退出 0。使用预热缓存、`npm_config_offline=true` 及拒绝代理重跑运行时安装和解包，离线安装恢复 274 个依赖，解包再次退出 0。
- 实际解包目录为 `dist/win-unpacked/resources`。`check-packaged-agent-runtimes.js <resources> windows x64` 执行了包内 OpenCode 2.4.2 和 ripgrep 15.2.0，并校验原生二进制架构、离线插件文件和许可证。包内 `opencode-runtime/server.mjs` 与源文件 SHA-256 一致。
- `pnpm smoke:opencode <resources>` 和 `pnpm smoke:opencode:attachments <resources>` 直接采用包内二进制及插件。测试环境仅配置本地模拟服务，对代理感知的外网请求使用拒绝代理。

## 自动化记录

- [普通冒烟](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-final-smoke-default.log) · [轻量](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-final-smoke-lightweight.log) · [权限](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-final-smoke-permissions.log) · [Plan](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-final-smoke-plan.log)
- [推理](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-final-smoke-reasoning.log) · [容量](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-final-smoke-capacity.log) · [上下文](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-final-smoke-context-recovery.log) · [完成边界](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-final-smoke-completion-guard.log)
- [循环恢复](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-final-smoke-loop-recovery.log) · [无效调用恢复](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-final-smoke-invalid-loop-recovery.log) · [附件](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-final-smoke-attachments.log) · [协作](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-final-smoke-collaboration.log)
- [定向测试](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-evidence-targeted.log) · [冒烟证据与脚本检查](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-quality-regression.log) · [全量构建检查](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-build-check-final.log) · [主进程类型检查](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-gateway-node.log) · [渲染进程类型检查](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-evidence-web.log)
- [缓存离线安装](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-runtime-offline.log) · [生产构建](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-vite.log) · [Windows 解包](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-unpack.log) · [缓存离线解包](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-unpack-offline.log)
- [包内完整性](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-final-packaged-checker.log) · [包内普通冒烟](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-final-packaged-default.log) · [包内附件冒烟](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-final-packaged-attachments.log) · [产物 SHA-256](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-final-packaged-hashes.json) · [质量证据解析](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase5-evidence-quality-parser.log)

## 待人工验收

- Windows 桌面用新的测试用户数据目录验证完全断网冷启、授权与问答表单、可中断 Explore、附件预览和诊断导出。后台定时任务及微信或飞书首次续接用测试账号和测试会话执行。
- Windows 桌面使用 1.19.6 测试数据的独立副本升级，核对原会话全文可读、首次续聊、新消息重试/删除/分叉和旧目录哈希。签名 NSIS 安装、覆盖安装及回滚在隔离测试机验证。
- macOS Intel 和 Apple Silicon 各安装对应签名包，查看 Gatekeeper 首次打开、应用移至 Applications 后的资源解析、内置 CLI 与离线插件加载，以及断网冷启。对这两种架构运行产物完整性脚本、普通冒烟和附件冒烟。
- Windows ARM64 使用原生 Windows ARM64 和相应 Electron 包运行完整性脚本、普通冒烟及附件冒烟，检查 CLI 和 ripgrep 的 ARM64 架构、工具授权以及打包路径中包含中文和空格的情况。按相同检查覆盖发布的其他 ARM64 目标。
