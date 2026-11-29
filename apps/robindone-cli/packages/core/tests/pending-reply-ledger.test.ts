// 待回复队列（2026-11-29，specs/pending-reply-queue.md）：PendingReplyLedger 的记账/
// 销账/护栏单测 + 与登记表结算事件的挂接行为。
//  - 结算事件驱动：合成解约（takeover/turn_failed）生成 pending 记录；真回复按 requestId
//    精确销账；会话关闭死信（无记录也落墓碑，审计可追溯）。
//  - 销账路径：ContactAgent 定向补答（按请求方会话）、显式工具（仅限本会话名下）。
//  - 护栏：每条记录提醒上限 3 次；pending 超龄惰性清扫。
//  - 持久化：load 恢复 + save 全量重写（fail-safe 由 bootstrap 实现，本文件用内存端口）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentContactRegistry, createContactRequestId } from "../src/subagent/agent-contact.js";
import type { AgentContactEntryView } from "../src/subagent/agent-contact.js";
import { PendingReplyLedger } from "../src/subagent/pending-reply.js";
import type {
  PendingReplyPersistencePort,
  PendingReplyRecord,
} from "../src/subagent/pending-reply.js";

const MASTER = {
  kind: "master" as const,
  agentId: "sess_master",
  sessionId: "sess_master",
  agentType: "master",
  displayName: "master",
};

const WORKER = {
  kind: "worker" as const,
  agentId: "wkr-abc12345",
  sessionId: "sess_worker",
  agentType: "wkr-abc12345",
  displayName: "测试",
};

const DEBTOR = { sessionId: "sess_worker", agentId: "wkr-abc12345" };

function entryView(overrides: Partial<AgentContactEntryView> = {}): AgentContactEntryView {
  return {
    requestId: createContactRequestId(),
    sender: MASTER,
    receiver: WORKER,
    message: "please check the deploy",
    createdAt: Date.now(),
    ...overrides,
  };
}

/** 内存持久化端口（save 快照同时充当断言面：终态墓碑可见）。 */
function memoryPersistence(): PendingReplyPersistencePort & {
  saves: PendingReplyRecord[][];
} {
  const stored: PendingReplyRecord[] = [];
  const port = {
    saves: [] as PendingReplyRecord[][],
    load: () => (stored.length > 0 ? [...stored] : undefined),
    save: (records: PendingReplyRecord[]) => {
      stored.splice(0, stored.length, ...records);
      port.saves.push([...records]);
    },
  };
  return port;
}

