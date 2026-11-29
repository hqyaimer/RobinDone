import { z } from "zod";
import { toToolJsonSchema } from "./json-schema.js";

// ============================================================
// InterruptAgent Tool - interrupt the current turn of an agent session
// ============================================================
// 2026-11-29 定稿（docs/worker-session-model.md §2 配套节）：与 ContactAgent 成对的
// 打断工具——投递任务后发现方向跑偏，可及时终止对方当前轮次并重新下达指令，而不是
// 等它跑完。语义 = 打断当前轮、会话保留（目标 agent 停下等待新指令）。寻址零耦合
// 与 ContactAgent 同款：sessionId 必填，唯一合法来源是上次 ContactAgent 输出回填的
// 地址或收到的 <system-status>.fromSessionId，不做"目标最新会话"回退。注册门 =
// agentContactPort 在场（master 与 worker 会话同权；一次性 subagent 无端口不可见）。

export const INTERRUPT_AGENT_TOOL_NAME = "InterruptAgent";
export const INTERRUPT_AGENT_MAX_REASON_CHARS = 500;

export const InterruptAgentInputSchema = z
  .object({
    sessionId: z
      .string()
      .min(1)
      .describe(
        "Session id of the conversation to interrupt: the sessionId an earlier ContactAgent to this counterpart returned, or the fromSessionId in the <system-status> of a message they sent you. Never guess - there is no fallback to 'their latest session'.",
      ),
    reason: z
      .string()
      .max(INTERRUPT_AGENT_MAX_REASON_CHARS)
      .optional()
      .describe(
        "Optional short reason delivered to the interrupted agent so it knows why it was stopped and to await your corrected instructions.",
      ),
  })
  .strict();

export type InterruptAgentInput = z.infer<typeof InterruptAgentInputSchema>;

export const InterruptAgentInputJsonSchema = toToolJsonSchema(InterruptAgentInputSchema);

export const InterruptAgentOutputSchema = z
  .object({
    /**
     * interrupted：目标会话当前轮已终止（会话保留、队列原位 held）；idle：目标空闲，
     * 无在跑轮次（无需打断）；not_found：sessionId 无效或会话不存在；rejected：守卫
     * 拒绝（自指目标/停止目标已变更等，可稍后重试）；failed：通道不可达。
     */
    status: z.enum(["interrupted", "idle", "not_found", "rejected", "failed"]),
    sessionId: z.string(),
    message: z.string().optional(),
    error: z.string().optional(),
  })
  .strict();

export type InterruptAgentOutput = z.infer<typeof InterruptAgentOutputSchema>;

export const InterruptAgentOutputJsonSchema = toToolJsonSchema(InterruptAgentOutputSchema);
