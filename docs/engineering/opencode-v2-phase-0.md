# OpenCode 1.19.6 → 2.4.2 · Phase 0 技术摸底

验证日期为 2026-11-29。分支为 `feat/opencode-v2`，基线为 `1f6ffb3e`。本阶段在临时目录安装了精确的 2.4.2 版本，业务代码和 Zen-AI 的依赖锁仍为 1.19.6。所有请求使用本地 mock 和测试凭据。测试没有打开用户的 OpenCode 或 Zen-AI 数据库。

## 准出结果

| 检查 | 结果 | 实测证据 |
| --- | --- | --- |
| 完全离线启动 | 通过 · Linux x64 | QEMU 使用 `-nic none`，系统只有 `lo`，无默认路由、无代理。向测试网段发起 TCP 连接返回 `ENETUNREACH`。冷启动 5.225 秒，第二个实例 2.764 秒。两实例各自通过 `/api/info` 返回 2.4.2。此处为软件模拟计时。 |
| 离线流式对话和 MCP | 通过 · 同一虚拟机 | 普通对话、HTTP MCP `ping`、Code Mode 内的 MCP `ping` 均得到 `session.execution.succeeded`。MCP 服务收到两次实际 `tools/call`，模型观察到各自结果。虚拟机测试退出码为 0。第二次以常规 Code Mode 复跑，并为两实例各加载一个仅含源码的本地 `Plugin.define` 插件，无本地 `node_modules`，两实例的钩子均写出标记。 |
| Windows x64 原生启动和隔离 | 通过 · 本机 | 两套新 HOME、XDG、SQLite、端口和密码同时运行，首次探针约 300 毫秒就绪。交叉认证返回 401，使用第二个实例自己的密码读取第一个实例的会话返回 404。工作区伪造的项目配置未覆盖测试模型。Windows 探针使用拒绝外网的代理哨兵，收到 0 个请求，系统断网实测在 Linux 虚拟机完成。 |
| Windows x64 Zen 网关 | 通过 · 本机 | 复用仓库现有 `gateway.ts`，6 次上游请求都有同一 `X-Zen-Model-Turn`、`inline-v1` 和预设任务 ID。未带运行时令牌返回 401，结束时结算使用同一额度令牌。收到 8 条 `tool-arguments`、2 条 `tool-input-progress` 和 6 条 `usage-observed`，普通与常规 Code Mode 的 MCP 调用均成功。`provider.use` 策略仅放行 `zen-selected`。诱饵 Provider 可写入会话偏好，执行时被拒绝，诱饵地址收到 0 次请求。 |
| macOS x64/ARM64、Windows ARM64 | 已核对包内文件 | 检查了已下载 tarball 的二进制头和 CPU 架构，所有表内归档 SHA-512 均与 npm 锁中的完整性字段一致。这些平台的进程执行与安装包实测留到后续阶段。 |

## 二进制、启动和隔离

