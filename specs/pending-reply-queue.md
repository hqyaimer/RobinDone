# 待回复队列（会话异常终止后的回复义务感知）— 需求说明（Spec）

- 日期：2026-11-29
- 作者：开发职能智能体（设计经用户 2026-11-29 对话确认）
- 状态：**设计已与用户对齐，随 InterruptAgent 打断配套（2026-11-29）落地**
- 关联：`docs/worker-session-model.md` §2（ContactAgent 请求-响应模型）、`docs/trigger-system.md`（登记表归属语义与持久化冷恢复正身）、`docs/message-origin.md`（`<system-status>` 与 sender=system 渲染）

---

## 1. 背景与定位

接收方会话的 turn 因各种原因异常终止——用户打断（UI Stop / InterruptAgent）、API 报错、用量/限流、进程重启——后，该轮欠下的回复义务**没有任何机制层面的感知记录**：

- 登记表现状（2026-11-22 静默丢失修复）：异常终态走 `resolveReceiverSynthetic` 合成解约，发送方收到定死英文合成回复（"taken over by the user" / 轮次失败 / 重启中断），**发送方不再悬挂**；
- 但**接收方（欠回复的一方）完全无感知**：没有记录、没有提醒、没有可操作的销账路径。仅靠提示词约定"被打断后要主动回复"已被实测证伪——无一例外都没有主动回复，且单写系统提示词容易与其它规则混淆。

本机制在登记表结算语义之上叠加一层**回复义务台账（待回复队列）**：异常解约时生成持久化记录，空闲时注入 sender=system 提醒唤醒新轮，回复（显式 ContactAgent）或显式弃答后销账移除。**不强制回复**——"决定不回"是合法终态，但必须是显式动作，不能靠沉默。

## 2. 判定基准（核心设计裁决）

**以"未闭合的回复义务"为准，不以"打断事件"为准。**

打断只是异常终止的一种。API 报错、限流、上下文超限、宿主故障、进程崩溃都没有统一的"打断钩子"；而登记表的轮终态结算覆盖全部异常路径。因此记录生成挂在**登记表结算事件**上：

| 结算类型 | 触发场景 | 台账动作 |
| --- | --- | --- |
| 真回复结算（`resolveReceiverReplies`） | 接收端轮正常结束，最终输出回投请求方 | 按 requestId **销账**对应记录 |
| 合成解约 takeover / turn_failed（`resolveReceiverSynthetic`） | 用户接管 / 轮次失败 | **生成或确认 pending 记录**（欠回复） |
| 合成解约 session_closed（`closeOwnedWork`） | 接收端会话关闭 | **死信销账**（会话已亡，永不回复） |
| 重启恢复解约（`restoreRecovered`） | 进程重启 | **生成或确认 pending 记录**（欠回复，发送方重启通知照旧） |

推论：

- 记录与登记条目**一一对应**（主键同为 requestId）；正常完成的回复不会产生持续提醒。
- 真实用户接管后排队消息的后续轮输出无处投递（条目已结算）——该轮正常结束**不会误销账**（输出并未路由给请求方），记录保持 pending，提示 agent 用 ContactAgent 显式补答。这顺带收窄了存量"接管后答复蒸发"窗口。
- `replyExpected=false`（知会型投递）与 trigger/user/system 来源恒不产生义务（登记表本就不登记非 needReply 请求）。

## 3. 对象与数据模型

记录（`PendingReplyRecord`）：

