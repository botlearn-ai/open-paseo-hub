import { expect, it, vi } from "vitest";
import { createFeishuClient } from "./index.js";

it("sends cards, replies in the original topic with literal text, and reads acknowledgement pages", async () => {
  const payloads = [
    { code: 0, tenant_access_token: "fixture", expire: 7200 },
    { code: 0, data: { message_id: "om_card" } },
    { code: 0, data: { message_id: "om_reply" } },
    { code: 0, data: { items: [{ message_id: "om_card", thread_id: "omt_thread" }] } },
    {
      code: 0,
      data: {
        has_more: true,
        page_token: "page2",
        items: [{ message_id: "om_reply", sender: { sender_type: "app" } }],
      },
    },
    {
      code: 0,
      data: {
        has_more: false,
        items: [{ message_id: "om_user", sender: { sender_type: "user" } }],
      },
    },
    { code: 0, data: { invalid_user_id_list: ["ou_unknown"] } },
  ];
  const requests: Request[] = [];
  const fetchImpl: typeof fetch = async (resource, init) => {
    requests.push(new Request(resource, init));
    return Response.json(payloads.shift());
  };
  const client = createFeishuClient(
    { domain: "feishu", appId: "cli_test", appSecret: "fixture" },
    { fetch: fetchImpl },
  );
  const parent = await client.sendCard("oc_group", { schema: "2.0" }, "id-card");
  const reply = await client.replyInThread(parent, "<at id=all>", ["ou_owner"], "id-reply");
  expect(await client.acknowledged(parent)).toBe(true);
  await expect(client.phone(reply, "ou_unknown")).rejects.toThrow("invalid recipient");
  expect(requests).toHaveLength(7);
  expect(await requests[1]!.json()).toMatchObject({
    receive_id: "oc_group",
    uuid: "id-card",
    msg_type: "interactive",
  });
  expect(requests[2]!.url).toContain("/om_card/reply");
  expect(await requests[2]!.json()).toMatchObject({
    reply_in_thread: true,
    uuid: "id-reply",
    content: JSON.stringify({
      zh_cn: {
        content: [
          [
            { tag: "at", user_id: "ou_owner" },
            { tag: "text", text: "<at id=all>" },
          ],
        ],
      },
    }),
  });
  expect(requests[5]!.url).toContain("page_token=page2");
  expect(requests[6]!.method).toBe("PATCH");
  expect(requests[6]!.url).toContain("/om_reply/urgent_phone");
});
it("never treats an unreadable topic as unclaimed", async () => {
  const fetchImpl = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ code: 0, tenant_access_token: "fixture" }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { items: [] } }));
  const client = createFeishuClient(
    { domain: "feishu", appId: "cli_test", appSecret: "fixture" },
    { fetch: fetchImpl },
  );
  await expect(client.acknowledged("om_parent")).rejects.toThrow("thread unavailable");
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});
