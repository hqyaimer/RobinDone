import type { WebRemoteControlRelayV2Meta } from "@robindone/shared/web-remote-relay";

/**
 * LAN 局域网远控契约（正身 docs/web-remote-control/lan-remote-control.md）。
 *
 * LAN 模式复用上游 Relay V2 客户端栈；本模块是桌面 main 进程内的本地 mini-relay：
 * 只实现 spec §3 表格中的暴露面（手机页静态托管 + V2 HTTP 子集 + ws2 配对透传），
 * 不持有 task/session/workspace 业务状态。
 */

export const LAN_REMOTE_CONTROL_DEFAULT_PORT = 43112;

/** token 签发有效期（秒），与 V2 契约一致。 */
export const LAN_REMOTE_CONTROL_TOKEN_TTL_SECONDS = 60;

/** HTTP body 上限：与 WS 单消息 1 MiB 对齐。 */
export const LAN_REMOTE_CONTROL_MAX_BODY_BYTES = 1_048_576;

/** 手机页随包产物目录名（electron-builder extraResources 目标）。 */
export const LAN_REMOTE_CONTROL_STATIC_DIR = "remote-frontend";

export interface LanRemoteControlServerOptions {
  /** 首选端口；被占用时回退临时端口。 */
  preferredPort: number;
  /** 手机页静态根目录；缺失时启动失败（spec §3：不静默）。 */
  staticRoot?: string | undefined;
  /** 配对码读取方（credential 存储）；服务器不缓存明文以外的副本。 */
  getPairingCode: () => Promise<string | undefined>;
  logger: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
    error: (...args: unknown[]) => void;
  };
}

export interface LanRemoteControlServerStatus {
  running: boolean;
  /** 实际监听端口（回退后与 preferredPort 不同）。 */
  port?: number;
  /** 可供手机访问的局域网 IPv4 候选（首选在前）。 */
  lanAddresses: string[];
}

export interface LanRemoteControlStartResult {
  port: number;
}

export interface LanRemoteControlServer {
  start(): Promise<LanRemoteControlStartResult>;
  stop(): Promise<void>;
  getStatus(): LanRemoteControlServerStatus;
}

/** 手机 auth_init 上报的受控元数据，仅用于设备展示。 */
export type LanRemoteControlDeviceMeta = WebRemoteControlRelayV2Meta;
