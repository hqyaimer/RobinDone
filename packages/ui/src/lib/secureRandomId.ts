/**
 * 安全上下文兼容的随机 ID 生成。
 *
 * `crypto.randomUUID` 只在安全上下文（https / localhost）存在；手机局域网远控页面以
 * `http://<LAN-IP>:<port>` 访问桌面自托管服务（docs/web-remote-control/lan-remote-control.md），
 * 属于非安全上下文——裸调会直接 TypeError（2026-11-29 真机实测：手机发送全部失败的根因）。
 * UI 包代码桌面/手机共用，所有随机 ID 统一走本入口；`crypto.getRandomValues` 在非安全
 * 上下文仍可用（已实测），这里用它保证回退 id 的随机性。
 */
export function secureRandomId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  const random = (bits: number): string => {
    const bytes = new Uint8Array(bits / 8);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  };
  return `${Date.now().toString(36)}-${random(48)}-${random(32)}`;
}
