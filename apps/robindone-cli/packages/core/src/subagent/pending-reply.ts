// ============================================================
// Pending Reply Ledger - 待回复队列（回复义务台账）
// ============================================================
// 2026-11-29 定稿（specs/pending-reply-queue.md）：接收方会话 turn 异常终止（用户打断/
// API 报错/限流/进程重启）后，欠下的回复义务在此记账——登记表（agent-contact.ts）负责
// 对发送方的显式解约（合成回复），本台账负责对**接收方**的义务感知：空闲时注入提醒、
// 补答/弃答后销账。数据源是登记表的结算事件订阅（addSettlementSubscriber），core 不做
// IO：持久化端口由 bootstrap 注入（fail-safe，与登记表持久化同纪律）。
//
// 与登记表的分工：登记条目 = 在途请求（结算后消失）；台账记录 = 已解约但未实际回答的
// 义务（真回复结算即销账）。两者按 requestId 一一对应，互不重复记账。

import { randomUUID } from "node:crypto";
import type {
  AgentContactEntryView,
  AgentContactLogger,
  AgentContactSettlementEvent,
  AgentContactSyntheticReason,
} from "./agent-contact.js";

export type PendingReplyStatus = "pending" | "resolved" | "declined";

/**
 * 终态来源：
 * - auto_reply：登记表真回复结算（本轮输出被路由给请求方）
 * - contact_reply：欠回复方 ContactAgent 定向补答（submit 投递成功后自动销账）
 * - tool：ResolvePendingReply 显式标记
 * - system_*：系统死信（会话关闭 / 超龄 / 容量淘汰）
 */
export type PendingReplySettledVia =
  | "auto_reply"
  | "contact_reply"
  | "tool"
  | "system_session_closed"
  | "system_expired"
  | "system_overflow";

/** 记录生成路径（提醒文案据此区分措辞）。 */
export type PendingReplyOrigin = AgentContactSyntheticReason | "restart";

export interface PendingReplyRequesterSnapshot {
  kind: "master" | "worker";
  agentId: string;
  sessionId: string;
  displayName: string;
}

export interface PendingReplyRecord {
  /** 外部句柄 `pr-<8hex>`（工具/提醒文案引用）。 */
  id: string;
  /** 登记条目主键，一一对应（幂等去重键）。 */
  requestId: string;
  /** 欠回复方（接收端）会话地址；sessionId 为主匹配键，agentId 兜底。 */
  debtorSessionId: string;
  debtorAgentId: string;
  /** 请求方快照（提醒必须自含寻址信息——寻址零耦合，补答靠它显式给 sessionId）。 */
  requester: PendingReplyRequesterSnapshot;
  /** 请求正文预览（空 = 旧条目未随行，提示去会话历史找原文）。 */
  requestPreview: string;
  status: PendingReplyStatus;
  origin?: PendingReplyOrigin;
  createdAt: number;
  settledAt?: number;
  settledVia?: PendingReplySettledVia;
  /** 弃答/死信原因（显式工具可带；系统死信固定文案）。 */
  settleReason?: string;
  /** 空闲注入计数（上限护栏，防 token 无底洞）。 */
  reminderCount: number;
  lastRemindedAt?: number;
}

/** 落盘形状（全量记录含有界墓碑；core 不做 IO，bootstrap 注入实现）。 */
export type PendingReplyPersistedRecord = PendingReplyRecord;

export interface PendingReplyPersistencePort {
  /** 进程启动装配点调用（bootstrap 同步读，保证恢复先于任何新记账）。 */
  load(): PendingReplyPersistedRecord[] | undefined;
  /** 每次变更后的全量重写。 */
  save(records: PendingReplyPersistedRecord[]): void;
}

// ---- 护栏常量（specs/pending-reply-queue.md §8） ----
/** 每条记录自动提醒上限；到顶转纯被动（动态区块仍可见），不再主动唤醒。 */
export const PENDING_REPLY_REMINDER_LIMIT = 3;
/** pending 超龄死信（惰性清扫）。 */
export const PENDING_REPLY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** 每项目 pending 容量护栏（超限淘汰最老）。 */
export const PENDING_REPLY_MAX_OPEN_RECORDS = 256;
/** 终态墓碑保留上限（FIFO，供追溯；不进提醒与上下文渲染）。 */
export const PENDING_REPLY_MAX_TOMBSTONES = 50;

