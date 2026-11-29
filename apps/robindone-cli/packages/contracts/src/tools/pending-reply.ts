import { z } from "zod";
import { toToolJsonSchema } from "./json-schema.js";

// ============================================================
// ResolvePendingReply Tool - settle outstanding pending-reply records
// ============================================================
// 2026-11-29 定稿（specs/pending-reply-queue.md）：待回复队列（回复义务台账）的显式
// 销账出口。补答主路径是 ContactAgent（定向投递自动销账）；本工具用于「决定不回」
// （decision=declined）与「已通过其他途径处理完毕」的簿记收尾。只可操作本会话名下的
// 记录（handler 按调用者会话过滤，机制层事实不采信模型传值）。

export const RESOLVE_PENDING_REPLY_TOOL_NAME = "ResolvePendingReply";

export const RESOLVE_PENDING_REPLY_MAX_REASON_CHARS = 500;

export const ResolvePendingReplyInputSchema = z
  .object({
    decision: z
      .enum(["resolved", "declined"])
      .describe(
        "resolved = the reply was delivered or the matter is handled; declined = you decided no reply is warranted (give a short reason).",
      ),
    recordId: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe("The pending-reply record id (pr-...) from the system reminder or context section."),
    all: z
      .boolean()
      .optional()
      .describe("Settle ALL pending records of this session toward any requester."),
    reason: z
      .string()
      .max(RESOLVE_PENDING_REPLY_MAX_REASON_CHARS)
      .optional()
      .describe("Short reason, recorded for audit (recommended for declined)."),
  })
  .strict()
  .superRefine((input, ctx) => {
    const hasRecordId = typeof input.recordId === "string" && input.recordId.length > 0;
    const hasAll = input.all === true;
    if (hasRecordId === hasAll) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Pass exactly one of recordId or all.",
        path: hasAll ? ["all"] : ["recordId"],
      });
    }
  });

export type ResolvePendingReplyInput = z.infer<typeof ResolvePendingReplyInputSchema>;

export const ResolvePendingReplyInputJsonSchema = toToolJsonSchema(ResolvePendingReplyInputSchema);

export const ResolvePendingReplyOutputSchema = z
  .object({
    status: z.enum(["ok", "not_found"]),
    settledRecordIds: z.array(z.string()),
    /** 操作后本会话剩余 pending 记录数（0 = 义务清空）。 */
    remaining: z.number().int().min(0),
    message: z.string().optional(),
  })
  .strict();

export type ResolvePendingReplyOutput = z.infer<typeof ResolvePendingReplyOutputSchema>;

export const ResolvePendingReplyOutputJsonSchema = toToolJsonSchema(ResolvePendingReplyOutputSchema);
