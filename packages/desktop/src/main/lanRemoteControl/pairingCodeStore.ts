import { randomBytes, timingSafeEqual } from "node:crypto";

/** 配对码存储所需的最小凭据读写面（main 进程 credential service 的子集）。 */
interface PairingCodeCredentialStore {
  load(key: string): Promise<string | null>;
  save(key: string, value: string): Promise<void>;
}

/**
 * LAN 远控配对码存储（spec §1.2）。
 *
 * 用户裁决：固定配对码可收藏，持久化保存，弹窗提供手动轮换。
 * 存桌面 main 的 credential service（加密本地 JSON，参照 V1 pass_hash 先例），
 * 不进 AppSettings、不进日志、不进状态广播。
 */

const PAIRING_CODE_CREDENTIAL_KEY = "lan-remote-control:pairing-code";

/** 22 字符 Base64URL（16 随机字节），与 V2 一次性 token 同规格。 */
export function generatePairingCode(): string {
  return randomBytes(16).toString("base64url");
}

/** 常数时间比较，避免配对码校验被计时侧信道逐字节爆破。 */
export function pairingCodesMatch(a: string, b: string): boolean {
  const bufferA = Buffer.from(a, "utf-8");
  const bufferB = Buffer.from(b, "utf-8");
  if (bufferA.length !== bufferB.length) return false;
  return timingSafeEqual(bufferA, bufferB);
}

export interface PairingCodeStore {
  /** 读取现有配对码；不存在时自动生成并持久化（首次开启即生效）。 */
  ensure(): Promise<string>;
  /** 强制轮换：生成新码覆盖旧值；旧收藏链接随即失效。 */
  rotate(): Promise<string>;
}

export function createPairingCodeStore(
  credentials: PairingCodeCredentialStore,
): PairingCodeStore {
  async function loadOrGenerate(): Promise<string> {
    const existing = await credentials.load(PAIRING_CODE_CREDENTIAL_KEY);
    if (existing) return existing;
    const code = generatePairingCode();
    await credentials.save(PAIRING_CODE_CREDENTIAL_KEY, code);
    return code;
  }
  return {
    ensure: loadOrGenerate,
    async rotate() {
      const code = generatePairingCode();
      await credentials.save(PAIRING_CODE_CREDENTIAL_KEY, code);
      return code;
    },
  };
}
