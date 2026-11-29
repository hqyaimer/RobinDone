import { sha256HexSmart } from "@/lib/sha256.js";

/** 页面只需要稳定标识，不能把包含工作区路径与会话身份的内部键直接下发。 */
export async function pluginUiStateKey(surfaceKey: string): Promise<string> {
  return sha256HexSmart(new TextEncoder().encode(surfaceKey));
}
