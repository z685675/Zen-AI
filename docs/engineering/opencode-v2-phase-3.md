# OpenCode 2.4.2 · Phase 3 验收

工作分支为 `feat/opencode-v2`，基线为 Phase 2 提交 `a338c93c`。真实运行时验证在 Windows x64 上使用独立工作目录、新版临时 SQLite 和本地 mock Provider。模型请求全部经过 Zen 网关，外网代理哨兵收到 0 个请求。

## 协议与应用行为

- 客户端使用 `/api/session`、`/api/session/:sid/prompt` 和 `/api/event`。SSE 解析层接受 v2 事件信封及省略时间戳的 `server.connected`。应用通过执行终态和持久化历史核对完成状态，并在断线后恢复同一会话。
- 会话指令由客户端写入 `zen-session` 持久指令条目。父会话收到后台子代理通知后的续跑继续使用该条目。父会话的条目不会继承到子会话。已移除 v1 合成消息补写插件。
- 权限原生回复使用 `decision`。桌面交互中的单次同意仍发送 `once`。提问按字段键提交字符串或字符串数组，用户跳过时发送空答案映射，畸形或无法呈现的表单使用原生取消。
- 子代理状态来自 `experimental.job.updated`。应用验证原生 `parentID`，并等待父会话处理带结构化元数据的结果通知。原生插件持续负责并发 2 个、单轮 16 次的限制。移除了 2.4.2 源码未读取的 `OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS`。
- 文本、思考与工具结果可从历史恢复。用量优先采用完整网关观测，缺项时使用原生步骤和本轮原生会话增量。压缩失败会在缺少后续有效回答时上报。应用保留空闲与人工等待超时、原生重试预算以及父子会话合计 100 个模型步骤上限。
- 连续三次失败且可确认缺少必要参数的已知只读工具触发有界恢复。真实 2.4.2 演示中出现三个原生工具失败，应用中断该次执行，提交一次续跑并收到回答。原生空摘要失败保存原对话，应用层移除了删除空摘要和标记的旧补丁。
- 读取历史时按原生游标请求正序，使用原生消息 ID 定位。重试在所选用户消息之前分叉，分叉精确到所选问答边界。可截断的尾段删除用副本上的原生 revert 且关闭文件回滚，中段删除用过滤后的原生导入，保留后续条目。展示记录提交失败时恢复原绑定。

## Windows 原生验证

应用服务探针使用真实的 `OpenCodeService`、`editNativeHistory`、Zen 网关和 2.4.2 进程，并以本地替身提供桌面授权与存储绑定。共发出 44 次本地模型请求，验证 7 个不同额度令牌的结算。应用服务入口通过提问、Explore 续跑、循环恢复以及重试、分叉、中段删除和尾段删除。历史续聊使用的合成上下文只排入收件箱，在下一次用户提交时才交付给模型。

- 独立的四协议 SSE 探针覆盖 OpenAI-Compatible、OpenAI Responses、Anthropic 和 Gemini。四条会话均原生完成，网关观测与夹具的输入、输出及适用的缓存、推理用量一致，且分别完成额度结算。
- 使用实际运行时、Zen 客户端和流式转换验证提交前的 SSE 握手、普通回答、权限查询与回复、表单答案回传和断点恢复所用的历史投影。真实 Code Mode 嵌套 MCP 调用的参数指纹与 MCP 执行边界一致。验证了 `X-Zen-Model-Turn` 的传递与结算、任务头和流式用量。
- 将同一会话的第二条用户消息作为排他性分叉边界，副本只保留第一条。验证了原生 revert 与过滤导入，并确认原会话的两条用户消息均可读取。
- `DEL`、`RD`、`remove-item` 均产生审批。每次拒绝后测试文件保持原内容。
- `OPENCODE_DISABLE_EXTERNAL_SKILLS=true` 下，显式用户技能和工作区 `.agents/skills` 技能均出现在原生清单。Build 能读取配置授予的外部 `inputDirectory`。Explore 的权限只允许工作区内 `glob`、`grep`、`read`。工作区外的 `inputDirectory` 不进入 Explore 权限，附件正文没有出现在子会话的模型请求中。
- 父会话先进入一次完成状态，随后收到后台结果并再次完成。两个 Explore 并行进入运行状态并先后完成。General 的一次性授权通过应用审批入口送达原生运行时。父会话的指令标记贯穿两次执行，子会话没有收到该标记。

定向验收通过 41 个测试文件、423 项测试，覆盖 OpenCode 全量、历史持久化、会话重置和受影响的流式及脚本测试。`pnpm build:check` 退出码为 0，641 个文件、7,372 项测试通过、10 项跳过。

旧版冒烟脚本的余下 v1 调用、完整冒烟与打包将在 Phase 5 验收。

- [定向测试日志](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase3-targeted.log)
- [原生探针日志](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase3-native.log)
- [应用服务探针日志](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase3-native-service.log) · [应用服务探针启动脚本](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/run-phase3-native-service.mjs)
- [四协议验证日志](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase3-protocols.log)
- [原生探针源码](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase3-native.mts)
- [全量检查日志](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase3-build-check-final.log)
