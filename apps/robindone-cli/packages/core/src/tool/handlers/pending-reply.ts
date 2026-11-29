import {
  RESOLVE_PENDING_REPLY_TOOL_NAME,
  ResolvePendingReplyInputJsonSchema,
  ResolvePendingReplyInputSchema,
  ResolvePendingReplyOutputSchema,
  CoreErrorType,
  createCoreError,
  type ResolvePendingReplyInput,
  type ResolvePendingReplyOutput,
} from "@robindone/contracts";
import type { ToolEntry, ToolHandler } from "../types.js";

const MAX_RESOLVE_PENDING_REPLY_MODEL_BYTES = 16_384;

const RESOLVE_PENDING_REPLY_PROVIDER_OUTPUT_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {
    status: { type: "string", enum: ["ok", "not_found"] },
    settledRecordIds: { type: "array", items: { type: "string" } },
    remaining: { type: "number" },
    message: { type: "string" },
  },
  required: ["status", "settledRecordIds", "remaining"],
  additionalProperties: false,
};

// 待回复队列（2026-11-29，specs/pending-reply-queue.md）：显式销账出口。补答主路径是
// ContactAgent（定向投递即自动销账）；本工具承担「决定不回」与「已另行处理完毕」的
// 簿记收尾——否则空闲提醒会按上限反复投递。只可操作本会话名下记录。
const resolvePendingReplyHandler: ToolHandler = async (input, context) => {
  const parsed = ResolvePendingReplyInputSchema.parse(input) as ResolvePendingReplyInput;

  if (!context.pendingReplyLedger) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "ResolvePendingReply is only available when the pending-reply ledger is wired (agent contact infrastructure missing)",
      {
        context: {
          toolCallId: context.toolCallId,
          toolName: RESOLVE_PENDING_REPLY_TOOL_NAME,
        },
        recoverable: false,
      },
    );
  }

  const result = context.pendingReplyLedger.settleByTool({
    // 调用者会话身份是机制层事实（与 ManageTriggers 的订阅者归属同纪律）：不采信模型传值，
    // handler 据此把可销账范围钉死在本会话名下。
    debtor: { sessionId: context.sessionId, agentId: context.workerIdentity?.workerId },
    ...(parsed.recordId !== undefined ? { recordId: parsed.recordId } : {}),
    ...(parsed.all === true ? { all: true } : {}),
    decision: parsed.decision,
    ...(parsed.reason !== undefined && parsed.reason.length > 0 ? { reason: parsed.reason } : {}),
  });

  if (parsed.all !== true && result.settledIds.length === 0) {
    return {
      status: "not_found",
      settledRecordIds: [],
      remaining: result.remaining,
      message: `No pending record "${parsed.recordId}" belongs to this session (unknown id, already settled, or owned by another session).`,
    } satisfies ResolvePendingReplyOutput;
  }

  return {
    status: "ok",
    settledRecordIds: result.settledIds,
    remaining: result.remaining,
  } satisfies ResolvePendingReplyOutput;
};

export const resolvePendingReplyToolEntry: ToolEntry = {
  capability: "Settle outstanding pending-reply records of this session",
  metadata: {
    shouldDefer: false,
    name: RESOLVE_PENDING_REPLY_TOOL_NAME,
    description: [
      "Settle pending-reply records: unanswered ContactAgent requests your session still owes after a turn was interrupted or failed.",
      "",
      "## When to use",
      "",
      "- A system reminder (sender=system) lists unanswered requests: your previous turn ended before replying and the system will NOT auto-reply for you.",
      "- decision \"resolved\": the reply was delivered (prefer ContactAgent with the requester's sessionId — delivering to that session settles the records automatically) or the matter is otherwise handled.",
      "- decision \"declined\": you decided no reply is warranted. Give a short reason - declined records are kept for audit.",
      "",
      "## Semantics",
      "",
      "- Pass recordId (pr-... from the reminder or the pending-replies context section) to settle one record, or all=true to settle every pending record of this session.",
      "- Only records owned by THIS session can be settled; foreign or already-settled ids return not_found.",
      "- Settled records leave the queue and stop further reminders immediately.",
    ].join("\n"),
    modelInstructions: [
      "When a system reminder lists unanswered requests, do not stay silent: either reply via ContactAgent (delivering to the requester's sessionId settles the records automatically) or call ResolvePendingReply with decision \"declined\" and a reason.",
      "Silence does not close the obligation - the system re-reminds on idle (up to its cap) while a record stays pending.",
    ],
    allowedInPlanMode: true,
    readOnly: false,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: 30_000,
    maxOutputBytes: MAX_RESOLVE_PENDING_REPLY_MODEL_BYTES,
    sideEffectScope: "session",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: resolvePendingReplyHandler,
  formatModelContent: formatResolvePendingReplyModelContent,
  inputSchema: ResolvePendingReplyInputJsonSchema,
  outputSchema: RESOLVE_PENDING_REPLY_PROVIDER_OUTPUT_SCHEMA,
  runtimeInputSchema: ResolvePendingReplyInputSchema,
  runtimeOutputSchema: ResolvePendingReplyOutputSchema,
  permission: {
    permission: "agent.message.pendingReply",
    reason: "ResolvePendingReply settles this session's pending-reply bookkeeping",
    riskLevel: "low",
    sideEffectScope: "session",
    needsApproval: false,
    patternSources: ["toolName", "input"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: MAX_RESOLVE_PENDING_REPLY_MODEL_BYTES,
    maxModelBytes: MAX_RESOLVE_PENDING_REPLY_MODEL_BYTES,
    strategy: "truncate",
    preview: {
      maxBytes: MAX_RESOLVE_PENDING_REPLY_MODEL_BYTES,
      direction: "head",
    },
  },
  timeout: {
    defaultMs: 30_000,
    maxMs: 60_000,
    allowCallOverride: false,
  },
  cancellation: {
    supported: false,
    cleanup: "none",
    userVisibleMessage: "ResolvePendingReply was cancelled while settling pending-reply records",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};

function formatResolvePendingReplyModelContent(output: unknown): string {
  const result = ResolvePendingReplyOutputSchema.parse(output);
  if (result.status === "not_found") {
    return `Record not settled: ${result.message ?? "no matching pending record in this session"}`;
  }
  const settled =
    result.settledRecordIds.length > 0
      ? `Settled: ${result.settledRecordIds.join(", ")}.`
      : "Nothing to settle (no pending records matched).";
  return `${settled} Remaining pending records in this session: ${result.remaining}.`;
}
