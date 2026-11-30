# OpenCode 2.4.2 · Phase 2 配置与权限验收

验证日期为 2026-11-29 至 2026-11-30。实施分支为 `feat/opencode-v2`。本阶段覆盖配置生成、权限矩阵、常规 Code Mode 和本地业务插件。

## 原生配置

- 删除 Phase 1 配置转换，直接生成 2.4.2 的 `model`、`providers`、`policies`、`permissions`、`agents`、`mcp.servers`、`media` 和 `compaction`。Build、Plan 和轻量实例均通过原生 `/api/config` 来源与内容核对。启动额外验证 Zen 插件已加载。
- 四种协议只放行 `zen-selected`，使用 `settings.transport:"http"`，由现有 `gateway.ts` 设置本地端口、运行时令牌及审计头。配置保留 Provider 的三种超时限制、用户能力开关、v2 图片 `auto_resize` 和上下文预留。推理深度使用原生 variant，UI 的最高档在可用时匹配 `max` 或 `xhigh`，否则回退到已提供的 `high`。
- Windows x64 原生探针使用相同配置生成函数和真实网关。普通 OpenAI-Compatible 走完整 SSE。Responses、Anthropic 和 Gemini 捕获并核对了路径、审计头和 `high` 字段，mock 随后返回 400。 [协议探针](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase2-protocols.log)

## 权限与业务插件

- Build 使用 `full_codemode:false` 和 `mcp.servers[*].codemode:true`。关闭原生浏览器、自动化、搜索、媒体生成、快照、格式化和 LSP，并明确拒绝机器、工作树、Artifact、会话及模型管理工具。Skills 发现使用 `/api/skill`，配置与界面同时拦截 `opencode`、`customize-opencode`。
- 采用收紧权限的方案，通用 HTTP `fetch` 与原生 `webfetch` 共用拒绝规则。Code Mode 的内部 `opencode:///` 请求走 shell 权限，也作了明确拒绝。联网阅读引导转到 Zen-AI MCP。插件继续保留原生 `webfetch` 的 PDF 指引与 UTF-8 16 KiB 截断。
- Plan 从 deny-all 开始，仅暴露 `glob/grep/read/question`，并保留读指定输入目录所需的路径授权。轻量调度仅暴露指定五个产品 MCP 工具。原生探针强制 Plan 写入，工作区没有产生文件，并精确断言了轻量工具清单。
- Build 的 `explore` 自动放行，`general` 保持 ask。Explore 单独限制为 `glob/grep/read`，插件同时过滤工具目录、权限评估和尝试执行。原生探针给父会话显式放行 edit 并尝试子代理写入，仍被拒绝。保留并发 2、单轮 16 的准入上限，结构化后台完成消息用于释放并发名额。
- `Plugin.define` 在原生 `write/edit/patch` 的前后钩子中提交文件路径和调用 ID，成功与失败都会结束追踪。已存在的文件需要主进程确认和已验证的备份，拒绝时原文件不变。原生探针还验证 `rm`、`del` 和 `Remove-Item` 均发出审批请求，拒绝后测试文件保持原样。跨父会话恢复子任务在执行前校验 `parentID`。 [原生权限及文件探针](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase2-native.log)
- 旧的应用插件自动续跑拦截代码已移除，压缩交给 v2。旧合成消息的系统提示词补写代码保留到 Phase 3。当前 v2 配置为各模式生成静态 agent system 指令，会话级 `instructions/entries` 跟随下一阶段迁移。

## 检查范围

- `pnpm build:check` 最终通过，641 个测试文件、7,364 项通过、10 项跳过。首轮发现轻量调度测试的 v1 字段和提示词长度超限，已修正并完成全量重跑。 [全量检查日志](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase2-build-check-final.log)
- 11 个定向测试文件通过，覆盖配置、文件变更、文件审批、MCP 集成、Skills、客户端、进程生命周期、插件与备份。 [定向测试日志](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase2-targeted.log)
- 端到端会话事件、权限弹窗回传、历史读取与小版本适配仍属于 Phase 3，完整应用冒烟与安装包回归属于 Phase 5。原生 Phase 2 探针使用本地 mock 和 API 直接核对这些权限与插件行为。