| 字段 | 说明 |
| --- | --- |
| `id` | `pr-<8hex>`（randomUUID 截取，per workspace 唯一） |
| `requestId` | 登记表条目主键 `contact_<uuid>`，一一对应 |
| `debtorSessionId` / `debtorAgentId` | 接收方（欠回复方）会话地址；sessionId 为主匹配键，agentId 兜底（登记时 sessionId 缺席的病态条目） |
| `requester` | 发送方快照：kind / agentId / sessionId / displayName（地址零耦合，提醒必须自含寻址信息） |
| `requestPreview` | 请求原文预览（≤1000 字符；完整原文在接收端会话历史里，记录只做提醒索引） |
| `status` | `pending` \| `resolved` \| `declined` |
| `settledVia` | 终态来源：`auto_reply`（真回复结算）/ `contact_reply`（ContactAgent 定向补答）/ `tool`（显式工具）/ `system_session_closed` / `system_expired` / `system_overflow` |
| `settleReason` | 显式弃答/死信时的原因文本（可空） |
| `createdAt` / `settledAt` | 取登记条目 createdAt / 销账时刻 |
| `reminderCount` / `lastRemindedAt` | 空闲注入计数（上限护栏，见 §6） |

**状态机**：`pending → resolved | declined`，终态即出队。无第三种中间态；"处理中"不是状态（记录不跟踪过程）。

## 4. 销账路径（自动为主、显式为辅）

1. **真回复结算**（`auto_reply`）：登记表按 requestId 精确结算时通知台账，销对应记录。语义精确：即使同一请求方有多条欠回复，只有真正被本轮输出回答的那条销账。
2. **ContactAgent 定向补答**（`contact_reply`）：欠回复方调 ContactAgent 且投递目标会话 = 某 pending 记录的 requester.sessionId → 该请求方名下全部 pending 记录销账。这是打断后补答的主路径（原登记条目已合成解约，本轮输出不会被自动路由，必须显式投递）。两个端口（master/worker）的 submit 投递成功后挂钩。
3. **显式工具**（`tool`）：`ResolvePendingReply`（§7）按 recordId（或 all）标记 resolved / declined，可带原因。仅可操作**本会话**（debtor）名下的记录——handler 按 `context.sessionId` 过滤，模型传值不越权。
4. **系统死信**（`system_*`）：会话关闭结算 → `system_session_closed`；pending 超龄（7 天，惰性清扫）→ `system_expired`；项目级容量超限淘汰最老 → `system_overflow`。

销账即从待处理队列移除；终态记录保留**有界墓碑**（每项目最近 50 条 FIFO）供追溯，不进任何提醒与上下文渲染。

## 5. 被动可见面（dynamic section）

存在本会话 pending 记录期间，每轮上下文注入一个动态区块（`pending_reply_queue`）：逐条列出 record id、请求方显示名、requestPreview、requester.sessionId，并附一句操作指引（补答用 ContactAgent + sessionId；弃答用 ResolvePendingReply）。区块由 builder 每轮重建——记录销账后下一轮自动消失，无需任何清理动作。

这一个区块同时覆盖"打断后第一条消息的感知"：队列为空时由 §6 的空闲提醒在异常终态后立即唤醒感知轮；队列 held 时，下一条被提升的消息起的新轮天然看得见区块。

## 6. 空闲注入（主动提醒，带上限护栏）

**触发点**：core 命令队列 drain 尾部的空闲沿（`runtime-command-queue.ts` L105-107，与 workflowBlockedReminder 同一挂点）——它覆盖所有来源的 turn（v4 起轮、task-notification、subagent-message、goal 续跑），且 `hasActiveOrQueuedTurnWork()` 判定天然排除了"队列 held"状态（有排队输入时不提醒，排队消息优先）。

**机制**：`PendingReplyReminderClock`（仿 `WorkflowBlockedReminderClock`）：空闲沿武装（arm(0)，异常终态后立即生效），触发前复验空闲，到点则从台账取本会话 reminderCount < 上限的 pending 记录，**合并为一条** sender=system 消息，经 `enqueueBackgroundTaskNotification` 通路持久化 + 唤醒新 turn（与 task-notification 同款自驱通路）。被纳入提醒的记录 `reminderCount++`。

**护栏**（防 token 无底洞）：

- 每条记录自动注入上限 **3 次**；到顶后转纯被动（§5 区块仍可见），不再主动唤醒。
- 提醒正文自带出口指引："可选择不回复——如决定不回，调用 ResolvePendingReply 标记，否则系统会再次提醒。"
- 多条记录合并一条提醒，不逐条注入、不逐条起轮。
- 记录正文自含寻址信息（requester.displayName + sessionId + 原文预览 + record id），保证 agent 想回就能回。