describe("PendingReplyLedger settlement-driven bookkeeping", () => {
  it("creates a pending record from a synthetic takeover settlement", () => {
    const ledger = new PendingReplyLedger();
    const entry = entryView();
    ledger.onContactSettlement({ entry, kind: "synthetic", reason: "takeover" });
    const open = ledger.listOpen(DEBTOR);
    expect(open).toHaveLength(1);
    expect(open[0].requestId).toBe(entry.requestId);
    expect(open[0].status).toBe("pending");
    expect(open[0].origin).toBe("takeover");
    expect(open[0].requestPreview).toBe("please check the deploy");
    expect(open[0].requester.sessionId).toBe(MASTER.sessionId);
  });

  it("resolves by requestId on a real reply settlement without touching other requesters", () => {
    const ledger = new PendingReplyLedger();
    const answered = entryView();
    const other = entryView({
      sender: { ...MASTER, sessionId: "sess_master_2", agentId: "sess_master_2" },
    });
    ledger.onContactSettlement({ entry: answered, kind: "synthetic", reason: "turn_failed" });
    ledger.onContactSettlement({ entry: other, kind: "synthetic", reason: "turn_failed" });
    expect(ledger.listOpen(DEBTOR)).toHaveLength(2);

    ledger.onContactSettlement({ entry: answered, kind: "reply" });
    const open = ledger.listOpen(DEBTOR);
    expect(open).toHaveLength(1);
    expect(open[0].requestId).toBe(other.requestId);
  });

  it("dead-letters session_closed settlements and tombstones unknown requests", async () => {
    const persistence = memoryPersistence();
    const ledger = new PendingReplyLedger({ persistence });
    const known = entryView();
    ledger.onContactSettlement({ entry: known, kind: "synthetic", reason: "turn_failed" });
    const unknown = entryView();
    ledger.onContactSettlement({ entry: unknown, kind: "synthetic", reason: "session_closed" });
    // 落盘走串行链（防重叠写的微任务），等它落地再读快照。
    await new Promise((resolve) => setTimeout(resolve, 0));

    // known 仍是未决义务（本轮只关闭了 unknown 的条目）；unknown 无记录也落墓碑
    // （会话关闭结算的条目可能从未被打断过），审计可追溯。
    const open = ledger.listOpen(DEBTOR);
    expect(open).toHaveLength(1);
    expect(open[0].requestId).toBe(known.requestId);
    const tombstones =
      persistence.saves.at(-1)?.filter((record) => record.status !== "pending") ?? [];
    const closed = tombstones.find((record) => record.requestId === unknown.requestId);
    expect(closed?.status).toBe("declined");
    expect(closed?.settledVia).toBe("system_session_closed");
  });

  it("ensurePending is idempotent by requestId and never resurrects terminal records", () => {
    const ledger = new PendingReplyLedger();
    const entry = entryView();
    const first = ledger.ensurePending(entry, "takeover");
    const second = ledger.ensurePending(entry, "restart");
    expect(second.id).toBe(first.id);
    expect(second.origin).toBe("takeover");

    ledger.onContactSettlement({ entry, kind: "reply" });
    const resurrected = ledger.ensurePending(entry, "restart");
    expect(resurrected.status).not.toBe("pending");
  });

  it("resolveByContact settles records toward the contacted requester only", () => {
    const ledger = new PendingReplyLedger();
    const towardMaster1 = entryView();
    const towardMaster2 = entryView({
      sender: { ...MASTER, sessionId: "sess_master_2", agentId: "sess_master_2" },
    });
    ledger.ensurePending(towardMaster1, "takeover");
    ledger.ensurePending(towardMaster2, "takeover");

    const settled = ledger.resolveByContact({
      debtor: DEBTOR,
      targetSessionId: MASTER.sessionId,
    });
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatch(/^pr-/);
    expect(ledger.listOpen(DEBTOR)).toHaveLength(1);
    expect(ledger.listOpen(DEBTOR)[0].requestId).toBe(towardMaster2.requestId);
  });

  it("settleByTool scopes to the debtor session and supports recordId/all", () => {
    const ledger = new PendingReplyLedger();
    const mine = ledger.ensurePending(entryView(), "turn_failed");
    const foreign = ledger.ensurePending(
      entryView({
        receiver: { ...WORKER, sessionId: "sess_worker_2", agentId: "wkr-ffffffff" },
      }),
      "turn_failed",
    );

    const single = ledger.settleByTool({
      debtor: DEBTOR,
      recordId: mine.id,
      decision: "declined",
      reason: "no reply warranted",
    });
    expect(single.settledIds).toEqual([mine.id]);
    expect(single.remaining).toBe(0);
    expect(ledger.listOpen({ sessionId: "sess_worker_2" })).toHaveLength(1);

    const allForForeign = ledger.settleByTool({
      debtor: { sessionId: "sess_worker_2" },
      all: true,
      decision: "resolved",
    });
    expect(allForForeign.settledIds).toEqual([foreign.id]);
    expect(allForForeign.remaining).toBe(0);
  });

  it("takeReminderBatch caps each record at the reminder limit", () => {
    const ledger = new PendingReplyLedger();
    const entry = entryView();
    ledger.ensurePending(entry, "takeover");

    for (let round = 1; round <= 3; round += 1) {
      const batch = ledger.takeReminderBatch(DEBTOR);
      expect(batch).toHaveLength(1);
      expect(batch[0].reminderCount).toBe(round);
    }
    // 到顶后转纯被动：不再进提醒批，记录仍在队列（动态区块可见）。
    expect(ledger.takeReminderBatch(DEBTOR)).toHaveLength(0);
    expect(ledger.listOpen(DEBTOR)).toHaveLength(1);
  });

  it("sweeps expired pending records lazily (7 days)", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-11-29T10:00:00Z"));
      const ledger = new PendingReplyLedger();
      const entry = entryView();
      ledger.ensurePending(entry, "takeover");
      expect(ledger.listOpen(DEBTOR)).toHaveLength(1);

      vi.setSystemTime(new Date("2026-12-07T10:00:01Z"));
      // 惰性清扫：查询路径顺带把超龄 pending 死信（system_expired）。
      expect(ledger.listOpen(DEBTOR)).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("round-trips records through the persistence port", async () => {
    const persistence = memoryPersistence();
    const first = new PendingReplyLedger({ persistence });
    const entry = entryView();
    first.ensurePending(entry, "turn_failed");
    // 落盘走串行链（防重叠写的微任务），等它落地后再模拟重启读盘。
    await new Promise((resolve) => setTimeout(resolve, 0));

    const second = new PendingReplyLedger({ persistence });
    const open = second.listOpen(DEBTOR);
    expect(open).toHaveLength(1);
    expect(open[0].requestId).toBe(entry.requestId);
    expect(open[0].origin).toBe("turn_failed");
  });
});

describe("PendingReplyLedger registry settlement wiring", () => {
  it("records synthetic settlements from the shared registry and settles via explicit contact", () => {
    const registry = new AgentContactRegistry();
    const ledger = new PendingReplyLedger();
    registry.addSettlementSubscriber((event) => ledger.onContactSettlement(event));

    const requestId = createContactRequestId();
    registry.register({
      requestId,
      sender: MASTER,
      receiver: WORKER,
      message: "please check the deploy",
    });
    // 打断（用户接管）：合成解约 → 台账欠回复记录生成。
    registry.resolveReceiverSynthetic({
      receiverSessionId: WORKER.sessionId,
      synthetic: { text: "taken over", receiverDisplayName: "测试", reason: "takeover" },
    });
    expect(ledger.listOpen(DEBTOR)).toHaveLength(1);

    // 补答路径：登记条目已合成解约，迟到的真回复不会再经登记表结算（该轮输出无处
    // 投递）——worker 用 ContactAgent 定向投递给请求方，台账按请求方会话销账。
    expect(
      ledger.resolveByContact({ debtor: DEBTOR, targetSessionId: MASTER.sessionId }),
    ).toHaveLength(1);
    expect(ledger.listOpen(DEBTOR)).toHaveLength(0);
  });

  it("carries the request message preview through register and recovery", () => {
    const registry = new AgentContactRegistry();
    const ledger = new PendingReplyLedger();
    registry.addSettlementSubscriber((event) => ledger.onContactSettlement(event));

    const requestId = createContactRequestId();
    registry.register({
      requestId,
      sender: MASTER,
      receiver: WORKER,
      message: "please check the deploy",
    });
    registry.resolveReceiverSynthetic({
      receiverSessionId: WORKER.sessionId,
      synthetic: { text: "turn failed", receiverDisplayName: "测试", reason: "turn_failed" },
    });
    const open = ledger.listOpen(DEBTOR);
    expect(open[0].requestPreview).toBe("please check the deploy");
  });
});
