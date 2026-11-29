import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { once } from "node:events";
import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, normalize, resolve, sep } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";
import {
  parseWebRemoteControlRelayV2HttpRequest,
  parseWebRemoteControlRelayV2OutgoingMessage,
  WEB_REMOTE_CONTROL_RELAY_V2_WS_PATH,
  type WebRemoteControlRelayV2Device,
  type WebRemoteControlRelayV2Meta,
  type WebRemoteControlRelayV2OutgoingMessage,
  type WebRemoteControlRelayV2Role,
} from "@robindone/shared/web-remote-relay";
import {
  LAN_REMOTE_CONTROL_MAX_BODY_BYTES,
  LAN_REMOTE_CONTROL_TOKEN_TTL_SECONDS,
  type LanRemoteControlServer,
  type LanRemoteControlServerOptions,
  type LanRemoteControlServerStatus,
  type LanRemoteControlStartResult,
} from "./contract.js";
import { collectLanIpv4Candidates } from "./lanNetworkAddress.js";
import { pairingCodesMatch } from "./pairingCodeStore.js";

/**
 * LAN mini-relay（spec docs/web-remote-control/lan-remote-control.md §2/§3）。
 *
 * 复用上游 Relay V2 契约的 WS 消息面（auth_init/pair_status_query/data/ack/KICKED），
 * 鉴权面替换：terminal 角色凭配对码换取一次性 token，device 角色仅接受 loopback 来源
 * （桌面 manager 从 127.0.0.1 连入）。配对状态机参考 packages/shared/test/fixtures/fake-relay-v2.ts，
 * 差异：auth_init 不校验设备注册表（device 角色只有 loopback 桌面自己），
 * 避免应用重启后注册表丢失触发 AUTH_FAILED 重注册循环。
 */

const MOBILE_PAGE_PATH_PREFIX = "/remote/v4";
const TOKEN_RATE_LIMIT_MAX = 30;
const TOKEN_RATE_LIMIT_WINDOW_MS = 60_000;

const STATIC_CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

interface Connection {
  id: string;
  socket: WebSocket;
  role: WebRemoteControlRelayV2Role;
  deviceSid?: string;
  terminalSid: string;
  meta: WebRemoteControlRelayV2Meta;
}

interface IssuedToken {
  role: WebRemoteControlRelayV2Role;
  expiresAt: number;
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = address.replace(/^::ffff:/i, "");
  return normalized === "127.0.0.1" || normalized === "::1";
}

/** LAN 设备 SID 按 device_mid 确定性派生：跨重启稳定，二维码与设置页链接共用同一 sid。 */
export function deriveLanDeviceSid(deviceMid: string): string {
  return `lan-${createHash("sha256").update(deviceMid).digest("hex").slice(0, 12)}`;
}

function readRequestBody(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    request.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > LAN_REMOTE_CONTROL_MAX_BODY_BYTES) {
        rejectPromise(new Error("body too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf-8");
      if (!text) {
        resolvePromise(undefined);
        return;
      }
      try {
        resolvePromise(JSON.parse(text));
      } catch {
        resolvePromise(undefined);
      }
    });
    request.on("error", rejectPromise);
  });
}

