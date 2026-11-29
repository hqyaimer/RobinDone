import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  buildRobinDoneEndpointUrls,
  buildWebRemoteControlExternalQrUrl,
  type LanRemoteControlStatus,
  type RobinDoneEndpointUrls,
} from "@robindone/shared";
import {
  LAN_REMOTE_CONTROL_DEFAULT_PORT,
  LAN_REMOTE_CONTROL_STATIC_DIR,
  type LanRemoteControlServer,
  type LanRemoteControlServerStatus,
} from "./contract.js";
import { createLanRemoteControlServer, deriveLanDeviceSid } from "./lanRemoteControlServer.js";
import { createPairingCodeStore } from "./pairingCodeStore.js";

/**
 * LAN 远控装配层（spec docs/web-remote-control/lan-remote-control.md §4）。
 *
 * 生命周期 = 应用进程 × `lanRemoteControlEnabled` 设置开关：
 * - 启动时按设置拉起服务器；开关切换启停。
 * - manager 注入分支读取 `isLanModeActive()`：激活时 getLogin 返回合成身份、
 *   getEndpointUrls 返回本地 URL（device 链路走 loopback，手机二维码走 LAN IP + 配对码）。
 * - 开关关闭时由 main 负责 stop 全部远控 runtime 并清除"上次启用目标"。
 */

export interface LanRemoteControlSettings {
  lanRemoteControlEnabled?: boolean;
  lanRemoteControlPort?: number;
}

export interface LanRemoteControlController {
  initialize(settings: LanRemoteControlSettings): Promise<void>;
  applySettings(settings: LanRemoteControlSettings): Promise<void>;
  rotatePairingCode(): Promise<string>;
  getPairingCode(): Promise<string | undefined>;
  isLanModeActive(): boolean;
  getServerStatus(): LanRemoteControlServerStatus;
  /** LAN 激活时返回 manager 注入用的本地 endpointUrls；未激活返回 undefined。 */
  buildEndpointUrls(appVersion: string): Promise<RobinDoneEndpointUrls | undefined>;
  /** 设置页/弹窗展示用状态（含可收藏链接）。 */
  buildLanRemoteControlStatus(enabled: boolean): Promise<LanRemoteControlStatus>;
  dispose(): Promise<void>;
}

export interface LanRemoteControlControllerOptions {
  /** 凭据读写（main 进程 credential service），配对码不落 AppSettings（spec §1.2）。 */
  loadCredential(key: string): Promise<string | null>;
  saveCredential(key: string, value: string): Promise<void>;
  logger: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
    error: (...args: unknown[]) => void;
  };
  /** 打包态 resources 目录（process.resourcesPath）；dev 态由解析器回退仓库路径。 */
  resourcesPath?: string | undefined;
  /** 设备标识三元组：二维码/收藏链接的 sid/mid/name 派生来源（与 manager 注入一致）。 */
  deviceMid: string;
  deviceName: string;
  appVersion: string;
}

/**
 * 手机页静态根解析（spec §3）：env 覆盖 → 打包态 resources/remote-frontend →
 * 开发态仓库 packages/desktop/build/remote-frontend。
 */
export function resolveLanRemoteControlStaticRoot(
  resourcesPath?: string | undefined,
): string | undefined {
  const envOverride = process.env["ROBINDONE_LAN_REMOTE_STATIC_ROOT"]?.trim();
  if (envOverride) return resolve(envOverride);
  if (resourcesPath) {
    const packaged = join(resourcesPath, LAN_REMOTE_CONTROL_STATIC_DIR);
    if (existsSync(packaged)) return packaged;
  }
  // 本文件位于 packages/desktop/src/main/lanRemoteControl/，开发态产物在其 ../../build/。
  const devPath = resolve(import.meta.dirname, "../../build/remote-frontend");
  return existsSync(devPath) ? devPath : undefined;
}

