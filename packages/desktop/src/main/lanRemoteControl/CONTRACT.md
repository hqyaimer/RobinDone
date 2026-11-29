# desktop-lan-remote-control

LAN 局域网远控的本地 mini-relay（正身 docs/web-remote-control/lan-remote-control.md）：桌面 main 进程内
自托管手机页静态产物并实现 Relay V2 子集（token 签发、ws2 配对透传），让手机浏览器与桌面
在同一局域网内直连，替代上游云端 relay + 账号 JWT + OSS 托管 + 推送四块云依赖。
配对状态机对拍基线：packages/shared/test/fixtures/fake-relay-v2.ts。

不变量：

- 暴露面仅限 spec §3 表格中的路径（`/remote/v4/*` 静态 + `/api/v1/remote/*` 子集）；其余一律 404。
  terminal 角色 HTTP/WS 必须凭配对码（直接或经一次性 token），device 角色仅接受 loopback 来源。
- 本模块不持有 task/session/workspace 业务状态：ws2 只透传 `data.payload`，业务语义仍归
  WebRemoteControlManager（payload 分发）与 Window Host（附件/allowlist）。
- 配对码只存 credential service；不进 AppSettings、日志、状态广播或 `LanRemoteControlStatus`。
- 设备 SID 按 `device_mid` 确定性派生（`deriveLanDeviceSid`）：跨重启稳定，auth_init 不回查注册表
  （sid 只是路由 key），避免应用重启触发 AUTH_FAILED 重注册循环。
- 手机页静态根缺失时启动必须显式失败（spec §3），不允许静默降级为无页面服务。
- controller 生命周期 = 应用进程 × `lanRemoteControlEnabled` 设置；端口/开关变化经
  `applySettings` 生效，OFF 时由 main 负责停全部远控 runtime 并清除"上次启用目标"。

与其它模块的交集：

- `webRemoteControlManager`（desktop main）：经 index.ts 注入的 `getLogin`/`getEndpointUrls`
  在 `isLanModeActive()` 时切换到本模块（合成登录 + 本地 URL）；manager 代码不感知 LAN。
- `@robindone/shared/web-remote-relay`：复用 V2 契约解析器与 WS 路径常量，不复制协议定义。
- 手机端 LAN 分支：packages/web 的 `WebRemoteControlEntry`（读 `pair` 参数跳过登录/设备列表），
  不经本模块代码，仅共享 QR 链接契约。