export interface PendingReplyLedgerOptions {
  logger?: AgentContactLogger;
  persistence?: PendingReplyPersistencePort;
}

export interface PendingReplyDebtorKey {
  sessionId: string;
  agentId?: string;
}

const SYSTEM_DEADLETTER_REASONS: Record<
  Extract<PendingReplySettledVia, `system_${string}`>,
  string
> = {
  system_session_closed: "session closed before replying",
  system_expired: "pending record expired (7 days)",
  system_overflow: "ledger capacity overflow (oldest record evicted)",
};

/** 记录归属判定：sessionId 为主匹配键，登记时 sessionId 缺席的病态条目按 agentId 兜底。 */
function matchesDebtor(record: PendingReplyRecord, debtor: PendingReplyDebtorKey): boolean {
  if (record.debtorSessionId && record.debtorSessionId === debtor.sessionId) return true;
  if (!record.debtorSessionId && debtor.agentId !== undefined && record.debtorAgentId === debtor.agentId) {
    return true;
  }
  return false;
}

/**
 * 待回复台账（workspace 单例：同 CLI 进程全部会话共用，bootstrap 在 agentContactState
 * 装配点创建并挂登记表结算订阅；core 侧各会话 runtime 经 deps 注入只读写本会话切片）。
 */
export class PendingReplyLedger {
  /** 键 = requestId（与登记条目一一对应，幂等去重天然成立）。 */
  private readonly records = new Map<string, PendingReplyRecord>();
  private readonly logger?: AgentContactLogger;
  private persistence?: PendingReplyPersistencePort;
  /** 落盘串行链（与登记表 persistUnsettled 同款防重叠写）。 */
  private saveChain: Promise<void> = Promise.resolve();

  constructor(options: PendingReplyLedgerOptions = {}) {
    this.logger = options.logger;
    this.persistence = options.persistence;
    const loaded = options.persistence?.load();
    if (loaded && loaded.length > 0) {
      for (const record of loaded) {
        this.records.set(record.requestId, record);
      }
      this.logInfo("Pending reply records restored from disk", {
        event: "pending_reply.restored",
        module: "core.subagent",
        count: loaded.length,
        pendingCount: this.pendingRecords().length,
      });
    }
  }

  // ---- 登记表结算订阅入口（bootstrap 挂接；异常不反噬结算链，见订阅侧 try/catch） ----

  onContactSettlement(event: AgentContactSettlementEvent): void {
    if (event.kind === "reply") {
      // 真回复结算：本轮输出被路由给请求方，义务闭合（按 requestId 精确销账，
      // 同请求方的其他欠回复记录不受影响）。
      this.resolveByRequestId(event.entry.requestId, "auto_reply");
      return;
    }
    if (event.reason === "session_closed") {
      // 接收端会话已亡，永不回复 → 死信销账（无记录也落墓碑，审计可追溯）。
      this.deadLetterByRequestId(event.entry, "system_session_closed");
      return;
    }
    // takeover / turn_failed：欠回复义务成立（重启恢复走 ensurePending 直调，不经事件）。
    this.ensurePending(event.entry, event.reason);
  }

  // ---- 记账 ----

  /**
   * 生成或确认 pending 记录（按 requestId 幂等）：
   * 已 pending → 原样返回（不重置提醒计数）；已终态 → 不复活；缺席 → 新建。
   */
  ensurePending(
    entry: AgentContactEntryView,
    origin?: PendingReplyOrigin,
  ): PendingReplyRecord {
    this.sweepExpired();
    const existing = this.records.get(entry.requestId);
    if (existing && existing.status === "pending") return existing;
    if (existing) return existing;
    const record: PendingReplyRecord = {
      id: `pr-${randomUUID().slice(0, 8)}`,
      requestId: entry.requestId,
      debtorSessionId: entry.receiver.sessionId,
      debtorAgentId: entry.receiver.agentId,
      requester: {
        kind: entry.sender.kind,
        agentId: entry.sender.agentId,
        sessionId: entry.sender.sessionId,
        displayName: entry.sender.displayName,
      },
      requestPreview: entry.message ?? "",
      status: "pending",
      ...(origin !== undefined ? { origin } : {}),
      createdAt: entry.createdAt,
      reminderCount: 0,
    };
    this.records.set(record.requestId, record);
    this.enforceOpenCapacity();
    this.persist();
    this.logInfo("Pending reply record created (reply obligation outstanding)", {
      event: "pending_reply.created",
      module: "core.subagent",
      recordId: record.id,
      requestId: record.requestId,
      debtorSessionId: record.debtorSessionId,
      requesterSessionId: record.requester.sessionId,
      origin: record.origin,
    });
    return record;
  }

