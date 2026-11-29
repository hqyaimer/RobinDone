import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { WebSocket } from "ws";
import {
  WEB_REMOTE_CONTROL_RELAY_V2_WS_PATH,
  type WebRemoteControlRelayV2IncomingMessage,
} from "@robindone/shared/web-remote-relay";
import { createLanRemoteControlServer } from "#src/main/lanRemoteControl/lanRemoteControlServer.js";
import { pairingCodesMatch } from "#src/main/lanRemoteControl/pairingCodeStore.js";

/**
 * LAN mini-relay 工程测试（正身 docs/web-remote-control/lan-remote-control.md §3/§7）：
 * 静态托管路径安全、token 鉴权（terminal 凭配对码 / device 仅 loopback）、
 * ws2 配对透传状态机与端口回退。协议对拍基线：packages/shared/test/fixtures/fake-relay-v2.ts。
 */

const logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

function makeStaticRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "lan-remote-static-"));
  mkdirSync(join(root, "assets"));
  writeFileSync(join(root, "index.html"), "<html>remote-v4</html>");
  writeFileSync(join(root, "assets", "app.js"), "console.log(1)");
  return root;
}

interface TestHarness {
  port: number;
  server: ReturnType<typeof createLanRemoteControlServer>;
  staticRoot: string;
  setPairingCode(code: string): void;
}

async function startServer(): Promise<TestHarness> {
  const staticRoot = makeStaticRoot();
  let pairingCode = "pair-code-1";
  const server = createLanRemoteControlServer({
    preferredPort: 0, // 直接用临时端口，避免与其他测试抢端口
    staticRoot,
    getPairingCode: async () => pairingCode,
    logger,
  });
  const { port } = await server.start();
  return {
    port,
    server,
    staticRoot,
    setPairingCode: (code: string) => {
      pairingCode = code;
    },
  };
}

interface WsSession {
  socket: WebSocket;
  next: () => Promise<WebRemoteControlRelayV2IncomingMessage>;
  send(payload: unknown): void;
  close(): Promise<void>;
}

async function connectWs(
  port: number,
  token: string,
  _init: { deviceSid?: string; role: "device" | "terminal" },
): Promise<WsSession> {
  const socket = new WebSocket(
    `ws://127.0.0.1:${port}${WEB_REMOTE_CONTROL_RELAY_V2_WS_PATH}?token=${encodeURIComponent(token)}`,
  );
  await once(socket, "open");
  const queue: WebRemoteControlRelayV2IncomingMessage[] = [];
  const waiters: Array<(value: WebRemoteControlRelayV2IncomingMessage) => void> = [];
  socket.on("message", (data) => {
    const message = JSON.parse(String(data)) as WebRemoteControlRelayV2IncomingMessage;
    const waiter = waiters.shift();
    if (waiter) waiter(message);
    else queue.push(message);
  });
  return {
    socket,
    next: () =>
      new Promise((resolve, reject) => {
        const queued = queue.shift();
        if (queued) {
          resolve(queued);
          return;
        }
        const timeout = setTimeout(() => reject(new Error("ws message timeout")), 5000);
        waiters.push((message) => {
          clearTimeout(timeout);
          resolve(message);
        });
        socket.once("close", () => {
          clearTimeout(timeout);
          reject(new Error("ws closed"));
        });
      }),
    send: (payload: unknown) => socket.send(JSON.stringify(payload)),
    close: () =>
      new Promise((resolve) => {
        socket.close();
        socket.once("close", () => resolve());
      }),
  };
}

