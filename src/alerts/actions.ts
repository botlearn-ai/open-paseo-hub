import { z } from "zod";
import type { Alert } from "./intake.js";

const colors = { error: "red", warning: "orange", info: "blue", success: "green" };
const plain = (content: string) => ({ tag: "plain_text", content });

export function card(event: Alert) {
  const fields = [
    { label: "环境", value: event.environment },
    { label: "时间", value: event.occurredAt },
    ...event.fields,
    { label: "通知编号", value: event.id },
  ];
  return {
    schema: "2.0",
    header: { template: colors[event.severity], title: plain(event.title) },
    body: {
      direction: "vertical",
      elements: [
        ...fields.map((f) => ({ tag: "div", text: plain(f.label + " · " + (f.value || "—")) })),
        ...(event.summary ? [{ tag: "div", text: plain(event.summary) }] : []),
        ...event.images.map((img_key) => ({
          tag: "img",
          img_key,
          alt: plain("附件"),
          preview: true,
        })),
        ...(event.footer ? [{ tag: "div", text: plain(event.footer) }] : []),
        ...(event.link
          ? [
              {
                tag: "button",
                text: plain("查看详情"),
                behaviors: [{ type: "open_url", default_url: event.link }],
              },
            ]
          : []),
      ],
    },
  };
}

const summary = z.object({
  level: z.enum(["P0", "P1", "P2", "P3"]),
  environment: z.string(),
  notify: z.enum(["phone", "mention_owner"]),
  handle_within: z.enum(["now", "today", "this_week", "none"]),
});
const urgency = { P0: "now", P1: "today", P2: "this_week", P3: "none" };

function validBody(text: string, level: string) {
  const [title, ...lines] = text.split(/\r?\n/u);
  const labels = ["影响", "原因", "处理", "恢复", "依据", "待确认"];
  return (
    title?.match(/^### [^\n]*?\b(P[0-3])\b/u)?.[1] === level &&
    lines.length === labels.length &&
    labels.every(
      (label, i) =>
        lines[i]?.startsWith("- " + label + "：") &&
        lines[i].slice(label.length + 3).trim().length > 0,
    )
  );
}

export function readReport(output: unknown, environment: string) {
  const parsed = z.object({ report: z.string().max(8000) }).safeParse(output);
  if (!parsed.success) return undefined;
  const match = /^([\s\S]+?)\n```json\s*([\s\S]+?)\s*```\s*$/u.exec(parsed.data.report);
  if (!match) return undefined;
  try {
    const meta = summary.parse(JSON.parse(match[2]!));
    const prod = environment === "production" || environment === "prod";
    const text = match[1]!.trim();
    if (
      meta.environment !== (prod ? "prod" : environment) ||
      (!prod && ["P0", "P1"].includes(meta.level)) ||
      meta.notify !== (meta.level === "P0" ? "phone" : "mention_owner") ||
      meta.handle_within !== urgency[meta.level] ||
      !validBody(text, meta.level) ||
      text.includes("```") ||
      text.length > 3000 ||
      /<at\b|https?:\/\/\S*\?|\bBearer\s+|\b1[3-9]\d{9}\b|[\w.+-]+@[\w.-]+\.[a-z]+/iu.test(text)
    )
      return undefined;
    return { text, level: meta.level };
  } catch {
    return undefined;
  }
}
