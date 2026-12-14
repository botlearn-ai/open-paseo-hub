import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { readBoundedRequestBody } from "../http/request-body.js";

const routeSchema = z
  .object({
    name: z.string().regex(/^alert_[a-z0-9_-]{1,48}$/u),
    source: z.enum(["generic", "sentry"]),
    secret: z.string().regex(/^[!-~]{24,256}$/u),
    organizationId: z.string().min(1),
    endpoint: z.string().regex(/^wh_[\w-]{32}$/u),
    token: z.string().regex(/^whsec_[\w-]{43}$/u),
    mode: z.enum(["shadow", "live"]),
    environment: z.string().regex(/^[\w-]{1,32}$/u),
    chat: z.string().regex(/^oc_[a-zA-Z0-9]+$/u),
    owners: z
      .array(z.string().regex(/^ou_[a-zA-Z0-9]+$/u))
      .max(10)
      .default([]),
    followupTrigger: z.string().min(1).max(128).optional(),
    phone: z.boolean().default(false),
    concurrency: z.number().int().min(1).max(16).default(1),
    batchSeconds: z.number().int().min(0).max(300).default(120),
  })
  .strict();
export type Route = z.infer<typeof routeSchema>;

export function readAlertConfig(value: string | undefined) {
  if (!value) return undefined;
  try {
    const config = z
      .object({
        appId: z.string().regex(/^cli_[a-zA-Z0-9]+$/u),
        appSecret: z.string().min(1),
        routes: z.array(routeSchema).min(1).max(32),
      })
      .strict()
      .parse(JSON.parse(value));
    const { routes } = config;
    if (
      new Set(routes.map((r) => r.name)).size !== routes.length ||
      new Set(routes.map((r) => r.secret)).size !== routes.length ||
      routes.some(
        (r) =>
          new Set(r.owners).size !== r.owners.length ||
          (r.phone &&
            (!r.owners.length ||
              !["production", "prod"].includes(r.environment) ||
              r.mode !== "live")),
      )
    )
      throw new Error();
    return config;
  } catch {
    throw new Error("Invalid PASEO_HUB_ALERTS configuration");
  }
}
export type Config = NonNullable<ReturnType<typeof readAlertConfig>>;

export function digest(s: string) {
  return createHash("sha256").update(s).digest("hex");
}
// Changing a destination or the escalation roster must never redirect old work.
export function policyKey(appId: string, route: Route) {
  const { organizationId, endpoint, source, environment, mode, chat, owners, phone } = route;
  return digest(
    JSON.stringify({
      appId,
      organizationId,
      endpoint,
      source,
      environment,
      mode,
      chat,
      owners,
      phone,
    }),
  );
}

const alertSchema = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9:_-]{1,180}$/u),
    environment: z.string().min(1).max(32),
    title: z.string().min(1).max(160),
    severity: z.enum(["info", "warning", "error", "success"]),
    occurredAt: z.string().max(64),
    summary: z.string().max(1200),
    fields: z
      .array(z.object({ label: z.string().min(1).max(64), value: z.string().max(320) }).strict())
      .max(12),
    fingerprint: z.string().min(1).max(180).optional(),
    link: z
      .string()
      .url()
      .max(2048)
      .refine((s) => {
        const url = new URL(s);
        return (
          url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash
        );
      })
      .optional(),
    images: z
      .array(z.string().regex(/^img_[\w-]{1,200}$/u))
      .max(3)
      .default([]),
    footer: z.string().max(1200).default(""),
  })
  .strict();
export type Alert = z.infer<typeof alertSchema>;

const scalar = z.union([z.string(), z.number()]).transform(String);
const sentry = z.object({
  action: z.string().optional(),
  data: z.object({
    event: z
      .object({
        event_id: scalar.optional(),
        id: scalar.optional(),
        issue_id: scalar.optional(),
        title: z.string().optional(),
        level: z.string().optional(),
        environment: z.string().optional(),
        tags: z.unknown().optional(),
        datetime: scalar.optional(),
        timestamp: scalar.optional(),
        web_url: z.string().optional(),
        project: scalar.optional(),
      })
      .optional(),
    metric_alert: z
      .object({
        id: scalar.optional(),
        identifier: scalar.optional(),
        title: z.string().optional(),
        date_started: scalar.optional(),
        date_closed: scalar.nullish(),
        alert_rule: z
          .object({ name: z.string().optional(), environment: z.string().nullish() })
          .optional(),
      })
      .optional(),
  }),
});

function tag(tags: unknown, key: string) {
  if (Array.isArray(tags)) {
    for (const entry of tags) {
      const item: unknown = entry;
      if (!item || typeof item !== "object") continue;
      const pair: unknown[] = Array.isArray(item)
        ? item
        : [Reflect.get(item, "key"), Reflect.get(item, "value")];
      if (pair[0] === key && typeof pair[1] === "string") return pair[1];
    }
  } else if (tags && typeof tags === "object") {
    const v: unknown = Reflect.get(tags, key);
    if (typeof v === "string") return v;
  }
  return undefined;
}