`@opencode/cli@2.4.2` 是包装包，Windows 的两个命令名 `opencode` 和 `opencode2` 都指向包装包的 `bin/opencode.exe`。单独安装包装包时，npm 在 x64 Windows 装入了常规和 baseline 两个可选依赖。已有平台包时，以 `npm_config_offline=true` 跑包装包的 postinstall，包装包二进制和 baseline 二进制均返回 `opencode v2.4.2`。postinstall 在缺包时含主动 npm 安装分支，生产运行时应直接执行打包好的原生文件。插件、SDK 和 HTTP client 同版本安装到了临时目录。SDK 依赖树在 Node 24 有一条 `@opentui/core` Node 26.4+ 引擎警告，原生 CLI 实测正常。CLI 工作流无需引入嵌入式 `@opencode/sdk`，HTTP 类型以 `@opencode/client` 和固定版本的 OpenAPI 为准。 [npm CLI](https://www.npmjs.com/package/@opencode/cli/v/2.4.2) · [2.4.2 OpenAPI](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/protocol/openapi.json)

| 平台 | npm 平台依赖 | tarball 内文件与格式 |
| --- | --- | --- |
| Windows x64 | `@opencode/cli-windows-x64`、`@opencode/cli-windows-x64-baseline` | `package/bin/opencode.exe`，PE x64 |
| Windows ARM64 | `@opencode/cli-windows-arm64` | `package/bin/opencode.exe`，PE ARM64 |
| macOS x64 | `@opencode/cli-darwin-x64`、`@opencode/cli-darwin-x64-baseline` | `package/bin/opencode`，Mach-O x64 |
| macOS ARM64 | `@opencode/cli-darwin-arm64` | `package/bin/opencode`，Mach-O ARM64 |
| Linux x64 离线探针 | `@opencode/cli-linux-x64-baseline` | `package/bin/opencode`，ELF x64 |

隔离命令为 `opencode serve --stdio --hostname 127.0.0.1 --port 0 --log-level warn`。保持 stdin 打开，从 stdout 读取一行 `{"url":"http://127.0.0.1:PORT"}`，再验版本。关闭 stdin 可结束子进程。`--stdio` 与 `--service` 互斥，服务发现和注册只在 `--service` 分支发生，stdio 使用私有环回地址而无需共享 socket。2.4.2 的 serve 帮助中已移除 `--no-mdns`。随机 `OPENCODE_PASSWORD` 可显式传入，兼容旧变量 `OPENCODE_SERVER_PASSWORD`。stdio 分支会从子工具继承环境清除这两个变量。 [v2.4.2 启动代码](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/cli/src/server-process.ts)

子进程使用最小环境变量剪裁，保留必要的系统变量，隔离 `HOME`、`USERPROFILE`、`APPDATA`、`LOCALAPPDATA`、`TEMP/TMP`、`XDG_{CONFIG,DATA,STATE,CACHE}_HOME` 和 `XDG_RUNTIME_DIR`。实测使用 `OPENCODE_DB`、`OPENCODE_CONFIG_DIR` 和 `OPENCODE_CONFIG_CONTENT`；设置 `OPENCODE_CONFIG_PROJECT_DISABLE=1`、`OPENCODE_DISABLE_MODELS_FETCH=1`、`OPENCODE_DISABLE_CLAUDE_CODE=1`、`OPENCODE_FILEWATCHER_DISABLE=1`，配置 `update:"disable"`、`share:"disabled"`、`warming:false`。Phase 4 应将新库指向 `OpenCodeV2`，旧会话使用现有 `LegacyContinuationService`。本阶段未执行真实的旧用户迁移。配置接口 `GET /api/config` 返回按优先级排序的配置文档和发现来源数组，Phase 1 需要调整原来的配置验签逻辑。

v2 原生网关配置使用 `provider.use` 全 deny，再按顺序只 allow `zen-selected`。仍需确保动态模型切换产生的 baseURL 来自 `gateway.ts`，并用合成 `execute` 和其嵌套调用分别覆盖参数审计。

## v1 → v2 协议差异

| 项目 | 1.19.6 接口 | 2.4.2 接口与观察 |
| --- | --- | --- |
| 健康检查 | `GET /global/health`，`healthy/version` | `GET /api/info`，实测 200 JSON，顶层 `version/pid/urls/paths/capabilities`。上游类型有未就绪 503。`/global/health`、`/event`、`/permission`、`/question` 在 Windows 返回 200 HTML 的网页 fallback，客户端应验证 Content-Type 和响应字段。 |
| 认证与工作目录 | Basic、`x-opencode-directory` | Basic 固定用户名 `opencode`，缺少或错误密码实测 401。创建会话传 `location:{directory}`。接受 `location[directory]` 查询和 URI 编码的目录头，查询优先。通过 `/api/location` 实测两种方式，并用含中文及空格的会话目录完成对话。 |
| 创建会话和发送消息 | `POST /session`、`/session/:id/prompt_async` | `POST /api/session` 传 `model:{providerID,id,variant}`，响应 `{data}`。随后 `POST /api/session/:sid/prompt` 传 `{text,files?,delivery?,...}`，200 返回排队消息 `data`。POST 结束时模型仍在运行。 |
| SSE 和运行结束 | `/event`、`message.updated`、`message.part.updated/delta` | `GET /api/event` 先收到 `server.connected`，新信封为 `{id,created,type,data,location?,durable?}`。实测 `session.text.delta/ended`、`session.tool.input.started/ended`、`session.tool.called/success/failed`、`session.usage.updated`、`session.execution.succeeded/failed/interrupted`。工具调用名从 input-started 或历史关联，called/success 主要携带调用 ID。全局 SSE 跨 Location，断线后需要靠会话历史或会话日志补齐。 |
| 压缩 | `compaction` part 及旧状态 | `POST /api/session/:sid/compact`。实测 `session.compaction.started/ended/failed`，类型还定义 `delta`。事件给出 sessionID、reason 和对应结果或错误，完成事件还可带用量及持久序号。 |
| 权限审批 | `/permission`、旧 reply 请求 | `GET /api/permission/request` 或 `GET /api/session/:sid/permission`。回复 `POST /api/session/:sid/permission/:rid/reply`，body 为 `{decision:"once"|"always"|"reject",message?}`，实测 204。SSE 为 `permission.asked/replied`。asked 含 `action/resources/source`，replied 使用 `reply`。 |
| 提问交互 | `/question` 和答案数组 | `GET /api/form` 或 `GET /api/session/:sid/form`。回复 `POST /api/session/:sid/form/:fid/reply` 传 `{answer:{[字段key]:值}}`，DELETE 同一 form 资源用于取消。实测手动创建、查询、回答为 200/200/204，`form.created.data.form`、`form.replied.data.id` 均到达。原生 `question` 探针也创建了带 `metadata.kind:"question"` 的表单，回答 `q0` 后模型收到选项并继续。 |
| 历史、分叉与重试 | `/session/:id/message`、`/session/:id/fork` | `GET /api/session/:sid/message` 实测返回 `{data,cursor}`，默认新到旧，原生记录包含 `type:"idle"` 等非对话数据。实测 `POST /api/session/:sid/fork` 接受 `{before:messageID}`，向同一会话发送两条带独立标记的消息，再从第二条之前分叉，只读到第一条。重试及删除应根据实际历史 ID 评估 `revert/stage`、`revert/commit` 与 fork 的组合，留到 Phase 3 验证。 |
| 后台子代理 | `task`、`task_id`、合成文本正则 | `subagent` 输入包含 `agent`、`prompt`、`description`、可选既有 `sessionID`。实测 `experimental.job.updated.data.info` 包含 `kind:"subagent"`、父 `sessionID`、`childSessionID`、`agent`、`status`，同时收到子会话执行事件。展示名是 `Explore`，准入使用输入 ID `explore`。 |

固定版本协议来源。 [会话](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/protocol/src/groups/session.ts) · [历史](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/protocol/src/groups/message.ts) · [审批](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/protocol/src/groups/permission.ts) · [事件](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/schema/src/session-event.ts)

## Reasoning Variants

模型配置使用 `providers[providerID].models[modelID].capabilities.reasoning`，例如 `{supported:true,effort:["low","high"]}`，或者配置显式 `variants:[{id,settings}]`。待 Location 完成初始化后，`GET /api/model` 会返回可用档位。创建会话时传 `model.variant`，模型切换可使用 v2 API。UI 应将用户设置与可用档位取交集，尊重推理、工具调用、视觉能力开关。

| 协议 | 本地 mock 实测请求 | 档位字段 |
| --- | --- | --- |
| OpenAI-Compatible | `POST /v1/chat/completions` 并完成流式对话 | `reasoning_effort` |
| OpenAI Responses | `POST /v1/responses` | `reasoning.effort` |
| Anthropic | `POST /v1/messages` | `output_config.effort` 及 adaptive thinking |
| Gemini | `POST /v1beta/models/:id:streamGenerateContent?alt=sse` | `generationConfig.thinkingConfig.thinkingLevel` |

四种协议都抓到了 `low`、`high` 和自定义头。另三种协议的 mock 在捕获请求后返回 400，完整 SSE 与工具往返留到 Phase 5。探针为 Provider 显式设置 `settings.transport:"http"`，使 Responses 的请求形态可预测。 [v2.4.2 Provider 类型](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/schema/src/config/provider.ts)

## 工具清单与产品边界

Windows 宽配置的本地插件通过 `ctx.tool.list()` 捕获到以下 86 个原生注册 ID。该配置在临时环境启用条件功能与模拟媒体模型来枚举工具。另有六个测试 MCP ID。模型侧合成 `execute`，它不出现在注册清单中。模型、agent、权限和 Code Mode 决定每轮实际可见性。

| 类别 | 实测注册 ID |
| --- | --- |
| 文件与交互 | `patch`、`edit`、`glob`、`grep`、`read`、`write`、`cd`、`shell`、`skill`、`question`、`subagent`、`todowrite` |
| 网络与媒体 | `webfetch`、`websearch`、`generate_image`、`generate_video` |
| 原生自动化 | `automation_create`、`automation_list`、`automation_pause`、`automation_resume`、`automation_delete` |
| 会话、工作树、模型、MCP | `opencode_session_rename`、`opencode_session_move`、`opencode_session_interrupt`、`opencode_session_search`、`opencode_session_read`、`opencode_worktree_create`、`opencode_worktree_list`、`opencode_worktree_remove`、`opencode_models`、`opencode_list_mcp_events`、`opencode_list_mcp_resources`、`opencode_read_mcp_resource` |
| Artifact 与 Machine | `opencode_artifact_create`、`opencode_artifact_read`、`opencode_artifact_update`、`opencode_artifact_delete`、`machine_list`、`machine_copy`、`machine_move`、`machine_forward`、`machine_unforward` |
| 浏览器 | `browser_tabs_list`、`browser_tabs_open`、`browser_tabs_focus`、`browser_tabs_close`、`browser_navigate`、`browser_back`、`browser_forward`、`browser_reload`、`browser_stop`、`browser_frames`、`browser_snapshot`、`browser_find`、`browser_evaluate`、`browser_click`、`browser_hover`、`browser_drag`、`browser_fill`、`browser_fill_form`、`browser_select`、`browser_check`、`browser_press`、`browser_scroll`、`browser_wait`、`browser_screenshot`、`browser_dialog`、`browser_files_upload`、`browser_files_drop`、`browser_files_list`、`browser_files_get`、`browser_console`、`browser_network_list`、`browser_network_get`、`browser_trace_start`、`browser_trace_stop`、`browser_trace_analyze`、`browser_cpu_start`、`browser_cpu_stop`、`browser_cpu_analyze`、`browser_heap_snapshot`、`browser_heap_summary`、`browser_heap_query`、`browser_heap_object`、`browser_heap_compare`、`browser_lighthouse` |

- **Build** 采用常规 Code Mode。实测 `full_codemode:false`、MCP `codemode:true` 时，实际发起嵌套 MCP 调用；对单一 MCP tool ID 设为 deny 后，该工具从目录移除，强制调用也未到达服务。实验完整模式的 `Bun.write` 经内部写文件服务，可能绕过 Zen-AI 插件对工具调用的覆盖确认和文件上报，暂不启用。常规模式的通用 `fetch` 检查 `webfetch` 权限，但单独走 HTTP，实测在允许时能读完整的 38 KB。启用 Build Code Mode 前应封住该旁路或给它接上等效 PDF 与 16 KB 规则。 [Code Mode 工具策略](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/core/src/tool/model-policy.ts) · [Code Mode 文件实现](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/core/src/codemode/bun.ts)
- **Plan** 试用了显式 deny-all 再 allow `glob/grep/read/question`。模拟强制写入、shell、execute 和 MCP 全部失败，未写文件或发出 MCP 请求。原生 Plan 允许在指定位置写方案，Zen-AI 必须显式禁用。 [权限契约](https://opencode.ai/docs/permissions/)
- **删除确认** 对 `shell` 使用有序 `rm *`、`del *`、`Remove-Item *` ask 规则。三种命令都创建了带原始命令资源的 2.4.2 审批，回复 reject 得到 204，临时文件保持原样。Zen-AI 弹窗和覆盖备份在 Phase 2 接入时验收。
- **轻量定时** 以相同思路精确暴露 `create_file`、`ocr_file`、`present_files`、`read_document`、`web_search` 五个本地 mock MCP 工具。白名单内 `read_document` 实际执行，强制请求 `execute` 和名单外 MCP 均失败。
- **后台子代理** 把准入规则放在 `agents.build.permissions`，`explore` allow，`general` ask；给 `agents.explore.permissions` 配拒绝优先、仅 `glob/grep/read` 的明确白名单。两个 Explore 启动相隔 14 ms，都在任一完成前进入 running，强制 shell 失败；General 出现审批，拒绝后未创建任务。原生 Explore 默认允许 shell 及外部目录，父会话级规则还会继承并可能覆盖子代理限制。并发数与单轮次数仍由 Zen-AI 控制。 [内置代理权限](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/core/src/plugin/agent.ts)
- **重叠工具** 实测 `automations:false` 移除 `/automation` 和五个工具；`plugins:["-opencode.browser",...]` 移除所有原生浏览器工具及浏览器技能；`experimental.image_generate:false` 和 `experimental.video_generate:false` 即使有模拟媒体模型也移除生成工具。`websearch:false` 后 `websearch` 仍在内部注册表中，已从模型和 Code Mode 目录消失；保留显式 deny 规则。继续使用 Zen-AI 的 AutomationService、搜索、浏览器与媒体工作台。 [2.4.2 发布说明](https://github.com/anomalyco/opencode/releases/tag/v2.4.2)
- **二期能力** 配置使用 `snapshots:false`、`lsp:false`、`formatter:false`，浏览器插件整体关闭也包含 Chrome/Edge 登录态功能。Skills 继续保留用户技能发现，在现有 `customize-opencode` 黑名单加上 v2 本机自改配置技能 ID `opencode`，可映射到 `skill.use` 策略。 [v2.4.2 配置类型](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/schema/src/config.ts)

## Plugin.define 与旧补丁

实测本地插件目录以 `package.json` 导出 `./server`，服务端模块从 `@opencode/plugin` 导入 `Plugin`，返回 `Plugin.define({id,setup})`。以 `plugins` 配置目录，已验证可从本地加载并执行钩子。旧 `plugin` 单文件入口需要改成此目录形态。 [插件加载说明](https://opencode.ai/docs/plugins/) · [2.4.2 插件类型](https://github.com/anomalyco/opencode/tree/v2.4.2/packages/plugin/src)

| 旧行为 | v2 探针证据 | Phase 2/3 处理 |
| --- | --- | --- |
| 终态回答后压缩复活 | 达到压缩阈值后一次主要生成和一次后台摘要，等待期间无额外主要生成。第二条用户消息使用摘要，仅发起一次主要生成。 | 对应 `experimental.compaction.autocontinue` 守卫可退场。v2 `ctx.session.hook("compaction",...)` 处理摘要请求与结果，API 已无等价的布尔 autocontinue 钩子。 |
| 后台续跑丢失系统提示词 | 原生 `PUT /api/experimental/session/:sid/instructions/entries/:key {value}` 写入的标记贯穿父会话三次请求，含后台完成后续跑。子会话不继承父会话该标记。 | 系统提示词迁到按会话持久的 instructions entry。完成迁移回归后移除合成消息正则补写。插件另有可改写 `event.system/messages` 的 `context` 钩子。 |
| 空摘要截断 | 模型连续两次回空摘要时，原生重试一次，结束为 `Compaction produced no summary`。检查点状态 failed，原输入标记仍在 `/context`。 | 对应空摘要补偿可退场。仍需在应用层处理压缩失败及 overflow。 |
| 老 `doom_loop` 恢复 | 连续三次格式正确但缺少 URL 的 `webfetch` 返回可纠正的工具错误，模型原生继续。后台 General 的拒绝场景也未出现旧 `doom_loop`。 | 区分 v2 的执行中断与工具错误。其余无效参数、合法重复调用、用户拒绝及中断行为在 Phase 3 跑应用级回归后再决定移除范围，保留步数和超时上限。 |
| 文件变更追踪、覆盖确认 | `ctx.tool.hook("execute.before"/"execute.after",fn)` 提供 `tool/input/sessionID/id/messageID/agent/codemode`。真实 `write({path,content})` 成功和故意写到目录失败，前后调用 ID 一致，after 分别为 completed/error。 | 保留 `ZEN_FILE_CHANGES_URL` 的 begin/finish，按成功和失败实际收尾。编辑路径改读 `path`，`patch` 读 `patchText`。删除确认与覆盖备份要按新 `shell/edit` 权限及工具数据重验。 |
| 跨父会话子任务隔离 | 强制从其他父会话恢复同一 child，v2 原生失败，未访问子代理结果。 | 保留产品侧 `parentID` 显式检查，读取 `ctx.session.get({sessionID})`，以调用者会话 ID 校验。 |
| `webfetch` PDF 与 16 KB | 真实 `application/pdf` 返回结构化错误，嵌套原因含 MIME。after 替换错误指引后，下一条模型请求包含引导且无 PDF 字节。成功结果可改写 `result.output` 和 `result.content`，38,000 字节夹具的模型可见内容变为 15,993 ASCII 字节。 | 保留 Zen PDF 解析手递、伪装文本的 `%PDF-` 检测及 UTF-8 16 KB 限制。普通 webfetch 钩子与 Code Mode 的 `fetch` 权限一起验证。 |

## 仓库基线检查

`pnpm build:check` 的 lint、格式、主进程和渲染进程类型检查、OpenAPI 校验均通过。第一次全量单测有 639 个文件通过，唯一失败文件为 `python-runtime.test.ts`。独立 worktree 首次安装带 `--ignore-scripts`，因此缺少 Electron 40.8.0 运行时，测试提前退出并使两条断言失败。为 worktree 补齐与原工作区相同的 40.8.0 原生分发后，复跑该文件的 8 项测试全部通过。基线结果包含全量首跑和失败文件复跑。 [全量基线日志](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/repo-build-check.log) · [修复环境后的单文件日志](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/python-runtime-fixed.log)

## 本机可复现证据

临时目录包含探针、fixture 数据和 JSON/SSE 日志。npm 下载和 QEMU 准备发生在离线试验之前，虚拟机运行期间没有虚拟网卡。Phase 5 规定的打包、双平台离线和完整冒烟仍按实施计划验收。

- [Windows 网关探针](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/spike-gateway.mjs) · [网关与审批表单日志](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/gateway.log)
- [Provider allowlist 与诱饵日志](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/gateway-policy.log) · [原生提问与三种删除审批日志](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/native-interactions.log) · [历史分叉边界日志](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/history.log)
- [无网卡启动与流式对话日志](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/offline-boot.log) · [无网卡本地插件重试日志](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/offline-plugin-boot.log) · [Linux 探针](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/spike-offline-plugin.mjs) · [临时虚拟机镜像生成器](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/linux-image-plugin.py)
- [工具清单探针日志](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/contracts-inventory.log) · [权限、轻量与子代理日志](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/contracts-matrix.log) · [四协议推理请求日志](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/contracts-reasoning.log)
- [压缩、写文件与长输出 JSON](C:/Users/zen_z/AppData/Local/Temp/zen-v2-spike-patches/case-0x41UR/results.json) · [PDF 引导 JSON](C:/Users/zen_z/AppData/Local/Temp/zen-v2-spike-patches/case-rllZtR/results.json)
