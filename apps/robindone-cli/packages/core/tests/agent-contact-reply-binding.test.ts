// 一问一答绑定结算（2026-11-29 方案 B，docs/worker-session-model.md §2 + 回复绑定节）：
// 旧"按接收方结算全部在途"语义把排队未消费请求也被先完成轮次的输出抢答（同一回复
// 注入两次，2026-11-29 实测）。定向方法（resolveReceiverRepliesForRequests /
// resolveReceiverSyntheticForRequests）只结算本轮实际消费的 requestId；排队请求保持
// 存活，由真正处理它的轮次应答。失败/取消的合成解约同规则（欠回复台账只对真欠的
// 生成记录）；用户接管与会话关闭维持全量解约，不在此文件覆盖。
import { describe, expect, it } from "vitest";
import { AgentContactRegistry, createContactRequestId } from "../src/subagent/agent-contact.js";

function workerSide(agentId: string, sessionId = `sess_${agentId}`) {
  return {
    kind: "worker" as const,
    agentId,
    sessionId,
    agentType: "wkr-abc12345",
    displayName: "测试",
  };
}

function registerPending(
  contacts: AgentContactRegistry,
  requestId: string,
  receiver = workerSide("agent_wkr_1", "sess_wkr_1"),
) {
  contacts.register({
    requestId,
    sender: {
      kind: "master",
      agentId: "sess_master",
      sessionId: "sess_master",
      agentType: "master",
      displayName: "master",
    },
    receiver,
  });
}

describe("一问一答绑定结算（requestId 定向）", () => {
  it("定向回复只结算本轮消费的请求，排队未消费的保持存活", async () => {
    const contacts = new AgentContactRegistry();
    const consumedId = createContactRequestId();
    const queuedId = createContactRequestId();
    registerPending(contacts, consumedId);
    registerPending(contacts, queuedId);
    const injected: string[] = [];
    contacts.addUnwaitedReplySubscriber((entry, reply) => {
      injected.push(entry.requestId);
      void reply;
      return true;
    });

    const settled = contacts.resolveReceiverRepliesForRequests({
      receiverSessionId: "sess_wkr_1",
      requestIds: [consumedId],
      reply: { text: "turn 1 output", sourceSessionId: "sess_wkr_1" },
    });
    expect(settled).toBe(1);
    expect(injected).toEqual([consumedId]);
    // 排队未消费的请求保持存活：仍可等待、可被后续轮定向结算。
    await expect(contacts.wait(queuedId, 20)).resolves.toMatchObject({ status: "timeout" });
    const later = contacts.resolveReceiverRepliesForRequests({
      receiverSessionId: "sess_wkr_1",
      requestIds: [queuedId],
      reply: { text: "turn 2 output", sourceSessionId: "sess_wkr_1" },
    });
    expect(later).toBe(1);
    expect(injected).toEqual([consumedId, queuedId]);
  });

  it("空 requestIds（本轮未消费任何 Contact 请求）不结算任何条目", async () => {
    const contacts = new AgentContactRegistry();
    const requestId = createContactRequestId();
    registerPending(contacts, requestId);
    const settled = contacts.resolveReceiverRepliesForRequests({
      receiverSessionId: "sess_wkr_1",
      requestIds: [],
      reply: { text: "no contact input this turn" },
    });
    expect(settled).toBe(0);
    await expect(contacts.wait(requestId, 20)).resolves.toMatchObject({ status: "timeout" });
  });

  it("失败/取消的定向合成解约只释放已消费请求，排队请求存活可被后续轮答复", async () => {
    const contacts = new AgentContactRegistry();
    const consumedId = createContactRequestId();
    const queuedId = createContactRequestId();
    registerPending(contacts, consumedId);
    registerPending(contacts, queuedId);

    const released = contacts.resolveReceiverSyntheticForRequests({
      receiverSessionId: "sess_wkr_1",
      requestIds: [consumedId],
      synthetic: { text: "turn failed", receiverDisplayName: "测试", reason: "turn_failed" },
    });
    expect(released).toBe(1);
    // 已解约条目的重复解除按幂等落空；排队请求未被波及（仍存活）。
    const again = contacts.resolveReceiverSyntheticForRequests({
      receiverSessionId: "sess_wkr_1",
      requestIds: [consumedId],
      synthetic: { text: "again", receiverDisplayName: "测试", reason: "turn_failed" },
    });
    expect(again).toBe(0);
    // 已合成解约的条目再 wait 按 already_settled 收口（2026-11-23 C4 语义）。
    await expect(contacts.wait(consumedId, 100)).resolves.toMatchObject({
      status: "unknown_request",
    });
    // 存活的排队请求仍能被后续轮的正常回复结算。
    const later = contacts.resolveReceiverRepliesForRequests({
      receiverSessionId: "sess_wkr_1",
      requestIds: [queuedId],
      reply: { text: "turn 2 output" },
    });
    expect(later).toBe(1);
  });
});