// Allow-list delivery facts. Never persist raw Sentry events, exception text, users or request data.
function normalizeSentry(body: unknown, resource: string, rawId: string): Alert {
  const { action, data } = sentry.parse(body);
  const e = data.event;
  if (resource === "event_alert" && e) {
    return sentryEvent(e, rawId);
  }
  const m = data.metric_alert;
  if (resource !== "metric_alert" || !m) throw new Error("missing event");
  const id = m.id ?? m.identifier ?? rawId;
  return alertSchema.parse({
    id: "metric:" + id + ":" + (action ?? rawId),
    environment: m.alert_rule?.environment,
    title: (m.alert_rule?.name ?? m.title ?? "Sentry 指标告警").slice(0, 120),
    occurredAt: m.date_closed ?? m.date_started ?? "",
    severity: action === "resolved" ? "success" : "warning",
    fields: [{ label: "Sentry metric", value: id }],
    summary: action ?? "",
  });
}

export async function receive(request: Request, route: Route): Promise<Alert | Response> {
  const reject = () => new Response(null, { status: 401 });
  if (
    route.source === "generic" &&
    !timingSafeEqual(
      Buffer.from(digest(request.headers.get("authorization") ?? "")),
      Buffer.from(digest("Bearer " + route.secret)),
    )
  )
    return reject();
  const bytes = await readBoundedRequestBody(request, route.source === "sentry" ? 1048576 : 32768);
  if (bytes instanceof Response) return bytes;
  const resource = request.headers.get("sentry-hook-resource") ?? "";
  if (route.source === "sentry") {
    const signature = request.headers.get("sentry-hook-signature") ?? "";
    if (
      !/^[\da-f]{64}$/iu.test(signature) ||
      !timingSafeEqual(
        Buffer.from(signature, "hex"),
        createHmac("sha256", route.secret).update(bytes).digest(),
      )
    )
      return reject();
    if (!["event_alert", "metric_alert"].includes(resource))
      return new Response(null, { status: 204 });
  }
  try {
    const raw = new TextDecoder("utf8", { fatal: true }).decode(bytes);
    const body: unknown = JSON.parse(raw);
    const event =
      route.source === "sentry"
        ? normalizeSentry(body, resource, digest(raw))
        : alertSchema.parse(body);
    if (event.environment !== route.environment || JSON.stringify(event).includes("\\u0000"))
      return new Response(null, { status: 422 });
    if (
      route.source === "generic" &&
      (request.headers.get("idempotency-key") !== event.id ||
        request.headers.get("x-alert-mode") !== route.mode)
    )
      return new Response(null, { status: 409 });
    return event;
  } catch {
    return new Response(null, { status: 400 });
  }
}

type SentryEvent = NonNullable<z.infer<typeof sentry>["data"]["event"]>;
function eventLink(e: SentryEvent) {
  let link: string | undefined;
  if (e.web_url) {
    try {
      const u = new URL(e.web_url);
      if (u.protocol === "https:" && /(^|\.)sentry\.io$/u.test(u.hostname))
        link = u.origin + u.pathname;
    } catch {
      /* Link is optional. */
    }
  }
  return link;
}
function sentryEvent(e: SentryEvent, rawId: string) {
  const link = eventLink(e);
  const issue = e.issue_id ?? link?.match(/\/issues\/(\d+)/u)?.[1];
  const id = e.event_id ?? e.id ?? rawId;
  const fields = [{ label: "Sentry event", value: id }];
  if (issue) fields.push({ label: "Sentry issue", value: issue });
  for (const key of [
    "service",
    "trace_id",
    "agent_run_id",
    "course_run_id",
    "error_code",
    "error_kind",
    "failure_error_code",
    "stage",
    "operation",
    "status_code",
  ]) {
    const v = tag(e.tags, key);
    if (v && /^[\w.:-]{1,160}$/u.test(v)) fields.push({ label: key, value: v });
  }
  const subject = fields
    .filter((f) => ["service", "operation", "failure_error_code", "error_kind"].includes(f.label))
    .map((f) => f.value)
    .join(" ");
  return alertSchema.parse({
    id: "event:" + id,
    environment: tag(e.tags, "environment") ?? e.environment,
    title: ("Sentry 异常 " + (issue ?? id) + " " + subject).trim().slice(0, 160),
    occurredAt: e.datetime ?? e.timestamp ?? "",
    severity: e.level === "warning" ? "warning" : "error",
    fields,
    link,
    summary: "根据事件编号查询异常与生产影响。",
    fingerprint: issue ? "issue:" + issue : undefined,
  });
}
