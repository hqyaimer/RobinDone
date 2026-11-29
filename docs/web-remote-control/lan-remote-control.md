# LAN 局域网远控（本地 mini-relay 模式）

RobinDone 的局域网手机远控：复用上游 Web 远程控制（Relay V2）的完整客户端栈，把云端依赖（中转 relay、账号 JWT、OSS 手机页托管、消息推送）替换为桌面进程自带的本地 HTTP+WS 服务器。手机浏览器与桌面处于同一局域网，扫码/收藏链接直连，不经任何外部服务。

上游事实标准见 [Relay V2 共享契约与配对](./relay-v2-pairing.md) 与 [Web 远程控制概览](./web-remote-control-architecture.md)；本文只描述 LAN 模式的差异与新增规则。

## 1. 产品规则

### 1.1 开关形态（用户裁决 2026-11-29）

- 设置项 `lanRemoteControlEnabled`（默认 **false**）+ `lanRemoteControlPort`（默认 **43112**）。
- **常驻模型**：开关打开后，LAN 服务器随应用常驻（生命周期 = 应用进程 × 设置开关）；manager 的远控 runtime **自动激活**——任一项目打开后随 workspace 同步以首个可用项目拉起（含"上次启用目标"恢复路径），无需在弹窗点"开启"。
  - **auto-start 触发面**（2026-11-29 真机实测修复）：renderer 的 workspace 同步 IPC 只在 tab 变化时才发；设置中途开启不会再有同步。main 缓存每窗口最近一次同步快照，OFF→ON 边沿立即用它尝试拉起；启动期已开启时同样在首个同步触发。一次性消费边沿标记，失败不重试（不与用户"停止"打架）。
  - **快照发布面**（2026-11-29 二次真机修复，真因）：renderer 的 workspace 快照发布**不受** `[hide-upstream-account]` 入口门禁约束——桌面端恒发布完整列表（`useRootPlatformEffects` 传 `featureEnabled: webRemoteControlFeatureEnabled || isDesktop`）。门禁把快照退化成"仅远端会话"（RobinDone 恒为空列表）后，main 侧 auto-start/restore 永远等不到项目且无任何日志（tryAutoStart 空快照静默 return），手机只能卡"等待桌面配对"30 秒后报离线。快照是数据面，弹窗入口可见性仍由 feature 标志独立控制；空快照已加跳过日志。
- 开关关闭：立即停止 LAN 服务器 + 停止全部远控 runtime + 清除"上次启用目标"。重新打开后由 auto-start 重新建立。
- 设置页新增"局域网远控"分区：开关、端口、运行状态卡（监听状态/实际端口/复制链接/重新生成配对码）。

### 1.2 配对模型（用户裁决 2026-11-29）

- 上游用"两端登录同一账号"鉴权；LAN 模式无账号体系，改用**配对码**（pairing code）：
  - 22 字符 Base64URL 随机串（与 V2 一次性 token 同规格），`crypto.randomBytes(16)`。
  - **持久化**（用户裁决：固定配对码可收藏），存桌面 main 进程 credential service（参照 V1 `web-remote-control:external-relay:pass_hash` 先例），**不进 AppSettings、不进日志、不进状态广播**。
  - 首次开启 LAN 远控时自动生成；弹窗提供"重新生成配对码"手动轮换，轮换后所有旧收藏链接立即失效（旧链接换取 token 失败）。
- 二维码/链接携带配对码：`http://127.0.0.1:<port>/remote/v4?sid=&mid=&name=&app_version=&pair=<配对码>`。
  **链接统一用 127.0.0.1 展示**（用户裁决 2026-11-29：服务绑定 0.0.0.0，手机等其它设备由用户自行把 IP 段替换为本机局域网地址，不枚举多网卡候选）。
  - **这是对 V2"二维码不含任何凭据"契约的有意偏离**：V2 的安全前提是中转层账号鉴权，LAN 模式没有这一层，二维码本身成为凭据载体。手机浏览器收藏该链接即可长期免扫码直连。
  - `pair` 是 LAN 新增查询参数，现有 `parseWebRemoteControlExternalQrParams` 忽略未知参数，无契约冲突。
- LAN 模式下手机端**跳过登录门禁与设备列表页**：URL 带 `pair` 参数即进入 LAN 分支，配对码直接作为 JWT 等价物使用。

### 1.3 手机可见范围