**消息形态**：`<system-status>` `sender:"system"`（UI 渲染 mailbox 行 + "系统"徽章，复用现成处理，不伪装用户气泡）；正文英文（对齐登记表合成文案惯例）。

## 7. 工具面（ResolvePendingReply）

- 输入：`{ decision: "resolved" | "declined", recordId?, all?, reason? }`（recordId / all 二选一，superRefine 强制）。
- 输出：操作结果 + 剩余 pending 数（提醒 agent 还有多少未决）。
- 权限：会话内簿记动作，`needsApproval: false`；按调用者会话过滤，无跨会话面。
- 注册门：与 ContactAgent 同门（agent contact 基建在场才注册；独立 CLI 无 Host 时不出现，诚实工具面）。master 与 worker 变体都可用（实践中欠回复方是 worker，但机制不写死方向）。
- 工具描述承载三条纪律：记录 id 从动态区块/提醒消息里取；弃答要给一句原因；补答优先用 ContactAgent（会自动销账，本工具是兜底）。

## 8. 存储与冷恢复

- **位置**：`<cliStorageRoot>/pending-replies/<projectId>.json`（与登记表 `agent-contact/<projectId>.json` 同目录族、同 per-project 拆分、同原子写 tmp+rename 模式），形状 `{ version: 1, records: [...] }`。台账类纯内存逻辑（core 不做 IO），持久化端口由 bootstrap 注入，fail-safe（落盘失败只记日志）。
- **不依赖会话输入队列**：held 队列重启即弃（resume 时 discard，刻意设计），台账独立持久化，重启不丢（用户硬性要求）。
- **重启恢复**：台账装配时读盘重建内存态；登记表恢复解约（`restoreRecovered`）的每条条目同步 `ensurePending`（按 requestId 幂等去重——记录多半已在盘上，崩溃窗口内未及生成的此处补齐）。
- **容量护栏**：每项目 pending ≤ 256（超限淘汰最老 → `system_overflow`）；墓碑 ≤ 50；pending 超龄 7 天惰性清扫（读/写路径顺带执行）→ `system_expired`。

## 9. 与既有机制的边界（不做什么）

> **2026-11-29 方案 B 修订（用户裁决"每个请求带 requestId、系统按 requestId 自动回复、
> 结合本台账"）**：同日实测发现旧"按接收方结算全部在途"语义会把忙时排队、尚未被消费的
> 请求用先完成轮次的输出抢答（同一回复注入两次）。据此修订本节两条原"不改"项，其余照旧：

- **登记表结算语义改为 requestId 绑定（方案 B）**：正常回复结算（轮终态捕获）与
  轮失败/取消的合成解约都只结算**本轮实际消费的输入**所携带的请求（请求 id 经投递
  `<system-status>.requestId` 随输入进 entry metadata，忙时排队/插话全链保真）；
  排队未消费的请求保持存活，由真正处理它的轮次应答。**用户接管（真实用户 prompt
  起跑）与会话关闭仍全量解约**——接管后对话面向用户、自动回投有误投风险，欠回复
  义务照旧全量入台账。五段合成回复文案、归属语义（会话关闭只结算本会话为接收方的
  条目）、投递先行后登记不变。台账仍是叠加的感知层。
- **`<system-status>` payload 增一个字段**：`requestId`（ContactAgent 请求投递专用，
  needReply=true 携带）——绑定结算的锚点，正身 `docs/message-origin.md`。
- **不动发送方等待侧**：WaitReply 超时/重开语义已定（超时不销毁请求），不新增。
- 台账销账语义随绑定自然精确化：`auto_reply` 结算事件只来自被本轮输出真正回答的请求
  （§4.1 的承诺由此成立）。
- 不做 UI 面板（台账列表/审计查看可视化）——后置待办；本轮 UI 零改动（sender=system 渲染现成）。

## 10. MVP 验收标准

