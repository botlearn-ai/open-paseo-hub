import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { setup } from "../triggers/webhook/test-setup.js";
import { webhookYaml } from "../triggers/webhook/test-fixture.js";
import { createAlerts } from "./index.js";
import type { State } from "./store.js";

let fixture: Awaited<ReturnType<typeof setup>>;
let token: string;
let endpoint: string;
const triageYaml =
  webhookYaml.replace("full-access", "read-only") +
  `  continuation: { mode: new }
  output:
    schema:
      type: object
      required: [report]
      properties:
        report: { type: string }
`;
beforeAll(async () => {
  fixture = await setup();
  const saved = await fixture.store.save({ yaml: triageYaml, userId: null });
  token = saved.initialWebhookSecret!;
  endpoint = (await fixture.database.webhooks.list("webhook-org"))[0]!.endpointId;
}, 120000);
afterAll(async () => {
  await fixture?.close();
}, 120000);

function example(mode = "live") {
  const { runtime, locks, database, entitlements } = fixture;
  const name = "alert_" + randomUUID();
  let time = Date.now();
  const secret = randomUUID();
  const route = {
    name,
    followupTrigger: "ask",
    token,
    endpoint,
    organizationId: "webhook-org",
    mode,
    source: "generic",
    environment: "prod",
    chat: "oc_test",
    owners: ["ou_first", "ou_next"],
    phone: mode === "live",
    secret,
  };
  const delivery = {
    sendCard: vi.fn(async () => "om_original"),
    replyInThread: vi.fn(async () => "om_reply"),
    acknowledged: vi.fn(async () => false),
    phone: vi.fn(async () => {}),
  };
  const worker = () =>
    createAlerts(JSON.stringify({ appId: "cli_test", appSecret: "fixture", routes: [route] }), {
      runtime,
      locks,
      database,
      entitlements,
      delivery,
      now: () => new Date(time),
    })!;
  const post = (id: string, fingerprint?: string, title = "test", severity = "error") =>
    worker().handle(
      new Request("https://hub.invalid", {
        method: "POST",
        headers: {
          "x-alert-mode": mode,
          authorization: "Bearer " + secret,
          "idempotency-key": id,
        },
        body: JSON.stringify({
          id,
          title,
          fingerprint,
          environment: "prod",
          severity,
          summary: "check",
          fields: [],
          occurredAt: "2026-01-01T00:00:00Z",
        }),
      }),
      name,
    );
  const state = async (id: string) =>
    (
      await runtime.query<{ state: State }>(
        "select state from alert_events where route=$1 and event_id=$2",
        [name, id],
      )
    ).rows[0]!.state;
  async function complete(id: string, level = "P0") {
    const { run } = await state(id);
    expect(run).toBeTruthy();
    const summary = {
      level,
      environment: "prod",
      notify: level === "P0" ? "phone" : "mention_owner",
      handle_within: level === "P0" ? "now" : "today",
    };
    const output = {
      report:
        "### " +
        level +
        " 结论\n- 影响：登录不可用\n- 原因：待定位\n- 处理：检查服务\n- 恢复：恢复后重试\n- 依据：失败数 12\n- 待确认：影响范围\n```json\n" +
        JSON.stringify(summary) +
        "\n```",
    };
    await runtime.query(
      "update workflow_step_runs set status='succeeded',output=$2 where trigger_run_id=$1",
      [run, output],
    );
    await runtime.query(
      "update trigger_runs set status='succeeded',completed_at=now() where id=$1",
      [run],
    );
    time += 6000;
    await worker().tick();
  }
  return {
    worker,
    delivery,
    state,
    post,
    complete,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

it("separates alert readiness from process liveness and detects a stalled worker", async () => {
  const { worker, advance } = example();
  const instance = worker();
  expect(instance.healthy()).toBe(false);
  await instance.tick();
  expect(instance.healthy()).toBe(true);
  advance(90001);
  expect(instance.healthy()).toBe(false);
});

it("persists once, coalesces, caps concurrent runs and resumes replies after restart", async () => {
  const { worker, delivery, state, post, complete, advance } = example();
  const responses = await Promise.all([post("a", "group"), post("a", "group")]);
  expect(responses.map((r) => r.status)).toEqual([202, 202]);
  expect(await responses[0].json()).toEqual(await responses[1].json());
  expect((await post("a", "group", "different")).status).toBe(409);
  await post("b", "group");
  await worker().tick();
  expect(delivery.sendCard).toHaveBeenCalledTimes(1);
  expect((await state("b")).stage).toBe("merged");
  advance(120001);
  await Promise.all([worker().tick(), worker().tick()]);
  expect(await state("a")).toMatchObject({ stage: "waiting", count: 2 });
  await post("c");
  await worker().tick();
  expect((await state("c")).stage).toBe("queued");
  await complete("a", "P1");
  expect(delivery.replyInThread).toHaveBeenCalledWith(
    "om_original",
    expect.stringContaining("P1"),
    ["ou_first", "ou_next"],
    expect.any(String),
  );
  expect((await state("c")).stage).toBe("waiting");
  expect(delivery.phone).not.toHaveBeenCalled();
});
it("prevents calls after acknowledgment and spaces escalation by five minutes", async () => {
  const { worker, delivery, post, complete, advance, state } = example();
  await post("first");
  await worker().tick();
  await complete("first");
  expect(delivery.phone).toHaveBeenCalledWith("om_reply", "ou_first");
  advance(299999);
  await worker().tick();
  expect(delivery.phone).toHaveBeenCalledTimes(1);
  advance(1);
  delivery.acknowledged.mockResolvedValue(true);
  await worker().tick();
  expect(delivery.phone).toHaveBeenCalledTimes(1);
  expect((await state("first")).acknowledged).toBe(true);
});
it("isolates uncertain delivery and never replays the call", async () => {
  const { worker, delivery, post, complete, advance, state } = example();
  delivery.phone.mockRejectedValue(new Error("unknown"));
  await post("uncertain");
  await worker().tick();
  await complete("uncertain");
  advance(600000);
  await worker().tick();
  expect(delivery.phone).toHaveBeenCalledTimes(1);
  expect((await state("uncertain")).stage).toBe("manual");
});
it("runs shadow analysis without notification authority", async () => {
  const { worker, delivery, post, complete, state } = example("shadow");
  await post("shadow");
  await worker().tick();
  await complete("shadow");
  expect((await state("shadow")).stage).toBe("complete");
  expect(delivery.sendCard).not.toHaveBeenCalled();
  expect(delivery.replyInThread).not.toHaveBeenCalled();
  expect(delivery.phone).not.toHaveBeenCalled();
});
it("limits followup to the same organization, configured trigger, chat and root message", async () => {
  const { worker, post, complete } = example();
  await post("question");
  await worker().tick();
  await complete("question", "P1");
  const context = (org: string, trigger: string, chat: string, id: string) =>
    worker().threadContext(org, trigger, chat, id);
  expect(await context("webhook-org", "ask", "oc_test", "om_original")).toContain("P1");
  expect(await context("another", "ask", "oc_test", "om_original")).toBeUndefined();
  expect(await context("webhook-org", "other", "oc_test", "om_original")).toBeUndefined();
  expect(await context("webhook-org", "ask", "oc_other", "om_original")).toBeUndefined();
  expect(await context("webhook-org", "ask", "oc_test", "om_reply")).toBeUndefined();
});
it("recovers card retries and goes to the next owner only after the interval", async () => {
  const { worker, delivery, post, advance, complete } = example();
  delivery.sendCard.mockRejectedValueOnce(new Error("temporary failure"));
  await post("retry");
  await worker().tick();
  advance(5000);
  await worker().tick();
  expect(delivery.sendCard).toHaveBeenCalledTimes(2);
  expect(delivery.sendCard.mock.calls[0]).toEqual(delivery.sendCard.mock.calls[1]);
  await complete("retry");
  advance(300000);
  await worker().tick();
  expect(delivery.phone).toHaveBeenNthCalledWith(2, "om_reply", "ou_next");
});

it("recovers a lost analysis acceptance without creating another Hub run", async () => {
  const { post, worker, state, advance } = example();
  await post("lost_ack");
  await worker().tick();
  const { runtime } = fixture;
  const { run } = await state("lost_ack");
  expect(run).toBeTruthy();
  // Simulate rollback of only the local checkpoint after the webhook transaction committed.
  await runtime.query(
    "update alert_events set state=(state-'run'::text)||jsonb_build_object('stage','dispatch'),lease=gen_random_uuid(),lease_until=now()-interval '1 minute' where state->>'run'=$1",
    [run],
  );
  advance(6000);
  await worker().tick();
  expect(await state("lost_ack")).toMatchObject({ stage: "waiting", run });
});

it("never replays an interrupted phone request after the lease expires", async () => {
  const { post, worker, state, advance, delivery } = example();
  await post("interrupted");
  await worker().tick();
  const { run } = await state("interrupted");
  await fixture.runtime.query(
    "update alert_events set state=state||jsonb_build_object('stage','calling','rung',0),lease=gen_random_uuid(),lease_until=now()-interval '1 minute' where state->>'run'=$1",
    [run],
  );
  advance(6000);
  await worker().tick();
  expect((await state("interrupted")).stage).toBe("manual");
  expect(delivery.phone).not.toHaveBeenCalled();
});

it("reports an analysis failure in the source thread without calling anyone", async () => {
  const { post, worker, state, advance, delivery } = example();
  await post("failed");
  await worker().tick();
  const { run } = await state("failed");
  await fixture.runtime.query(
    "update trigger_runs set status='timed_out',completed_at=now() where id=$1",
    [run],
  );
  advance(6000);
  await worker().tick();
  expect(delivery.replyInThread).toHaveBeenCalledWith(
    "om_original",
    expect.stringContaining("人工核对"),
    ["ou_first", "ou_next"],
    expect.any(String),
  );
  expect(delivery.phone).not.toHaveBeenCalled();
  expect(await state("failed")).toMatchObject({ stage: "failed", error: "analysis_timed_out" });
});

it("keeps recovery events out of analysis even in shadow or after card delivery failures", async () => {
  for (const mode of ["shadow", "live"]) {
    const { worker, post, state, advance, delivery } = example(mode);
    delivery.sendCard.mockRejectedValue(new Error("unavailable"));
    await post("recovery", undefined, "resolved", "success");
    for (const delay of [0, 5000, 30000, 60000]) {
      advance(delay);
      await worker().tick();
    }
    const result = await state("recovery");
    expect(result.stage).toBe(mode === "live" ? "failed" : "complete");
    expect(result.run).toBeUndefined();
    expect(delivery.sendCard).toHaveBeenCalledTimes(mode === "live" ? 4 : 0);
    expect(delivery.phone).not.toHaveBeenCalled();
  }
});

it("rejects a write-enabled revision activated after alert intake", async () => {
  const { worker, post, state, advance } = example("shadow");
  const { triggerId } = (await fixture.database.webhooks.list("webhook-org"))[0]!;
  await post("reconfigured");
  try {
    await fixture.store.save({
      triggerId,
      yaml: triageYaml.replace("read-only", "full-access"),
      userId: null,
    });
    await worker().tick();
    expect(await state("reconfigured")).toMatchObject({ stage: "dispatch", attempts: 1 });
    expect((await state("reconfigured")).run).toBeUndefined();
  } finally {
    await fixture.store.save({ triggerId, yaml: triageYaml, userId: null });
  }
  advance(5000);
  await worker().tick();
  expect((await state("reconfigured")).stage).toBe("waiting");
});