- **手机侧栏与桌面同构的项目列表导航**（2026-11-29 用户裁决，取代此前的"P2 全项目一棵树"回退渲染）：首页=项目列表页（仅活跃项目，已删除项目不显示）→ 点项目进入该项目智能体页（按项目收敛，已删除项目的组整段隐藏，不再出现"无项目孤儿组"）。
  - 点当前 bridge 项目：原地进入（本地导航状态，不重挂）；点其他项目：`switchWorkspace` 重开 bridge + Root 重挂，携带 `agent-page` 导航意图直达目标项目智能体页。
  - 项目打开通道：已作为桌面 tab 打开的直接切；未打开的走 payload `project` 意图 → 桌面 main `prepareProjectWorkspace` 现场解析（**不切桌面 tab**，桌面窗口布局不变）。
  - 手机端必须走 `switchWorkspace` 而非桌面 `handleSelectProject`（addTab 通道在 web 平台是 no-op，会切壳不重开 bridge 造成服务错配）；接线点 `WorkspaceShellLayout` 的 `onOpenProject`。
- 手机能力继承上游 `web-remote-replayable` 信任模型：频道 allowlist、权限/审批弹出、终端 owner 回收、replayable 快照恢复，全部不变。
- 消息推送（mobile-event-push）降级：LAN 服务器对 `/api/v1/remote/notification/*` 返回不支持，推送链路自然禁用；手机页面在线时实时接收（replayable 本就保证）。

## 2. 架构

```text
手机浏览器（桌面自托管的 /remote/v4 页面）
  └→ ws://<桌面LAN-IP>:<port>/api/v1/remote/ws2     ← LAN mini-relay（desktop main）
       └→ data.payload 透传 → WebRemoteControlManager（payload 处理/附件链零改动）
            └→ MessagePort 附件 → Window Host（web-remote-replayable）→ CLI runtime

桌面 main 同时以 device 角色连 ws://127.0.0.1:<port>/api/v1/remote/ws2
（V2 客户端栈零改动：manager 依赖注入换 URL + 合成登录）
```

- 服务器绑定 `0.0.0.0:<port>`；桌面 manager 走 loopback，手机走 LAN IP，同一服务器两个入口。
- 端口被占用时回退临时端口（参照 trigger webhook 的端口回退模式），实际端口反映在二维码/弹窗状态里。
- LAN IP 用 `os.networkInterfaces()` 探测，优选站点内（RFC1918/169.254 除外）非虚拟 IPv4；多网卡候选列表供弹窗展示。IP 变化（DHCP）需重新扫码——mDNS 发现为后续增强，本期不做。

### 2.1 与 V2 契约的差异清单

| 项 | V2 上游 | LAN 模式 |
| --- | --- | --- |
| HTTP 鉴权 | `Authorization: Bearer <JWT>`，账号体系 | terminal 角色：Bearer 必须等于配对码；device 角色：仅接受 loopback 来源 |
| 设备注册 | 每次注册产生新 SID，服务端持久注册表 | 接受任意 `device_mid` 注册并返回稳定 SID；auth_init 不校验注册表（device 角色只有 loopback 桌面自己），避免应用重启后注册表丢失导致 AUTH_FAILED 循环 |
| 手机登录 | OAuth 登录门禁 + 设备列表页 | `pair` 参数直连，跳过登录与设备列表 |
| 推送 | agent-im HTTP 推送 | 不支持（status 返回 protocol_version 0） |
| TLS | `wss://` | 明文 `ws://`（局域网信任模型） |
| 二维码 | 仅路由信息，不含凭据 | 携带配对码（见 1.2） |

其余 WS 消息面（auth_init / pair_status_query / data / auth_ack / pair_status_ack / error、KICKED、DEVICE_OFFLINE、心跳 5s±1s、ACK watchdog 15s、一次性 token 60s）**与 V2 完全一致**，两端客户端栈按原契约运行。

## 3. LAN 服务器（`packages/desktop/src/main/lanRemoteControl/`）

桌面 main 进程内的 Node `http` + `ws` 服务器，唯一暴露面：

| 路径 | 方法 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `/remote/v4/*` | GET/HEAD | 无（静态页本身不含敏感数据） | 随包手机页产物；非资产路径 SPA fallback 到 index.html |
| `/api/v1/remote/token` | POST | terminal：Bearer=配对码；device：loopback 来源 | 签发 60s 一次性 WS token，`Cache-Control: no-store` |
| `/api/v1/remote/device` | POST | loopback 来源 | 设备注册（稳定 SID） |
| `/api/v1/remote/notification/status` / `events` | POST | loopback 来源 | 推送 stub：status 返回不支持 |
| `/api/v1/remote/ws2?token=` | WS upgrade | 一次性 token 消费 | 配对 + data 透传 |