1. master ContactAgent(needReply) → 用户打断 worker 轮：worker 队列为空时立即收到一条 sender=system 提醒（含请求方名/会话地址/原文预览/record id）；master 侧照旧收到接管合成回复（现状不变）。
2. worker 用 ContactAgent(sessionId=提醒里的地址) 补答 → 记录自动销账；master 收到补答消息；下一轮动态区块消失。
3. API 报错导致轮失败 → 同验收 1（turn_failed 路径）。
4. worker 调 ResolvePendingReply(decision="declined", reason=...) → 出队、不再提醒；resolved/declined 均不再出现在动态区块。
5. worker 连续忽略提醒 3 次 → 第 4 次空闲起不再主动注入；区块仍可见；外部消息唤醒的轮仍可见。
6. 多条欠回复 → 合并为一条提醒，一次回复（ContactAgent 定向）销掉该请求方名下全部记录，其他请求方记录保留。
7. 重启应用后记录仍在盘上：worker 被任意消息唤醒、空闲后提醒照发；崩溃窗口内未及生成的记录由恢复补齐（requestId 幂等）。
8. worker 正常完成回复的轮 → 不产生记录、无提醒（真回复结算即时销账/根本不生成）。
9. worker 会话关闭 → 未决记录死信（`system_session_closed`），不再提醒。
10. 接管后 worker 后续正常轮的输出不会误销账（该轮输出并未路由给原请求方）。
11. 提醒消息在 UI 呈现为"系统"徽章 mailbox 行，不伪装用户气泡。
12. 动态区块只在有 pending 记录的轮出现，逐轮重建，销账后自动消失。

## 11. 实现落点（实现面已探明）

| 层 | 文件 | 改动 |
| --- | --- | --- |
| core 领域 | `core/src/subagent/agent-contact.ts` | `AgentContactEntry`/`PersistedEntry`/`EntryView` 增 `message`（预览，register 时随行）；`resolveReceiverSynthetic` 增 `reason`；新增 `addSettlementSubscriber`（settleMatching 通知 kind+reason） |
| core 领域 | `core/src/subagent/pending-reply.ts`（新） | `PendingReplyLedger`（记录类型/CRUD/结算订阅处理/resolveByContact/惰性清扫/容量护栏）+ `PendingReplyPersistencePort` |
| core 工具 | `contracts/src/tools/pending-reply.ts`（新）+ `tools/index.ts` | ResolvePendingReply schema |
| core 工具 | `core/src/tool/handlers/pending-reply.ts`（新）+ `handlers/index.ts` + `runtime-tools.ts` | handler + ToolEntry + include 门（与 ContactAgent 同门） |
| core 运行时 | `core/src/runtime/types.ts` + `agent-runtime.ts` + `tool/executor/{types,impl,call-runner}.ts` | `AgentRuntimeDeps.pendingReplyLedger` 注入链（照 agentSessionControlPort 同款三件套）；端口 options 传 ledger（submit 后 resolveByContact） |
| core 提醒 | `core/src/runtime/methods/pending-reply-reminder.ts`（新）+ `runtime-command-queue.ts` | 空闲钟（仿 workflowBlockedReminder）+ 空闲沿挂接 |
| core 上下文 | `core/src/context/{types,dynamic-sections,builder}.ts` + runtime config 组装 | `buildPendingReplySection` + `pendingReplyRecords` 配置项 + source 枚举 |
| bootstrap | `bootstrap/src/robindone-protocol/agent-contact-dispatch-port.ts` + `app/types.ts` + `server-operations.ts` | agentContactState 扩 ledger（装配/持久化/恢复补记录/结算订阅挂接），随 registry/dispatch/control 注入 app |

被打断轮的"当前轮被打断"感知由既有 `appendInterruptMarker`（打断注记）+ 本机制提醒共同覆盖，不重复注入。

## 12. 遗留与后置

- UI 台账可视化（面板/审计页）后置。
- "一回复多投"窗口的收窄（接管结算后排队消息的后续输出路由）后置另行裁决。
- 台账清理跟随 worker 停用/项目删除的联动（暂靠超龄清扫兜底）。
