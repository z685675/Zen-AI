# OpenCode 重复工具调用恢复

OpenCode 2.4.2 会为失败的工具调用发布结构化事件。对缺少必要参数的已知只读操作，连续三次失败会触发 Zen 的有界恢复。匹配的调用包括缺少 query 的 `mcp__assistant__web_search`，以及缺少 URL 的 `mcp__browser__open` 或原生 `webfetch`。写操作、未知工具、有效重复和合法的空参数工具沿用各自的权限与执行结果。

Zen 中断当前执行并核对会话空闲后，在同一原生会话提交一次参数修正指令。再次出现相同类型的失败时，切换到 `zen-loop-summary`，让模型基于已有证据完成回答。恢复指令引用有界的成功工具输出，原消息和工具证据仍在历史中。下一轮根据当前模式切回 Build 或 Plan。停止按钮直接取消任务。

诊断事件 `invalid-tool-loop-skipped` 记录工具名，`doom-loop-continued` 记录恢复原因、尝试次数、原生消息 ID 和证据长度。

```powershell
pnpm smoke:opencode -- --loop-recovery
pnpm smoke:opencode -- --invalid-loop-recovery
```

两条命令用本地 mock 发送原生无效只读调用，验证一次参数修正、工具关闭后的最终回答和下一轮 Build。手动跳过与正常权限拒绝另有单元测试。