安全规则：

- 配对码比较使用常数时间比较；token/配对码接口按来源 IP 限速（默认 30 次/分钟）。
- WS 单消息上限 1 MiB（与 V2 一致）；HTTP body 上限 1 MiB。
- 除上表路径外一律 404；静态服务只读固定根目录，路径规范化防目录穿越。
- 失败鉴权记录审计日志（来源 IP、路径、时间），不记录配对码/token 值。
- 静态根解析顺序：`ROBINDONE_LAN_REMOTE_STATIC_ROOT` 环境覆盖 → 打包态 `process.resourcesPath/remote-frontend` → 开发态仓库 `packages/desktop/build/remote-frontend`。缺失时 LAN 服务器启动失败并明确报错，**不静默**。

## 4. main 装配与 manager 注入

- `createWebRemoteControlManager` 依赖注入增加 LAN 分支（manager 代码不动）：
  - `getLogin()` → LAN 模式返回合成身份 `{userId: "lan", jwt: <配对码>}`（绕开 auth-required 门禁）；非 LAN 模式保持现有凭据读取。
  - `getEndpointUrls()` → LAN 模式返回本地 URL（`origin = http://127.0.0.1:<实际端口>`，`relayWsUrl = ws://127.0.0.1:<实际端口>/api/v1/remote/ws2`，`remoteUrl = http://<lan-ip>:<实际端口>/remote/v4?pair=<配对码>`）。
  - 合成登录使 `notifyAuthStateChanged` 的登出停机路径对 LAN 无影响（fork 账号面已隐藏，不产生账号事件）。
- 设置开关 → 服务器启停 + manager stop 全窗口 + 清除"上次启用目标"（`webRemoteControlLastEnabledContext`）。
- 弹窗（`WebRemoteControlDialog`）在 LAN 模式下：展示二维码/可复制链接（含配对码）、"重新生成配对码"、连接状态；不再出现"需要先登录"分支。

## 5. 手机页 LAN 分支（`packages/web`）

- `WebRemoteControlEntry.start()`：URL 带 `pair` 参数 → 进入 LAN 分支：跳过 OAuth 回调识别与 JWT 门禁，auth 适配器返回配对码；按现有流程解析 QR 参数（sid 存在 → 直接 connect）。
- relay/token/device 客户端地址全部来自 `window.location.origin`（现有行为），天然指向桌面服务器，**传输层零改动**。
- bootstrap / workspace-bridge-open / rpc-frame / 刷新重放链路零改动；`desktopAppVersion` 版本守卫照常。
- **非安全上下文约束**（2026-11-29 真机定位）：页面以 `http://<LAN-IP>:<port>` 访问属非安全
  上下文——`crypto.randomUUID` / `crypto.subtle` 不存在（127.0.0.1 是 Chromium 认定的可信
  来源，所以电脑浏览器直连一切正常，手机/局域网 IP 必挂）。UI 包全部随机 ID 统一走
  `@/lib/secureRandomId`（getRandomValues 回退）、SHA-256 摘要统一走 `@/lib/sha256`
  （`sha256HexSmart`：subtle 可用优先，否则纯 JS 实现，结果一致）；**新代码不得裸调
  `crypto.randomUUID` / `crypto.subtle`**。

## 6. 随包构建与打包

- 根脚本 `build:web-remote-control:lan`：`vite build --base=/remote/v4/`，产物 stage 到 `packages/desktop/build/remote-frontend/`。
- `packages/desktop/electron-builder.config.js` `extraResources` 增加 `remote-frontend/`（参照 python runtime 先例）。

## 7. 验收场景

1. 设置开启 LAN 远控 → 弹窗显示二维码与链接；手机浏览器打开 → 免登录直达任务首页 → 进入会话聊天 → 权限审批弹出与响应。
2. 应用重启（开关保持开启）→ 远控自动恢复（上次启用目标），手机刷新页面重连成功。
3. 收藏链接直连（不扫码）→ 正常配对；"重新生成配对码"后旧链接换取 token 失败、新链接正常。
4. 关闭设置开关 → 手机连接立即断开；服务器停止监听。
5. 端口被占用 → 回退临时端口，二维码/状态卡反映实际端口；trigger webhook 43110 共存不受影响。
6. 未携带 `pair` 或配对码错误的手机请求 → token 接口 401/限速，审计日志记录，无业务面暴露。
7. 手机刷新/断网重连 → replayable 快照恢复；桌面 continuous 链路不受影响。
