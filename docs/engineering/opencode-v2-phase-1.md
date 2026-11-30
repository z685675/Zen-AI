# OpenCode 2.4.2 · Phase 1 运行时验收

验证日期为 2026-11-29。实施分支为 `feat/opencode-v2`。Phase 1 准出以新内核、离线插件、隔离进程和本地启动协议为范围。

## 运行时、打包与数据隔离

- 应用依赖锁定 `@opencode/cli@2.4.2`，插件运行时锁定 `@opencode/plugin@2.4.2`。开发态从作用域平台包定位原生二进制，x64 优先 baseline。打包复制单个经过架构验证的二进制和完整的插件安装目录到 ASAR 外。应用运行时只加载本地 `Plugin.define` 入口。
- 以 `serve --stdio --hostname 127.0.0.1 --port 0` 拉起私有进程，只接受 stdout 的环回 JSON 地址。Basic 密码每次生成。`/api/info` 必须报告预期版本和本次启动的 PID。`/api/config` 必须与预置的私有目录和配置文档一致。关闭 stdin 后等待进程退出，超时才回收进程树。
- SQLite、会话绑定和输入文件使用 `OpenCodeV2`。Windows 将 `ProgramData` 重定向到私有目录。macOS 和 Linux 若存在 2.4.2 无法重定向的系统托管设置，会在启动前报错。旧数据续聊接入留在 Phase 4。
- JSON 响应校验媒体类型，保留 204 空响应处理。JSON 和 SSE 都拒绝 HTML fallback 与 HTTP 重定向。当前启动配置只允许经 Zen 网关的 `zen-selected`，原生工具权限保持 deny-all。会话协议、权限矩阵及插件业务钩子随 Phase 2/3 迁移。 [2.4.2 启动实现](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/cli/src/server-process.ts) · [2.4.2 配置接口](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/protocol/src/groups/config.ts)

## Phase 1 准出证据

| 检查 | 结果 |
| --- | --- |
| 本阶段定向单测 | 8 个文件、99 项通过。包括 executable、offline、process、processDiagnostics、client、config、打包和质量审批测试。 [定向单测日志](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase1-unit-final.log) |
| 离线插件准备 | `pnpm runtime:opencode` 成功，生成固定的 274 包离线安装。 |
| Windows x64 开发与打包资源启动 | 实际复制 ASAR 外资源后通过包校验，原生二进制报告 2.4.2。两个打包资源实例约 0.89 秒就绪，插件 active，PID 和配置校验通过，交叉认证返回 401，关闭 stdin 均以 0 退出。工作区和系统配置诱饵未进入有效配置，旧目录哨兵保留。 [打包资源探针](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase1-packaged-startup.log) |
| Linux x64 完全离线 | QEMU 使用 `-nic none`，只有 loopback，外网连接探针返回 `ENETUNREACH`。用完整离线插件树同时启动两个实例并通过相同的版本、PID、插件、配置、认证和退出检查。软件模拟下全探针约 27 秒。 [无网卡探针日志](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase1-offline-boot.log) |
| 仓库提交检查 | `pnpm build:check` 通过。Lint、格式、Node/Web 类型与 OpenAPI 校验通过。全量单测 640 个文件通过，7,361 项通过，10 项跳过。 [全量检查日志](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase1-build-check.log) |
| 平台验证范围 | Windows 系统断网、macOS 和 Windows ARM64 实机以及完整安装包留到 Phase 5。 |

## Phase 2/3 已确认的验收项

- Phase 2 显式禁用或拒绝 `machine_*`（含端口转发）、`opencode_worktree_*`、`opencode_artifact_*`、`opencode_session_*` 和 `opencode_models`。原生浏览器及本机登录态、`/automation`、`websearch`、生图/生视频、Snapshot、LSP、Formatter 继续关闭。Skills 同时拦截 `customize-opencode` 与 `opencode`。
- Build 使用 `full_codemode:false` 和 MCP `codemode:true`。启用前为通用 `fetch` 实施等效 PDF 和 16 KB 处理，或收紧 `webfetch` 并引导使用 Zen-AI 的 `mcp__assistant__read_webpage` / `read_paper`。Plan 和轻量模式继续拒绝 `execute`。
- 自动放行 `explore` 的前置条件为 `agents.explore.permissions` 先拒绝全部，再仅允许 `glob/grep/read`。必须覆盖父会话规则继承测试。`general` 继续 ask，子代理并发和单轮次数上限保留。
- Phase 3 将实验性 `instructions/entries` 和 `experimental.job.updated` 分别集中在 `client.ts` 与事件适配层。后续 JSON 请求继续通过统一媒体类型校验。