  /** 真回复结算销账（登记表 reply 事件与重启后补答都走这里）。 */
  resolveByRequestId(requestId: string, via: PendingReplySettledVia): boolean {
    const record = this.records.get(requestId);
    if (!record || record.status !== "pending") return false;
    this.markSettled(record, via);
    return true;
  }

  /**
   * ContactAgent 定向补答销账（打断后补答的主路径）：欠回复方投递目标会话 = 某请求方
   * 会话地址 → 该请求方名下全部 pending 记录销账（登记条目已合成解约，本轮输出不会被
   * 自动路由，必须显式投递才能送达）。返回销账的 record id 列表。
   */
  resolveByContact(input: { debtor: PendingReplyDebtorKey; targetSessionId: string }): string[] {
    this.sweepExpired();
    const settledIds: string[] = [];
    for (const record of this.records.values()) {
      if (record.status !== "pending") continue;
      if (!matchesDebtor(record, input.debtor)) continue;
      if (record.requester.sessionId !== input.targetSessionId) continue;
      this.markSettled(record, "contact_reply");
      settledIds.push(record.id);
    }
    if (settledIds.length > 0) {
      this.logInfo("Pending reply records settled by explicit contact", {
        event: "pending_reply.contact_settled",
        module: "core.subagent",
        count: settledIds.length,
        targetSessionId: input.targetSessionId,
      });
    }
    return settledIds;
  }

  /**
   * 显式工具销账（仅限本会话名下记录——handler 传调用者会话身份，模型传值不越权）。
   * recordId / all 二选一由调用方（schema superRefine）保证。
   */
  settleByTool(input: {
    debtor: PendingReplyDebtorKey;
    recordId?: string;
    all?: boolean;
    decision: "resolved" | "declined";
    reason?: string;
  }): { settledIds: string[]; remaining: number } {
    this.sweepExpired();
    const settledIds: string[] = [];
    for (const record of this.records.values()) {
      if (record.status !== "pending") continue;
      if (!matchesDebtor(record, input.debtor)) continue;
      if (!input.all && record.id !== input.recordId) continue;
      this.markSettled(record, "tool", input.reason, input.decision === "resolved" ? "resolved" : "declined");
      settledIds.push(record.id);
    }
    this.persist();
    return { settledIds, remaining: this.listOpen(input.debtor).length };
  }

  // ---- 查询（提醒钟与动态区块消费） ----

  /** 本会话全部 pending 记录（createdAt 正序；惰性清扫顺带执行）。 */
  listOpen(debtor: PendingReplyDebtorKey): PendingReplyRecord[] {
    this.sweepExpired();
    return this.pendingRecords().filter((record) => matchesDebtor(record, debtor));
  }

  /** 取出本会给纳入提醒的记录（reminderCount 未到顶），并落提醒计数。 */
  takeReminderBatch(debtor: PendingReplyDebtorKey): PendingReplyRecord[] {
    const batch = this.listOpen(debtor).filter(
      (record) => record.reminderCount < PENDING_REPLY_REMINDER_LIMIT,
    );
    if (batch.length === 0) return [];
    const now = Date.now();
    for (const record of batch) {
      record.reminderCount += 1;
      record.lastRemindedAt = now;
    }
    this.persist();
    this.logDebug("Pending reply reminder batch dispatched", {
      event: "pending_reply.reminded",
      module: "core.subagent",
      count: batch.length,
      recordIds: batch.map((record) => record.id),
    });
    return batch;
  }

  // ---- 死信与清扫 ----

