import { networkInterfaces } from "node:os";

/**
 * 局域网 IPv4 候选探测。
 *
 * 规则（spec §2）：只取非 internal 的 IPv4 且必须是站点内私有地址（RFC1918）；
 * 169.254 链路本地、100.64 CGNAT（Tailscale 等）、公网地址一律排除。
 * 虚拟网卡（vEthernet/VMware/VirtualBox/WSL/Docker 等）按名称启发式排后，
 * 不直接丢弃——真实网卡全被排除时兜底仍可用。
 *
 * 排序偏好：192.168 > 10. > 172.16-31（家用/办公局域网最常见段优先）。
 */
const VIRTUAL_ADAPTER_PATTERN =
  /(vEthernet|VMware|VirtualBox|VBox|WSL|Hyper-V|Docker|Loopback|Tailscale|ZeroTier|Hamachi|Thunderbolt|Bluetooth|VPN)/i;

function isPrivateIpv4(address: string): boolean {
  const parts = address.split(".").map((value) => Number.parseInt(value, 10));
  if (parts.length !== 4 || parts.some((value) => Number.isNaN(value))) return false;
  const [a, b] = parts as [number, number, number, number];
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

function segmentRank(address: string): number {
  if (address.startsWith("192.168.")) return 0;
  if (address.startsWith("10.")) return 1;
  return 2;
}

export function collectLanIpv4Candidates(): string[] {
  const interfaces = networkInterfaces();
  const candidates: Array<{ address: string; virtual: boolean; rank: number; name: string }> = [];
  for (const [name, addresses] of Object.entries(interfaces)) {
    for (const entry of addresses ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      if (!isPrivateIpv4(entry.address)) continue;
      candidates.push({
        address: entry.address,
        virtual: VIRTUAL_ADAPTER_PATTERN.test(name),
        rank: segmentRank(entry.address),
        name,
      });
    }
  }
  candidates.sort((a, b) => {
    if (a.virtual !== b.virtual) return a.virtual ? 1 : -1;
    if (a.rank !== b.rank) return a.rank - b.rank;
    return a.name.localeCompare(b.name);
  });
  return candidates.map((candidate) => candidate.address);
}
