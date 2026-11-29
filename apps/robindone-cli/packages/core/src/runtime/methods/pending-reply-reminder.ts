// ============================================================
// 待回复提醒钟（specs/pending-reply-queue.md §6）：空闲沿注入 sender=system 提醒并唤醒新轮
// ============================================================
// 与 workflowBlockedReminder 同构的空闲钟：命令队列排空（空闲沿）起算，到点从台账取
// 本会话未到提醒上限的 pending 记录，合并成一条系统消息经后台通知通路注入（队列自驱 +
// 账本记账 + 分支围栏，不新增投递路径）。护栏在台账侧（每条记录 reminderCount 上限），
// 钟只负责节律：全新义务（reminderCount=0）立即提醒；重提醒间隔 5 分钟空闲。

import type { AgentRuntimeInternal } from "../internal.js";
import type { PendingReplyRecord } from "../../subagent/pending-reply.js";

/** 两次提醒之间要求的空闲时长：首次 0（异常终态后立即），此后每班 5 分钟。 */
export const PENDING_REPLY_REMINDER_NEXT_DELAY_MS = 5 * 60_000;

export interface PendingReplyReminderHost {
  /** 会话此刻是否空闲（没有在跑的、排着的、预留的回合）。到点时的最后一道核对。 */
  isIdle(): boolean;
  /**
   * 下一班提醒要求的空闲时长：0 = 存在全新义务（reminderCount=0，立即提醒）；
   * 正数 = 存在未到顶的旧义务（重提醒节律）；undefined = 无可提醒（钟不排）。
   */
  nextReminderDelayMs(): number | undefined;
  /** 取出本班待提醒记录（台账侧落提醒计数与持久化；空批 = 无可提醒）。 */
  takeReminderBatch(): readonly PendingReplyRecord[];
  /** 发出提醒（同步、不抛；实现负责入队与计数日志）。 */
  remind(text: string): void;
  now?(): number;
  /** 排一个定时器，返回取消函数。缺省 setTimeout，不拖住进程退出。 */
  setTimer?(callback: () => void, delayMs: number): () => void;
}

