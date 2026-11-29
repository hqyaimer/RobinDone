#!/usr/bin/env node
// LAN 局域网远控手机页产物 stage（正身 docs/web-remote-control/lan-remote-control.md §6）。
//
// 前置：pnpm --filter @robindone/web exec vite build --base=/remote/v4/
// 动作：把 packages/web/dist 清空复制到 packages/desktop/build/remote-frontend/，
//       electron-builder 以 extraResources 打进 resources/remote-frontend/，
//       运行时由 packages/desktop/src/main/lanRemoteControl 的静态根解析链读取。
import { cpSync, existsSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const workspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourceDir = resolve(workspaceRoot, "packages/web/dist");
const targetDir = resolve(workspaceRoot, "packages/desktop/build/remote-frontend");

if (!existsSync(join(sourceDir, "index.html"))) {
  console.error(
    `[stage-lan-remote-frontend] missing build output: ${sourceDir}\n` +
      "Run `pnpm --filter @robindone/web exec vite build --base=/remote/v4/` first.",
  );
  process.exit(1);
}

rmSync(targetDir, { recursive: true, force: true });
cpSync(sourceDir, targetDir, { recursive: true });
const entryStat = statSync(join(targetDir, "index.html"));
console.log(
  `[stage-lan-remote-frontend] staged ${targetDir} (index.html ${entryStat.size} bytes)`,
);
