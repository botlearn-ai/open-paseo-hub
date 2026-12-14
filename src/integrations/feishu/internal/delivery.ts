import { z } from "zod";

type Call = (path: string, method: "GET" | "POST" | "PATCH", body?: unknown) => Promise<unknown>;
const message = z.object({ message_id: z.string().min(1) });
const listing = z.object({
  items: z.array(
    z.object({
      message_id: z.string(),
      thread_id: z.string().optional(),
      deleted: z.boolean().optional(),
      sender: z.object({ sender_type: z.string() }).optional(),
    }),
  ),
  has_more: z.boolean().optional(),
  page_token: z.string().optional(),
});

// Only the server-side alert processor gets these operations. No new agent tools.
export function createDelivery(call: Call) {
  const root = "/open-apis/im/v1/messages";
  const path = (id: string) => root + "/" + encodeURIComponent(id);
  return {
    async sendCard(chat: string, card: unknown, key: string) {
      const data = await call(root + "?receive_id_type=chat_id", "POST", {
        receive_id: chat,
        msg_type: "interactive",
        content: JSON.stringify(card),
        uuid: key,
      });
      return message.parse(data).message_id;
    },
    async replyInThread(parent: string, text: string, owners: string[], key: string) {
      const content = {
        zh_cn: {
          content: [[...owners.map((user_id) => ({ tag: "at", user_id })), { tag: "text", text }]],
        },
      };
      const data = await call(path(parent) + "/reply", "POST", {
        msg_type: "post",
        reply_in_thread: true,
        content: JSON.stringify(content),
        uuid: key,
      });
      return message.parse(data).message_id;
    },
    async acknowledged(parent: string) {
      const { items } = listing.parse(await call(path(parent), "GET"));
      const thread = items.find((m) => m.message_id === parent && !m.deleted)?.thread_id;
      if (!thread) throw new Error("thread unavailable");
      const query = new URLSearchParams({
        container_id_type: "thread",
        container_id: thread,
        page_size: "50",
      });
      for (let page = 0; page < 5; page++) {
        const result = listing.parse(await call(root + "?" + query.toString(), "GET"));
        if (result.items.some((item) => !item.deleted && item.sender?.sender_type === "user"))
          return true;
        if (result.has_more === false) return false;
        if (!result.page_token) break;
        query.set("page_token", result.page_token);
      }
      throw new Error("incomplete thread");
    },
    async phone(reply: string, user: string) {
      const data = await call(path(reply) + "/urgent_phone?user_id_type=open_id", "PATCH", {
        user_id_list: [user],
      });
      const { invalid_user_id_list: invalid } = z
        .object({ invalid_user_id_list: z.array(z.string()).optional() })
        .parse(data);
      if (invalid?.length) throw new Error("invalid recipient");
    },
  };
}
export type FeishuDelivery = ReturnType<typeof createDelivery>;
