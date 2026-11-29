import {
  INTERRUPT_AGENT_TOOL_NAME,
  InterruptAgentInputJsonSchema,
  InterruptAgentInputSchema,
  InterruptAgentOutputSchema,
  type InterruptAgentOutput,
  type TraceContext,
} from "@robindone/contracts";
import type { ToolEntry, ToolHandler } from "../types.js";

const MAX_INTERRUPT_AGENT_MODEL_BYTES = 8_192;

const INTERRUPT_AGENT_PROVIDER_OUTPUT_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {
    status: {
      type: "string",
      enum: ["interrupted", "idle", "not_found", "rejected", "failed"],
    },
    sessionId: { type: "string" },
    message: { type: "string" },
    error: { type: "string" },
  },
  required: ["status", "sessionId"],
  additionalProperties: false,
};

// InterruptAgent（2026-11-29，docs/worker-session-model.md §2 配套节）：与 ContactAgent
// 成对的打断工具——终止目标会话当前轮次、会话保留。寻址零耦合同 ContactAgent：sessionId
// 必填且唯一合法来源是此前往来获得的地址，不做"目标最新会话"回退。打断经
// AgentSessionControlPort 反向请求到 Host，v4 stop 链收口（guard/队列 held/在途请求
// 合成回复解除全部既有语义）。注册门 = agentSessionControlPort 在场（master 与 worker
// 会话同权；一次性 subagent 无端口不可见）。
const interruptAgentHandler: ToolHandler = async (input, context) => {
  const parsed = InterruptAgentInputSchema.parse(input);

  if (!context.agentSessionControlPort) {
    throw new Error(
      "InterruptAgent is only available to master and worker sessions with a host session-control channel (agentSessionControlPort missing)",
    );
  }

  // 自指守卫：工具调用中打断自己正在跑的轮次无意义（本轮就是调用方自己的前台执行，
  // 会被连带取消）；接管本会话由用户在 UI 停止键完成。
  if (parsed.sessionId === context.sessionId) {
    return {
      status: "rejected",
      sessionId: parsed.sessionId,
      message:
        "Refused: you cannot interrupt your own session from within a tool call. If you need to stop your own turn, simply end it; the user can also stop it from the UI.",
    } satisfies InterruptAgentOutput;
  }

  // 发起方显示名（打断注记文案）：worker 用名册显示名；master 用规范名（与轮终态
  // 合成回复的 contactDisplayName 同款约定）。
  const callerDisplayName =
    context.workerIdentity?.workerName ?? context.workerIdentity?.workerId ?? "the main agent (master)";

  const result = await context.agentSessionControlPort.stopSessionTurn({
    targetSessionId: parsed.sessionId,
    callerSessionId: context.sessionId,
    callerDisplayName,
    ...(parsed.reason ? { reason: parsed.reason } : {}),
    trace: resolveToolTraceContext(context),
  });

  return {
    status: result.status,
    sessionId: parsed.sessionId,
    ...(result.message ? { message: result.message } : {}),
  } satisfies InterruptAgentOutput;
};

export const interruptAgentToolEntry: ToolEntry = {
  capability: "Interrupt the current turn of another agent session (session preserved)",
  metadata: {
    shouldDefer: true,
    name: INTERRUPT_AGENT_TOOL_NAME,
    description: [
      "Interrupt the CURRENT TURN of another agent session in this project (the main agent or a worker) while it is running - for example when you realize the task you delivered via ContactAgent has gone off track and you want to correct course now instead of waiting for it to finish.",
      "",
      "## Semantics",
      "",
      "- The target session is PRESERVED: its current turn is cancelled and the agent stops, waiting for new instructions. Nothing is deleted - this is not closing or destroying the session.",
      "- Addressing is explicit: pass `sessionId` (returned by an earlier ContactAgent to this counterpart, or the `fromSessionId` in a <system-status> they sent you). There is no fallback to 'their latest session' - never guess an address.",
      "- You cannot interrupt your own session from within a tool call (rejected).",
      "- If the target session is idle (nothing running), the result is `idle` - nothing to interrupt.",
      "- Queued messages in the target session are held in place (not executed); deliver your corrected instructions with a follow-up ContactAgent after interrupting.",
      "- The interrupted agent is told who interrupted it and why (pass `reason`), so it knows to await your corrected instructions.",
    ].join("\n"),
    modelInstructions: [
      "Use InterruptAgent when a task you delivered has gone off track and immediate correction beats waiting for completion; follow up with ContactAgent (same sessionId) to deliver the corrected instructions.",
      "Do not interrupt just because the counterpart is slow - interrupting cancels its current turn's progress.",
    ],
    allowedInPlanMode: true,
    readOnly: false,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: 60_000,
    maxOutputBytes: MAX_INTERRUPT_AGENT_MODEL_BYTES,
    sideEffectScope: "session",
    riskLevel: "medium",
    needsApproval: false,
  },
  handler: interruptAgentHandler,
  formatModelContent: formatInterruptAgentModelContent,
  inputSchema: InterruptAgentInputJsonSchema,
  outputSchema: INTERRUPT_AGENT_PROVIDER_OUTPUT_SCHEMA,
  runtimeInputSchema: InterruptAgentInputSchema,
  runtimeOutputSchema: InterruptAgentOutputSchema,
  permission: {
    permission: "agent.session.interrupt",
    reason: "InterruptAgent cancels the current turn of another agent's session",
    riskLevel: "medium",
    sideEffectScope: "session",
    needsApproval: false,
    patternSources: ["toolName", "input"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: MAX_INTERRUPT_AGENT_MODEL_BYTES,
    maxModelBytes: MAX_INTERRUPT_AGENT_MODEL_BYTES,
    strategy: "truncate",
    preview: {
      maxBytes: MAX_INTERRUPT_AGENT_MODEL_BYTES,
      direction: "head",
    },
  },
  timeout: {
    defaultMs: 60_000,
    maxMs: 60_000,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "InterruptAgent was cancelled before the interruption completed",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};

function formatInterruptAgentModelContent(output: unknown): string {
  const result = InterruptAgentOutputSchema.parse(output);
  switch (result.status) {
    case "interrupted":
      return `Session ${result.sessionId}'s current turn has been interrupted (session preserved, queued messages held). Deliver your corrected instructions with ContactAgent to the same session. ${result.message ?? ""}`.trim();
    case "idle":
      return `Session ${result.sessionId} is idle - nothing was running, so nothing was interrupted. ${result.message ?? ""}`.trim();
    case "not_found":
      return `Session ${result.sessionId} was not found (deleted or invalid address). Re-contact with ContactAgent without sessionId to start a new session. ${result.message ?? ""}`.trim();
    case "rejected":
      return `Interruption was rejected. ${result.message ?? ""}`.trim();
    case "failed":
      return `Interruption failed. ${result.error ?? result.message ?? ""}`.trim();
  }
}

function resolveToolTraceContext(context: Parameters<ToolHandler>[1]): TraceContext {
  return (
    context.traceContext ?? {
      traceId: context.traceId,
      spanId: context.spanId,
      parentSpanId: context.parentSpanId,
      sessionId: context.sessionId,
      turnId: context.turnId,
    }
  );
}