export function createLanRemoteControlServer(
  options: LanRemoteControlServerOptions,
): LanRemoteControlServer {
  const { logger } = options;
  const tokens = new Map<string, IssuedToken>();
  const devices = new Map<string, WebRemoteControlRelayV2Device>();
  const connections = new Set<Connection>();
  const owners = new Map<string, Partial<Record<WebRemoteControlRelayV2Role, Connection>>>();
  const tokenAttemptsByIp = new Map<string, number[]>();
  const wsServer = new WebSocketServer({ noServer: true, maxPayload: LAN_REMOTE_CONTROL_MAX_BODY_BYTES });
  let httpServer: ReturnType<typeof createServer> | undefined;
  let pruneTimer: ReturnType<typeof setInterval> | undefined;
  let actualPort: number | undefined;
  let closed = false;

  // ---- 审计与限速 -------------------------------------------------------

  function recordTokenAttempt(sourceIp: string): boolean {
    const now = Date.now();
    const attempts = (tokenAttemptsByIp.get(sourceIp) ?? []).filter(
      (timestamp) => now - timestamp < TOKEN_RATE_LIMIT_WINDOW_MS,
    );
    if (attempts.length >= TOKEN_RATE_LIMIT_MAX) {
      tokenAttemptsByIp.set(sourceIp, attempts);
      return false;
    }
    attempts.push(now);
    tokenAttemptsByIp.set(sourceIp, attempts);
    return true;
  }

  function auditRejected(sourceIp: string, path: string, reason: string): void {
    // 审计日志只记录来源与路径，不记录配对码/token 值（spec §3）。
    logger.warn(`[lan-remote-control] rejected ${path} from ${sourceIp}: ${reason}`);
  }

  // ---- HTTP 处理 -------------------------------------------------------

  function replyJson(response: ServerResponse, status: number, body: unknown): void {
    response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify(body));
  }

  function replyEnvelope(response: ServerResponse, data?: unknown): void {
    replyJson(response, 200, { code: 0, msg: "", ...(data === undefined ? {} : { data }) });
  }

  function rejectEnvelope(
    response: ServerResponse,
    sourceIp: string,
    path: string,
    reason: string,
    status = 401,
  ): void {
    auditRejected(sourceIp, path, reason);
    replyJson(response, status, { code: status, msg: reason });
  }

  async function handleTokenEndpoint(
    request: IncomingMessage,
    response: ServerResponse,
    sourceIp: string,
  ): Promise<void> {
    if (!recordTokenAttempt(sourceIp)) {
      rejectEnvelope(response, sourceIp, "/api/v1/remote/token", "rate limited", 429);
      return;
    }
    const body = await readRequestBody(request);
    const parsed = parseWebRemoteControlRelayV2HttpRequest("token", body);
    if (!parsed) {
      replyJson(response, 400, { code: 3001, msg: "parameter error" });
      return;
    }
    if (parsed.role === "terminal") {
      // 手机来源（非 loopback）必须出示配对码；loopback 桌面走 device 分支。
      const bearer = request.headers.authorization?.match(/^Bearer (.+)$/i)?.[1] ?? "";
      const pairingCode = await options.getPairingCode();
      if (!pairingCode || !bearer || !pairingCodesMatch(bearer, pairingCode)) {
        rejectEnvelope(response, sourceIp, "/api/v1/remote/token", "invalid pairing code");
        return;
      }
    } else if (!isLoopbackAddress(sourceIp)) {
      rejectEnvelope(response, sourceIp, "/api/v1/remote/token", "device role loopback only");
      return;
    }
    const token = randomBytes(16).toString("base64url");
    tokens.set(token, {
      role: parsed.role,
      expiresAt: Date.now() + LAN_REMOTE_CONTROL_TOKEN_TTL_SECONDS * 1000,
    });
    response.setHeader("Cache-Control", "no-store");
    replyEnvelope(response, { token, expires_in: LAN_REMOTE_CONTROL_TOKEN_TTL_SECONDS });
  }

  async function handleDeviceRegister(
    request: IncomingMessage,
    response: ServerResponse,
    sourceIp: string,
  ): Promise<void> {
    if (!isLoopbackAddress(sourceIp)) {
      rejectEnvelope(response, sourceIp, "/api/v1/remote/device", "loopback only");
      return;
    }
    const body = await readRequestBody(request);
    const parsed = parseWebRemoteControlRelayV2HttpRequest("register", body);
    if (!parsed) {
      replyJson(response, 400, { code: 3001, msg: "parameter error" });
      return;
    }
    // LAN 无注册表校验需求：auth_init 不回查本表（sid 只是路由 key）。
    // SID 按 device_mid 确定性派生：跨重启稳定，设置页/弹窗无需 runtime 激活即可给出可收藏链接。
    const deviceSid = deriveLanDeviceSid(parsed.device_mid);
    const device: WebRemoteControlRelayV2Device = {
      device_sid: deviceSid,
      device_mid: parsed.device_mid,
      online: false,
      created_at: Math.floor(Date.now() / 1000),
      meta: {},
    };
    devices.set(device.device_sid, device);
    replyEnvelope(response, device);
  }

  async function handleDeviceDelete(
    request: IncomingMessage,
    response: ServerResponse,
    sourceIp: string,
  ): Promise<void> {
    if (!isLoopbackAddress(sourceIp)) {
      rejectEnvelope(response, sourceIp, "/api/v1/remote/device/delete", "loopback only");
      return;
    }
    const body = await readRequestBody(request);
    const parsed = parseWebRemoteControlRelayV2HttpRequest("delete", body);
    if (!parsed) {
      replyJson(response, 400, { code: 3001, msg: "parameter error" });
      return;
    }
    // LAN 下删除是幂等 no-op：manager 在身份变更时"尽力删除"，失败会阻塞注册。
    devices.delete(parsed.device_sid);
    replyEnvelope(response);
  }

  async function handleNotification(
    request: IncomingMessage,
    response: ServerResponse,
    sourceIp: string,
    path: string,
  ): Promise<void> {
    if (!isLoopbackAddress(sourceIp)) {
      rejectEnvelope(response, sourceIp, path, "loopback only");
      return;
    }
    await readRequestBody(request).catch(() => undefined);
    if (path === "/api/v1/remote/notification/status") {
      // LAN 模式无云端推送：protocol_version 压到 0 使 manager 判定不支持，
      // 推送链路自然禁用（60s 一次资格探测，无重试风暴）。
      replyEnvelope(response, {
        protocol_version: 0,
        event_transport: "none",
        status: "unavailable",
      });
      return;
    }
    replyEnvelope(response, { status: "ignored" });
  }

  async function handleApiRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    const path = url.pathname;
    const sourceIp = request.socket.remoteAddress ?? "unknown";
    if (request.method !== "POST") {
      replyJson(response, 405, { code: 405, msg: "method not allowed" });
      return;
    }
    if (path === "/api/v1/remote/token") {
      await handleTokenEndpoint(request, response, sourceIp);
      return;
    }
    if (path === "/api/v1/remote/device") {
      await handleDeviceRegister(request, response, sourceIp);
      return;
    }
    if (path === "/api/v1/remote/device/delete") {
      await handleDeviceDelete(request, response, sourceIp);
      return;
    }
    if (path === "/api/v1/remote/notification/status" || path === "/api/v1/remote/notification/events") {
      await handleNotification(request, response, sourceIp, path);
      return;
    }
    replyJson(response, 404, { code: 404, msg: "not found" });
  }

  // ---- 手机页静态托管 ---------------------------------------------------

  function resolveStaticFilePath(urlPath: string): string | undefined {
    if (!options.staticRoot) return undefined;
    const root = resolve(options.staticRoot);
    let relative = urlPath.slice(MOBILE_PAGE_PATH_PREFIX.length);
    if (relative.startsWith("/")) relative = relative.slice(1);
    if (!relative || relative.endsWith("/")) relative += "index.html";
    const normalized = normalize(relative);
    if (normalized.startsWith("..") || normalized.includes(`..${sep}`)) return undefined;
    const filePath = resolve(root, normalized);
    if (!filePath.startsWith(root + sep) && filePath !== root) return undefined;
    return filePath;
  }

  function serveStatic(request: IncomingMessage, response: ServerResponse): void {
    if (request.method !== "GET" && request.method !== "HEAD") {
      replyJson(response, 405, { code: 405, msg: "method not allowed" });
      return;
    }
    const filePath = resolveStaticFilePath(new URL(request.url ?? "/", "http://localhost").pathname);
    if (!filePath || !existsSync(filePath) || !statSync(filePath).isFile()) {
      response.writeHead(404);
      response.end();
      return;
    }
    const extension = extname(filePath).toLowerCase();
    const contentType = STATIC_CONTENT_TYPES[extension] ?? "application/octet-stream";
    // assets 目录是带 hash 的内容寻址文件，可长缓存；入口 html 必须 no-store 保证随包更新生效。
    const cacheable = filePath.includes(`${sep}assets${sep}`);
    response.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": cacheable ? "public, max-age=31536000, immutable" : "no-store",
    });
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    const stream = createReadStream(filePath);
    stream.on("error", () => response.destroy());
    stream.pipe(response);
  }

  async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path.startsWith("/api/v1/remote/")) {
      try {
        await handleApiRequest(request, response);
      } catch (error) {
        logger.warn("[lan-remote-control] api handler failed", { path, error: String(error) });
        if (!response.headersSent) {
          replyJson(response, 500, { code: 500, msg: "internal error" });
        } else {
          response.destroy();
        }
      }
      return;
    }
    if (path === MOBILE_PAGE_PATH_PREFIX || path.startsWith(`${MOBILE_PAGE_PATH_PREFIX}/`)) {
      serveStatic(request, response);
      return;
    }
    response.writeHead(404);
    response.end();
  }

  // ---- WS 配对状态机（V2 契约） ------------------------------------------

  function sendTo(connection: Connection, message: Record<string, unknown>): void {
    if (connection.socket.readyState === WebSocket.OPEN) {
      connection.socket.send(JSON.stringify({ ...message, server_ts: Math.floor(Date.now() / 1000) }));
    }
  }

  function peerOf(connection: Connection): Connection | undefined {
    return owners
      .get(connection.deviceSid ?? "")
      ?.[connection.role === "device" ? "terminal" : "device"];
  }

  function handleAuthInit(connection: Connection, message: WebRemoteControlRelayV2OutgoingMessage): void {
    if (message.type !== "auth_init" || connection.deviceSid) {
      sendTo(connection, { type: "error", code: "WRONG_PARAM" });
      connection.socket.close();
      return;
    }
    // LAN 差异：不回查设备注册表。device 角色只有 loopback 桌面自己；
    // terminal 角色已凭一次性 token（配对码换取）通过升级门禁。
    connection.deviceSid = message.device_sid;
    connection.meta = message.meta ?? {};
    const roles = owners.get(message.device_sid) ?? {};
    const previous = roles[connection.role];
    roles[connection.role] = connection;
    owners.set(message.device_sid, roles);
    if (previous) {
      sendTo(previous, { type: "error", code: "KICKED" });
      previous.socket.close();
    }
    const peer = peerOf(connection);
    const pairStatus = peer ? "matched" : "waiting";
    if (peer) sendTo(peer, { type: "pair_status_ack", pair_status: pairStatus, terminal_sid: "" });
    sendTo(connection, {
      type: "auth_ack",
      device_sid: message.device_sid,
      terminal_sid: connection.terminalSid,
      pair_status: pairStatus,
    });
    if (connection.role === "device" && connection.meta.name) {
      const device = devices.get(message.device_sid);
      if (device) devices.set(message.device_sid, { ...device, meta: connection.meta });
    }
  }

  function handleWsClose(connection: Connection): void {
    connections.delete(connection);
    const roles = owners.get(connection.deviceSid ?? "");
    // 被替换连接的 close 晚于新认证完成，必须按连接身份释放（与 fake relay 相同）。
    if (!roles || roles[connection.role] !== connection) return;
    delete roles[connection.role];
    const peer = peerOf(connection);
    if (peer) {
      sendTo(peer, { type: "pair_status_ack", pair_status: "waiting", terminal_sid: "" });
      if (connection.role === "device") {
        sendTo(peer, { type: "error", code: "DEVICE_OFFLINE" });
        peer.socket.close();
      }
    }
    if (!roles.device && !roles.terminal) owners.delete(connection.deviceSid ?? "");
  }

  function handleWsMessage(connection: Connection, raw: string): void {
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      sendTo(connection, { type: "error", code: "WRONG_PARAM" });
      connection.socket.close();
      return;
    }
    const parsed = parseWebRemoteControlRelayV2OutgoingMessage(message);
    if (!parsed) {
      sendTo(connection, { type: "error", code: "WRONG_PARAM" });
      connection.socket.close();
      return;
    }
    if (parsed.type === "auth_init") {
      handleAuthInit(connection, parsed);
      return;
    }
    if (!connection.deviceSid) {
      sendTo(connection, { type: "error", code: "AUTH_FAILED" });
      connection.socket.close();
      return;
    }
    if (parsed.type === "pair_status_query") {
      const peer = peerOf(connection);
      sendTo(connection, {
        type: "pair_status_ack",
        pair_status: peer ? "matched" : "waiting",
        terminal_sid: peer?.terminalSid ?? "",
      });
      return;
    }
    const peer = peerOf(connection);
    if (peer) sendTo(peer, { type: "data", payload: parsed.payload });
    else sendTo(connection, { type: "error", code: "INTERNAL" });
  }

  function handleUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): void {
    const url = new URL(request.url ?? "/", "http://localhost");
    const token = url.searchParams.get("token") ?? "";
    const identity = tokens.get(token);
    if (
      url.pathname !== WEB_REMOTE_CONTROL_RELAY_V2_WS_PATH ||
      !identity ||
      identity.expiresAt <= Date.now()
    ) {
      auditRejected(request.socket.remoteAddress ?? "unknown", WEB_REMOTE_CONTROL_RELAY_V2_WS_PATH, "invalid or expired token");
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    tokens.delete(token);
    wsServer.handleUpgrade(request, socket, head, (ws) => {
      const connection: Connection = {
        id: randomUUID(),
        socket: ws,
        role: identity.role,
        terminalSid: identity.role === "terminal" ? `lan-t-${randomUUID().slice(0, 8)}` : "",
        meta: {},
      };
      connections.add(connection);
      ws.on("error", () => ws.terminate());
      ws.on("message", (data, isBinary) => {
        if (isBinary) {
          sendTo(connection, { type: "error", code: "WRONG_PARAM" });
          ws.close();
          return;
        }
        handleWsMessage(connection, data.toString());
      });
      ws.on("close", () => handleWsClose(connection));
    });
  }

  // ---- 生命周期 ---------------------------------------------------------

  function pruneExpiredTokens(): void {
    const now = Date.now();
    for (const [token, identity] of tokens) {
      if (identity.expiresAt <= now) tokens.delete(token);
    }
  }

  return {
    async start(): Promise<LanRemoteControlStartResult> {
      if (closed) throw new Error("LAN remote control server has been disposed");
      if (httpServer) throw new Error("LAN remote control server is already running");
      if (!options.staticRoot || !existsSync(options.staticRoot)) {
        // spec §3：静态根缺失必须显式失败，不允许静默降级为无页面服务。
        throw new Error(
          `LAN remote control static root is missing: ${options.staticRoot ?? "(unset)"}；请先构建手机页产物（build:web-remote-control:lan）`,
        );
      }
      const server = createServer((request, response) => {
        void handleRequest(request, response);
      });
      server.on("upgrade", handleUpgrade);
      server.on("clientError", (_error, socket) => socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"));
      try {
        await once(server.listen(options.preferredPort, "0.0.0.0"), "listening");
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EADDRINUSE" && code !== "EACCES") throw error;
        logger.warn(
          `[lan-remote-control] preferred port ${options.preferredPort} unavailable (${code}), falling back to ephemeral port`,
        );
        server.close();
        await once(server.listen(0, "0.0.0.0"), "listening");
      }
      const address = server.address() as AddressInfo;
      actualPort = address.port;
      httpServer = server;
      pruneTimer = setInterval(pruneExpiredTokens, 60_000);
      pruneTimer.unref?.();
      logger.info(`[lan-remote-control] listening on 0.0.0.0:${actualPort}`);
      return { port: actualPort };
    },

    async stop(): Promise<void> {
      const server = httpServer;
      if (!server) return;
      if (pruneTimer) {
        clearInterval(pruneTimer);
        pruneTimer = undefined;
      }
      httpServer = undefined;
      actualPort = undefined;
      for (const connection of connections) connection.socket.terminate();
      connections.clear();
      owners.clear();
      tokens.clear();
      devices.clear();
      await new Promise<void>((resolvePromise) => wsServer.close(() => resolvePromise()));
      server.closeAllConnections();
      await new Promise<void>((resolvePromise, rejectPromise) =>
        server.close((error) => (error ? rejectPromise(error) : resolvePromise())),
      );
      logger.info("[lan-remote-control] stopped");
    },

    getStatus(): LanRemoteControlServerStatus {
      return {
        running: httpServer !== undefined,
        ...(actualPort !== undefined ? { port: actualPort } : {}),
        lanAddresses: collectLanIpv4Candidates(),
      };
    },
  };
}