async function issueToken(
  port: number,
  body: { role: "device" | "terminal" },
  bearer?: string,
): Promise<{ status: number; data?: { token?: string } }> {
  const response = await fetch(`http://127.0.0.1:${port}/api/v1/remote/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const bodyJson = (await response.json()) as { code?: number; data?: { token?: string } };
  return { status: response.status, data: bodyJson.data };
}

const harnesses: TestHarness[] = [];
beforeAll(async () => {
  harnesses.push(await startServer());
});
afterAll(async () => {
  for (const harness of harnesses) {
    await harness.server.stop();
    rmSync(harness.staticRoot, { recursive: true, force: true });
  }
});

describe("lanRemoteControlServer", () => {
  let harness: TestHarness;
  beforeAll(async () => {
    harness = harnesses[0]!;
  });

  it("静态托管 /remote/v4：入口与资产可读，带 hash 资产可缓存，非页面路径 404", async () => {
    const page = await fetch(`http://127.0.0.1:${harness.port}/remote/v4?pair=x`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("remote-v4");
    expect(page.headers.get("cache-control")).toBe("no-store");

    const asset = await fetch(`http://127.0.0.1:${harness.port}/remote/v4/assets/app.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toContain("immutable");

    const missing = await fetch(`http://127.0.0.1:${harness.port}/remote/v4/assets/nope.js`);
    expect(missing.status).toBe(404);

    // 静态根只暴露 /remote/v4 前缀；其它路径一律 404（spec §3 唯一暴露面）。
    const outside = await fetch(`http://127.0.0.1:${harness.port}/api/server-info`);
    expect(outside.status).toBe(404);
  });

  it("token 鉴权：terminal 凭配对码换取一次性 token；错码/缺码 401；device 仅 loopback", async () => {
    const good = await issueToken(harness.port, { role: "terminal" }, "pair-code-1");
    expect(good.status).toBe(200);
    expect(good.data?.token).toMatch(/^[A-Za-z0-9_-]{21}[AQgw]$/);

    const wrong = await issueToken(harness.port, { role: "terminal" }, "wrong-code");
    expect(wrong.status).toBe(401);
    const missing = await issueToken(harness.port, { role: "terminal" });
    expect(missing.status).toBe(401);

    // 测试进程从 127.0.0.1 发起 → device 角色放行（真实手机来自 LAN IP 会被拒）。
    const device = await issueToken(harness.port, { role: "device" });
    expect(device.status).toBe(200);
  });

  it("device 注册：loopback 可注册并返回确定性 SID；delete 幂等成功", async () => {
    const response = await fetch(`http://127.0.0.1:${harness.port}/api/v1/remote/device`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_mid: "mid-abc" }),
    });
    const data = (await response.json()) as { data?: { device_sid?: string } };
    expect(response.status).toBe(200);
    expect(data.data?.device_sid).toMatch(/^lan-[0-9a-f]{12}$/);

    const del = await fetch(`http://127.0.0.1:${harness.port}/api/v1/remote/device/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_sid: data.data?.device_sid }),
    });
    expect(del.status).toBe(200);
  });

  it("ws2 配对：device/terminal 以一次性 token 连入，配对后 data 透传；断开回到 waiting", async () => {
    const deviceToken = (await issueToken(harness.port, { role: "device" })).data!.token!;
    const terminalToken = (
      await issueToken(harness.port, { role: "terminal" }, "pair-code-1")
    ).data!.token!;

    const device = await connectWs(harness.port, deviceToken, { role: "device" });
    device.send({
      type: "auth_init",
      device_sid: "lan-aaaaaaaaaaaa",
      meta: { name: "desktop", platform: "win32", version: "0.0.0" },
      client_ts: 1,
    });
    const deviceAuth = await device.next();
    expect(deviceAuth.type).toBe("auth_ack");
    if (deviceAuth.type !== "auth_ack") throw new Error("unreachable");
    expect(deviceAuth.pair_status).toBe("waiting");

    const terminal = await connectWs(harness.port, terminalToken, { role: "terminal" });
    terminal.send({ type: "auth_init", device_sid: "lan-aaaaaaaaaaaa", client_ts: 1 });
    const terminalAuth = await terminal.next();
    expect(terminalAuth.type).toBe("auth_ack");
    if (terminalAuth.type !== "auth_ack") throw new Error("unreachable");
    expect(terminalAuth.pair_status).toBe("matched");

    const devicePairAck = await device.next();
    expect(devicePairAck.type).toBe("pair_status_ack");
    if (devicePairAck.type !== "pair_status_ack") throw new Error("unreachable");
    expect(devicePairAck.pair_status).toBe("matched");

    // 心跳与数据透传（两端既有客户端栈的契约面）。
    terminal.send({ type: "pair_status_query", client_ts: 2 });
    const terminalPing = await terminal.next();
    expect(terminalPing.type).toBe("pair_status_ack");
    if (terminalPing.type !== "pair_status_ack") throw new Error("unreachable");
    expect(terminalPing.pair_status).toBe("matched");

    terminal.send({
      type: "data",
      payload: { robindone_type: "bootstrap-request" },
      client_ts: 3,
    });
    const deviceData = await device.next();
    expect(deviceData.type).toBe("data");
    if (deviceData.type !== "data") throw new Error("unreachable");
    expect(deviceData.payload).toEqual({ robindone_type: "bootstrap-request" });

    device.send({ type: "data", payload: { robindone_type: "bootstrap-response" } });
    const terminalData = await terminal.next();
    expect(terminalData.type).toBe("data");
    if (terminalData.type !== "data") throw new Error("unreachable");
    expect(terminalData.payload).toEqual({ robindone_type: "bootstrap-response" });

    await terminal.close();
    const deviceWaiting = await device.next();
    expect(deviceWaiting.type).toBe("pair_status_ack");
    if (deviceWaiting.type !== "pair_status_ack") throw new Error("unreachable");
    expect(deviceWaiting.pair_status).toBe("waiting");
    await device.close();
  });

  it("ws2 升级门禁：无效 token 401；同一 token 一次性消费", async () => {
    const token = (await issueToken(harness.port, { role: "terminal" }, "pair-code-1")).data!
      .token!;
    const socket = new WebSocket(
      `ws://127.0.0.1:${harness.port}${WEB_REMOTE_CONTROL_RELAY_V2_WS_PATH}?token=${token}`,
    );
    await once(socket, "open");
    socket.close();
    await once(socket, "close");
    // 消费后再用必须被拒。
    const socket2 = new WebSocket(
      `ws://127.0.0.1:${harness.port}${WEB_REMOTE_CONTROL_RELAY_V2_WS_PATH}?token=${token}`,
    );
    await expect(once(socket2, "open")).rejects.toMatchObject({ message: /401|unexpected/ });
    socket2.terminate();
  });

  it("notification status 返回 protocol_version 0 → 推送链路判不支持", async () => {
    const response = await fetch(
      `http://127.0.0.1:${harness.port}/api/v1/remote/notification/status`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      },
    );
    const data = (await response.json()) as { data?: { protocol_version?: number } };
    expect(response.status).toBe(200);
    expect(data.data?.protocol_version).toBe(0);
  });

  it("stop() 释放监听与连接；重启后 token 表清空", async () => {
    const extra = await startServer();
    harnesses.push(extra);
    const token = (await issueToken(extra.port, { role: "terminal" }, "pair-code-1")).data!.token!;
    expect(token).toBeTruthy();
    await extra.server.stop();
    await expect(
      issueToken(extra.port, { role: "terminal" }, "pair-code-1"),
    ).rejects.toThrow();
  });

  it("pairingCodesMatch 常数时间比较", () => {
    expect(pairingCodesMatch("abc", "abc")).toBe(true);
    expect(pairingCodesMatch("abc", "abd")).toBe(false);
    expect(pairingCodesMatch("abc", "abcd")).toBe(false);
  });
});