function defaultSetTimer(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/** 待回复提醒钟（纯状态机；护栏与状态都在台账，钟只管空闲节律）。 */
export class PendingReplyReminderClock {
  /** 当前空闲段起点；undefined = 不在空闲段。 */
  private idleSince: number | undefined;
  private cancelTimer: (() => void) | undefined;
  /** 每次停钟/重排自增；到点回调据它判断自己是否已作废。 */
  private epoch = 0;
  private stopped = false;

  constructor(private readonly host: PendingReplyReminderHost) {}

  /** 一轮开始（任何来源）：钟停。 */
  sessionBusy(): void {
    this.idleSince = undefined;
    this.disarm();
  }

  /** 命令队列排空（空闲沿）：已在空闲段里是 no-op（空排一次不能把空闲时长冲回零）。 */
  sessionIdle(): void {
    if (this.stopped || this.idleSince !== undefined) return;
    this.idleSince = this.now();
    this.arm();
  }

  /** 会话关闭：不再排钟、不再发。 */
  stop(): void {
    this.stopped = true;
    this.idleSince = undefined;
    this.disarm();
  }

  private now(): number {
    return this.host.now?.() ?? Date.now();
  }

  private disarm(): void {
    this.epoch += 1;
    this.cancelTimer?.();
    this.cancelTimer = undefined;
  }

  private arm(): void {
    this.disarm();
    if (this.idleSince === undefined) return;
    const delay = this.host.nextReminderDelayMs();
    if (delay === undefined) return;
    const epoch = this.epoch;
    const wait = Math.max(0, this.idleSince + delay - this.now());
    const setTimer = this.host.setTimer ?? defaultSetTimer;
    this.cancelTimer = setTimer(() => {
      void this.expire(epoch);
    }, wait);
  }

  private async expire(epoch: number): Promise<void> {
    if (epoch !== this.epoch || this.stopped) return;
    this.cancelTimer = undefined;
    // 最后一道核对：钟应当已被那一轮的开始停掉，这里只防接线漏了一处。
    if (!this.host.isIdle()) return;
    const batch = this.host.takeReminderBatch();
    if (batch.length === 0) return;
    // remind 同步入队 → 队列自驱起新轮 → sessionBusy 停钟；无轮可起（入队被围栏丢弃）时
    // 记录已计数、等下一个空闲沿重新评估，不在此处自旋重排。
    this.host.remind(formatPendingReplyReminder(batch));
  }
}

/** 提醒正文的单条记录渲染（preview 空缺 = 旧条目未随行，指引去会话历史找原文）。 */
function formatReminderRecordLine(record: PendingReplyRecord): string {
  const requesterLabel = record.requester.displayName || record.requester.agentId;
  const preview = record.requestPreview.trim();
  const originLabel =
    record.origin === "takeover"
      ? "the turn was taken over by the user"
      : record.origin === "turn_failed"
        ? "the turn failed"
        : "the process restarted before the reply";
  return [
    `- ${record.id} — from ${requesterLabel} (reply with ContactAgent, sessionId: ${record.requester.sessionId || "unknown"}; ${originLabel}):`,
    preview ? `  "${preview}"` : "  (original message not recorded - find it in this session's history)",
  ].join("\n");
}

/** 提醒正文（英文，对齐登记表合成文案惯例；sender=system，UI 走 mailbox 行 + 系统徽章）。 */
export function formatPendingReplyReminder(records: readonly PendingReplyRecord[]): string {
  return [
    `[pending-reply] Your session owes ${records.length} unanswered ContactAgent request(s): a previous turn ended (interrupted or failed) before replying, and the system will not auto-reply for you.`,
    "Deliver each reply yourself with ContactAgent (pass the requester's sessionId shown below to continue that conversation), or call ResolvePendingReply with decision \"declined\" and a short reason if no reply is warranted. Settling a record (replying or declining) is what stops these reminders; staying silent only waits for the next idle reminder (up to the per-record cap).",
    "",
    ...records.map(formatReminderRecordLine),
  ].join("\n");
}

/** 提醒入队（走后台通知通路：队列自驱 + 账本记账 + 分支围栏 + 关闭丢弃）。 */
function enqueuePendingReplyReminder(runtime: AgentRuntimeInternal, text: string): void {
  runtime.logger?.info?.("Pending reply reminder sent", {
    event: "pending_reply.reminder_sent",
    module: "core.runtime",
    textLength: text.length,
  });
  runtime.enqueueBackgroundTaskNotification({
    systemStatus: { sender: "system" },
    text,
    traceContext: runtime.rootTraceContext,
  });
}

/**
 * 造这个会话的提醒钟（agent-runtime 构造函数里调一次）。台账缺席（独立 CLI）即不建钟；
 * 提醒上限由台账侧 PENDING_REPLY_REMINDER_LIMIT 把守，钟不在本地另记次数。
 */
export function createPendingReplyReminder(
  runtime: AgentRuntimeInternal,
): PendingReplyReminderClock | undefined {
  const ledger = runtime.pendingReplyLedger;
  if (!ledger) return undefined;
  const debtor = () => ({
    sessionId: runtime.sessionId,
    ...(runtime.config.workerIdentity?.workerId
      ? { agentId: runtime.config.workerIdentity.workerId }
      : {}),
  });
  return new PendingReplyReminderClock({
    isIdle: () => !runtime.shuttingDown && !runtime.hasActiveOrQueuedTurnWork(),
    nextReminderDelayMs: () => {
      const open = ledger.listOpen(debtor());
      if (open.length === 0) return undefined;
      // 全新义务立即提醒；其余按重提醒节律（到顶记录不进批，批次为空时到点自然空转）。
      return open.some((record) => record.reminderCount === 0)
        ? 0
        : PENDING_REPLY_REMINDER_NEXT_DELAY_MS;
    },
    takeReminderBatch: () => ledger.takeReminderBatch(debtor()),
    remind: (text) => {
      enqueuePendingReplyReminder(runtime, text);
    },
  });
}

/** 命令开始跑（或一批通知起轮）：钟停（与 workflow 提醒钟同一挂点语义）。 */
export function notePendingReplyCommandStarted(runtime: AgentRuntimeInternal): void {
  runtime.pendingReplyReminder?.sessionBusy();
}
