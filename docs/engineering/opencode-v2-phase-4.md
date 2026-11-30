# OpenCode 2.4.2 · Phase 4 验收

工作分支为 `feat/opencode-v2`，基线为 Phase 3 提交 `ffc0a21f`。本阶段为旧内核会话增加原地续聊，继续使用现有 Zen 会话和渠道关联。废弃助理仍为只读。

## 迁移边界

- 查看历史只读 Zen 展示库。通过 `OpenCodeV2` 下的绑定存在性和展示行世代元数据，为 1.19.6 消息投影只读标记。历史正文、消息 ID 和顺序保留。
- 第一次发送时，在当前运行租约内从 Zen 展示库构建有限的本地历史摘录，使用 v2 原生合成收件箱注入上下文。确认收件箱已保存、展示世代标记已落盘后才发布 v2 绑定。没有展示历史的会话直接创建 v2 绑定。把已经记录的本轮桌面草稿排除在历史摘录之外。
- 旧上下文作为历史数据供模型参考。当前执行仍使用本轮消息与当前权限。超长历史只摘取有限的近期内容，完整历史继续留在 Zen 展示库。
- 新消息使用 v2 原生 ID 进行重试、删除、分叉。现有会话中的 v1 展示行在这些操作中保留。第一条新消息未成功入队时，重试仍保留待交付的旧上下文。
- 定时任务、微信和飞书沿用共享的 `SessionMessageService` 准入与 OpenCode 运行入口，继续使用现有 Zen 会话 ID。定时任务及受限微信配置保留轻量权限。
- 进程启动和历史副本均只使用 `OpenCodeV2`。启动前拒绝将运行目录、v2 绑定或 SQLite 文件通过符号链接或硬链接指到其他文件。读取历史时只查询 v2 绑定的存在性。

## 验证

用工作区已安装的 Windows x64 1.19.6 原生二进制生成独立 SQLite、WAL、SHM 和 `binding.json`。定向测试从该真实目录创建夹具，拦截旧目录访问，并比较操作前后的逐文件字节与 SHA-256。通过 42 个文件的 454 项测试，包含升级回归、`OpenCodeHistoryPersistence.test.ts`、`OpenCodeSessionReset.test.ts` 和已有自动化及渠道回归。

应用服务探针使用真实 2.4.2、Zen 协议客户端、会话服务和历史操作，桌面授权、渠道账号和宿主绑定使用本地夹具，展示数据库与只读标记由独立的 SQLite 定向测试验证。四个入口均将旧事实送入模型、复用同一 v2 绑定，并通过新消息删除及重试或分叉。Windows `FileShare.None` 锁住四份旧目录的 16 个文件，控制读取确实失败，探针退出码为 0，全部文件 SHA-256 与清单保持一致。8 个模型请求均在本机完成，外网哨兵收到 0 个请求。

`pnpm build:check` 退出码为 0。642 个测试文件通过，7,384 项通过、10 项跳过。

- [1.19.6 夹具生成记录](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase4-v1-fixture.json)
- [定向检查日志](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase4-targeted.log)
- [Windows 文件锁及哈希结果](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase4-file-fence.json)
- [2.4.2 应用服务探针](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase4-native.log)
- [全量检查日志](C:/Users/zen_z/AppData/Local/Temp/zen-opencode-v2-spike-4707bbed/phase4-build-check-final.log)