export function createLanRemoteControlController(
  options: LanRemoteControlControllerOptions,
): LanRemoteControlController {
  const pairingCodeStore = createPairingCodeStore({
    load: options.loadCredential,
    save: options.saveCredential,
  });
  let server: LanRemoteControlServer | undefined;
  let activePort: number | undefined;
  let preferredPort = LAN_REMOTE_CONTROL_DEFAULT_PORT;
  let startedThisRun = false;

  async function ensureServer(): Promise<LanRemoteControlServer> {
    server ??= createLanRemoteControlServer({
      preferredPort,
      staticRoot: resolveLanRemoteControlStaticRoot(options.resourcesPath),
      getPairingCode: () => pairingCodeStore.ensure(),
      logger: options.logger,
    });
    return server;
  }

  async function startServer(): Promise<void> {
    if (startedThisRun) return;
    const instance = await ensureServer();
    const { port } = await instance.start();
    activePort = port;
    startedThisRun = true;
  }

  async function stopServer(): Promise<void> {
    if (!server) return;
    await server.stop();
    activePort = undefined;
    startedThisRun = false;
  }

  function resolvePreferredPort(port: number | undefined): number {
    return port && Number.isInteger(port) && port > 0 && port < 65536
      ? port
      : LAN_REMOTE_CONTROL_DEFAULT_PORT;
  }

  function buildLanQrRemoteUrl(pairingCode: string): string {
    // 手机页二维码/复制链接（用户裁决 2026-11-29）：服务绑定 0.0.0.0，链接统一用 127.0.0.1 展示，
    // 手机等其它设备由用户自行把 IP 段替换为本机局域网地址，不枚举多网卡候选。
    // buildWebRemoteControlExternalQrUrl 只覆盖已知参数并清除 hash/t，pair 参数原样保留。
    const baseUrl = `http://127.0.0.1:${activePort}/remote/v4?pair=${encodeURIComponent(pairingCode)}`;
    return buildWebRemoteControlExternalQrUrl({
      baseUrl,
      deviceSid: deriveLanDeviceSid(options.deviceMid),
      deviceMid: options.deviceMid,
      deviceName: options.deviceName,
      appVersion: options.appVersion,
    });
  }

  return {
    async initialize(settings) {
      preferredPort = resolvePreferredPort(settings.lanRemoteControlPort);
      if (!settings.lanRemoteControlEnabled) return;
      // 启动期失败不阻塞应用：记录错误，设置页状态卡可见，用户可改端口重试。
      await startServer().catch((error) => {
        options.logger.error("[lan-remote-control] startup failed", error);
      });
    },

    async applySettings(settings) {
      const nextPort = resolvePreferredPort(settings.lanRemoteControlPort);
      const portChanged = nextPort !== preferredPort;
      preferredPort = nextPort;
      if (!settings.lanRemoteControlEnabled) {
        await stopServer();
        return;
      }
      if (!startedThisRun) {
        await startServer().catch((error) => {
          options.logger.warn("[lan-remote-control] enable failed", error);
        });
        return;
      }
      if (portChanged) {
        // 端口热改：重启监听；manager 侧 origin 变化会触发既有身份失效路径。
        await stopServer();
        await startServer().catch((error) => {
          options.logger.warn("[lan-remote-control] port change restart failed", error);
        });
      }
    },

    async rotatePairingCode() {
      return pairingCodeStore.rotate();
    },

    async getPairingCode() {
      return pairingCodeStore.ensure();
    },

    isLanModeActive() {
      return startedThisRun;
    },

    getServerStatus(): LanRemoteControlServerStatus {
      return server?.getStatus() ?? { running: false, lanAddresses: [] };
    },

    async buildEndpointUrls(appVersion: string): Promise<RobinDoneEndpointUrls | undefined> {
      if (!startedThisRun || activePort === undefined) return undefined;
      // device 链路（HTTP 注册/token + WS）固定 loopback；二维码/链接按用户裁决统一 127.0.0.1。
      const loopbackUrls = buildRobinDoneEndpointUrls(`http://127.0.0.1:${activePort}`, {
        appVersion,
      });
      const pairingCode = await pairingCodeStore.ensure();
      return {
        ...loopbackUrls,
        // origin/relayWsUrl 保持 loopback（桌面自己连），仅 remoteUrl 是对外展示链接。
        remoteUrl: buildLanQrRemoteUrl(pairingCode),
      };
    },

    /** 设置页/弹窗展示用状态：服务器监听信息 + 可收藏链接（含确定性 sid 与配对码）。 */
    async buildLanRemoteControlStatus(enabled: boolean) {
      const serverStatus = this.getServerStatus();
      if (!serverStatus.running) {
        return {
          enabled,
          running: false,
          lanAddresses: serverStatus.lanAddresses,
        };
      }
      const pairingCode = await pairingCodeStore.ensure();
      return {
        enabled,
        running: true,
        ...(serverStatus.port !== undefined ? { port: serverStatus.port } : {}),
        lanAddresses: serverStatus.lanAddresses,
        connectUrl: buildLanQrRemoteUrl(pairingCode),
      };
    },

    async dispose() {
      await stopServer();
    },
  };
}
