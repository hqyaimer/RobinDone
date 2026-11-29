/**
 * desktop-lan-remote-control 模块清单（architecture-governance managed 模块）。
 * 层：adapters。修改 requires 时同步更新 architecture-policy.yaml（检查器会校验两者一致）。
 */
export const desktopLanRemoteControlModule = {
  id: "desktop-lan-remote-control",
  requires: ["shared", "web-remote-relay"],
  provides: ["desktop-lan-remote-control"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
