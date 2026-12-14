import { createHmac, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { receive, readAlertConfig, type Route } from "./intake.js";
import { readReport } from "./actions.js";

const secret: string = randomUUID();
const route: Route = {
  name: "alert_logs",
  organizationId: "test",
  source: "sentry",
  secret,
  endpoint: "wh_" + "a".repeat(32),
  token: "whsec_" + "b".repeat(43),
  mode: "shadow",
  chat: "oc_test",
  environment: "production",
  owners: [],
  phone: false,
  concurrency: 1,
  batchSeconds: 120,
};
function post(payload: unknown, resource = "event_alert", key = secret) {
  const body = JSON.stringify(payload);
  return receive(
    new Request("https://hub.invalid", {
      method: "POST",
      headers: {
        "sentry-hook-resource": resource,
        "sentry-hook-signature": createHmac("sha256", key).update(body).digest("hex"),
      },
      body,
    }),
    route,
  );
}
it("validates raw signatures before filtering or normalizing an external event", async () => {
  const event = {
    data: {
      event: {
        event_id: "abc",
        issue_id: "99",
        request: { data: "private" },
        tags: [
          ["service", "frontend"],
          ["environment", "production"],
        ],
        web_url: "https://example.sentry.io/issues/99/?key=private",
      },
    },
  };
  expect(await post(event, "event_alert", "incorrect")).toHaveProperty("status", 401);
  expect(await post(event, "installation")).toHaveProperty("status", 204);
  const result = await post(event);
  expect(result).toMatchObject({
    id: "event:abc",
    fingerprint: "issue:99",
    environment: "production",
    link: "https://example.sentry.io/issues/99/",
  });
  expect(JSON.stringify(result)).not.toContain("private");
  expect(await post({ data: { event: { environment: "test" } } })).toHaveProperty("status", 422);
});
it("handles metric recovery as a separate event", async () => {
  const metric = { identifier: 42, alert_rule: { name: "p95", environment: "production" } };
  expect(
    await post({ action: "resolved", data: { metric_alert: metric } }, "metric_alert"),
  ).toMatchObject({ severity: "success", id: "metric:42:resolved" });
});
it("denies arbitrary targets, mismatched mode and oversized payloads", async () => {
  const send = (body: unknown, mode = "shadow", key = secret) =>
    receive(
      new Request("https://hub.invalid", {
        method: "POST",
        body: JSON.stringify(body),
        headers: {
          Authorization: "Bearer " + key,
          "x-alert-mode": mode,
          "idempotency-key": "test",
        },
      }),
      { ...route, source: "generic" },
    );
  const payload = {
    id: "test",
    title: "test",
    environment: "production",
    severity: "error",
    summary: "summary",
    fields: [],
    occurredAt: "now",
  };
  expect(await send(payload, "shadow", "wrong")).toHaveProperty("status", 401);
  expect(await send({ ...payload, chat: "oc_other" })).toHaveProperty("status", 400);
  expect(await send(payload, "live")).toHaveProperty("status", 409);
  expect(await send("a".repeat(32769))).toHaveProperty("status", 413);
});
it("rejects duplicate destinations and phone escalation without explicit live permission", () => {
  const config = { appId: "cli_a", appSecret: "test" };
  expect(readAlertConfig(undefined)).toBeUndefined();
  for (const routes of [
    [route, route],
    [{ ...route, phone: true, owners: ["ou_a"] }],
    [{ ...route, mode: "live", phone: true }],
  ]) {
    expect(() => readAlertConfig(JSON.stringify({ ...config, routes }))).toThrow(
      "Invalid PASEO_HUB_ALERTS",
    );
  }
});
it("does not page on contradictory, untrusted or incomplete output", () => {
  const report =
    "### P0 urgent\n- 影响：登录不可用\n- 原因：待定位\n- 处理：检查服务\n- 恢复：恢复后重试\n- 依据：失败数 12\n- 待确认：影响范围\n```json\n" +
    JSON.stringify({ level: "P0", notify: "phone", handle_within: "now", environment: "prod" }) +
    "\n```";
  expect(readReport({ report }, "production")).toMatchObject({ level: "P0" });
  expect(readReport({ report }, "test")).toBeUndefined();
  for (const unsafe of [
    report.replace("P0", "P2"),
    "prefix <at id=all>" + report,
    "Bearer example " + report,
    report.replace("now", "today"),
    "P0",
  ]) {
    expect(readReport({ report: unsafe }, "prod")).toBeUndefined();
  }
});