  /** 死信销账（无记录也落墓碑：会话关闭结算的条目可能从未被打断过）。 */
  private deadLetterByRequestId(
    entry: AgentContactEntryView,
    via: Extract<PendingReplySettledVia, `system_${string}`>,
  ): void {
    const existing = this.records.get(entry.requestId);
    if (existing) {
      if (existing.status !== "pending") return;
      this.markSettled(existing, via);
      return;
    }
    const tombstone: PendingReplyRecord = {
      id: `pr-${randomUUID().slice(0, 8)}`,
      requestId: entry.requestId,
      debtorSessionId: entry.receiver.sessionId,
      debtorAgentId: entry.receiver.agentId,
      requester: {
        kind: entry.sender.kind,
        agentId: entry.sender.agentId,
        sessionId: entry.sender.sessionId,
        displayName: entry.sender.displayName,
      },
      requestPreview: entry.message ?? "",
      status: "declined",
      createdAt: entry.createdAt,
      reminderCount: 0,
    };
    this.records.set(tombstone.requestId, tombstone);
    this.markSettled(tombstone, via);
  }

  /** pending 超龄惰性清扫（读/写路径顺带执行，不依赖后台钟）。 */
  private sweepExpired(): void {
    const now = Date.now();
    let swept = 0;
    for (const record of this.records.values()) {
      if (record.status !== "pending") continue;
      if (now - record.createdAt <= PENDING_REPLY_MAX_AGE_MS) continue;
      this.markSettled(record, "system_expired");
      swept++;
    }
    if (swept > 0) {
      this.logInfo("Pending reply records expired", {
        event: "pending_reply.swept",
        module: "core.subagent",
        count: swept,
      });
      this.persist();
    }
  }

  /** pending 容量护栏：超限淘汰最老（specs/pending-reply-queue.md §8）。 */
  private enforceOpenCapacity(): void {
    let open = this.pendingRecords();
    if (open.length <= PENDING_REPLY_MAX_OPEN_RECORDS) return;
    open = open.sort((a, b) => a.createdAt - b.createdAt);
    for (const record of open) {
      if (this.pendingRecords().length <= PENDING_REPLY_MAX_OPEN_RECORDS) break;
      this.markSettled(record, "system_overflow");
    }
  }

  private markSettled(
    record: PendingReplyRecord,
    via: PendingReplySettledVia,
    reason?: string,
    decision?: "resolved" | "declined",
  ): void {
    record.status = decision ?? (via === "auto_reply" || via === "contact_reply" || via === "tool"
      ? "resolved"
      : "declined");
    record.settledAt = Date.now();
    record.settledVia = via;
    record.settleReason = reason ?? (via.startsWith("system_") ? SYSTEM_DEADLETTER_REASONS[via as keyof typeof SYSTEM_DEADLETTER_REASONS] : undefined);
    this.trimTombstones();
    this.persist();
    this.logDebug("Pending reply record settled", {
      event: "pending_reply.settled",
      module: "core.subagent",
      recordId: record.id,
      requestId: record.requestId,
      status: record.status,
      settledVia: record.settledVia,
    });
  }

  /** 终态墓碑 FIFO 上限（保留最近 PENDING_REPLY_MAX_TOMBSTONES 条供追溯）。 */
  private trimTombstones(): void {
    const terminal = [...this.records.values()]
      .filter((record) => record.status !== "pending")
      .sort((a, b) => (b.settledAt ?? 0) - (a.settledAt ?? 0));
    for (const record of terminal.slice(PENDING_REPLY_MAX_TOMBSTONES)) {
      this.records.delete(record.requestId);
    }
  }

  private pendingRecords(): PendingReplyRecord[] {
    return [...this.records.values()].filter((record) => record.status === "pending");
  }

  // ---- 持久化（fail-safe：落盘失败只记日志，不阻塞消息管线——与登记表同纪律） ----

  private persist(): void {
    const port = this.persistence;
    if (!port) return;
    const snapshot = [...this.records.values()];
    this.saveChain = this.saveChain
      .then(() => port.save(snapshot))
      .catch((error: unknown) => {
        this.logWarn("Pending reply persistence save failed (in-memory state unaffected)", {
          event: "pending_reply.persist_failed",
          module: "core.subagent",
          pendingCount: this.pendingRecords().length,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
      });
  }

  private logDebug(message: string, context?: Record<string, unknown>): void {
    this.logger?.debug?.(message, context);
  }

  private logInfo(message: string, context?: Record<string, unknown>): void {
    this.logger?.info?.(message, context);
  }

  private logWarn(message: string, context?: Record<string, unknown>): void {
    this.logger?.warn?.(message, context);
  }
}
