import type { CompiledTrigger } from "../config/compiler.js";
import type { EntitlementsService } from "../entitlements/service.js";
import { submitWebhook } from "../triggers/webhook/index.js";
import type { Database } from "../db/types.js";
import type { DatabaseRuntime } from "../db/runtime/index.js";
import type { Locks } from "../db/runtime/locks/index.js";
import { createFeishuClient, type FeishuDelivery } from "../integrations/feishu/index.js";
import { logger } from "../logger.js";
import { readAlertConfig, receive, policyKey, type Route, type Config, digest } from "./intake.js";
import { AlertStore, analysisDue, type Job, type State } from "./store.js";
import { card, readReport } from "./actions.js";

interface Dependencies {
  runtime: DatabaseRuntime;
  locks: Locks;
  database: Database;
  entitlements: EntitlementsService;
  delivery?: FeishuDelivery;
  now?: () => Date;
}

// Validate the revision being admitted, including after an operator edits the trigger.
export function permitsAnalysis(trigger: CompiledTrigger) {
  const [step] = trigger.steps;
  return (
    trigger.steps.length === 1 &&
    !!step &&
    "provider" in step.agent &&
    step.agent.mode === "read-only" &&
    !step.agent.options &&
    !step.tools &&
    !step.github &&
    !step.env &&
    !step.background &&
    !step.allowOutputs.length &&
    !!step.output &&
    step.continuation?.mode === "new"
  );
}

export function createAlerts(value: string | undefined, deps: Dependencies) {
  const config = readAlertConfig(value);
  return config ? new Alerts(config, deps) : undefined;
}

export class Alerts {
  private store: AlertStore;
  private delivery: FeishuDelivery;
  private now: () => Date;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private active: Promise<void> | undefined;
  private stopped = true;
  private pruneAfter = 0;
  private lastCheck = -Infinity;
  private ready = false;
  // Cached: the external monitor must not be able to drive arbitrary database work.
  healthy() {
    return this.ready && this.now().getTime() - this.lastCheck < 90000;
  }
  private async checkHealth() {
    const now = this.now().getTime();
    if (now - this.lastCheck < 30000) return;
    const { rows } = await this.deps.runtime.query(
      "select 1 from alert_events where due_at<$1 or (due_at is not null and received_at<$2) or (state->>'stage' in ('failed','manual') and received_at>$3) limit 1",
      [new Date(now - 120000), new Date(now - 1200000), new Date(now - 3600000)],
    );
    let ready = rows.length === 0;
    for (const route of this.config.routes) {
      if (
        (await this.deps.database.webhooks.authenticate(route.endpoint, route.token)) !==
        route.organizationId
      )
        ready = false;
    }
    this.ready = ready;
    this.lastCheck = now;
  }

  constructor(
    private config: Config,
    private deps: Dependencies,
  ) {
    this.store = new AlertStore(deps.runtime, deps.locks, config.appId);
    this.delivery =
      deps.delivery ??
      createFeishuClient({ domain: "feishu", appId: config.appId, appSecret: config.appSecret });
    this.now = deps.now ?? (() => new Date());
  }
  async handle(request: Request, name: string) {
    const route = this.config.routes.find((r) => r.name === name);
    if (!route) return new Response(null, { status: 404 });
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const event = await receive(request, route);
    if (event instanceof Response) return event;
    try {
      const id = await this.store.record(route, event, this.now());
      return id
        ? Response.json({ status: "accepted", id }, { status: 202 })
        : new Response(null, { status: 409 });
    } catch {
      logger.error({ route: name }, "alert persistence failed");
      return new Response(null, { status: 503 });
    }
  }
  start() {
    if (!this.stopped) return;
    this.stopped = false;
    const loop = () => {
      this.active = this.tick()
        .catch(() => {
          logger.error("alert worker unavailable");
        })
        .finally(() => {
          if (!this.stopped) this.timer = setTimeout(loop, 1000);
        });
    };
    loop();
  }
  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.active;
  }
  async tick() {
    let failed = false;
    await Promise.all(
      this.config.routes.map(async (route) => {
        try {
          const start = this.now().getTime();
          for (let i = 0; i < 16 && this.now().getTime() - start < 3000; i++) {
            const job = await this.store.claim(route, this.now());
            if (!job) break;
            await this.advance(route, job);
          }
        } catch {
          failed = true;
          logger.error({ route: route.name }, "alert worker failed");
        }
      }),
    );
    if (failed) this.ready = false;
    else await this.checkHealth();
    if (this.now().getTime() >= this.pruneAfter) {
      this.pruneAfter = this.now().getTime() + 3600000;
      await this.store.prune();
    }
  }

  // Called only after an explicitly named Feishu trigger has passed its actor and channel filters.
  async threadContext(organizationId: string, trigger: string, chat: string, root: string) {
    for (const route of this.config.routes) {
      if (
        route.followupTrigger !== trigger ||
        route.mode !== "live" ||
        route.chat !== chat ||
        route.organizationId !== organizationId
      )
        continue;
      const { rows } = await this.deps.runtime.query<{ payload: Job["payload"]; state: State }>(
        "select payload,state from alert_events where route=$1 and policy=$2 and state->>'message'=$3 and batch_id=id limit 1",
        [route.name, policyKey(this.config.appId, route), root],
      );
      const item = rows[0];
      if (!item) continue;
      const { id, title, environment, fields } = item.payload;
      const run = item.state.run
        ? await this.deps.database.findTriggerRunById(item.state.run)
        : undefined;
      const steps =
        run?.status === "succeeded" && run.organizationId === organizationId
          ? await this.deps.database.listWorkflowStepRunsForTriggerRun(run.id)
          : [];
      const report = readReport(steps.at(-1)?.output, environment);
      return JSON.stringify({
        id,
        title,
        environment,
        fields,
        stage: item.state.stage,
        report: report?.text,
      });
    }
    return undefined;
  }

  async dispatch(route: Route, job: Job) {
    // Reuse the local webhook implementation including authentication, metering and durable
    // run de-duplication. The source never sees this credential or chooses the target.
    const target = await this.deps.database.webhooks.authenticate(route.endpoint, route.token);
    if (target !== route.organizationId) throw new Error("invalid target");
    const e = job.payload;
    const body = JSON.stringify({
      id: e.id,
      title: e.title,
      environment: e.environment,
      severity: e.severity,
      occurredAt: e.occurredAt,
      fields: e.fields,
      count: job.state.count,
      summary: e.summary,
    });
    const result = await submitWebhook(
      this.deps.database.webhooks,
      this.deps.entitlements,
      target,
      {
        endpointId: route.endpoint,
        token: route.token,
        idempotencyKey: "alert:" + job.id,
        delivery: { body, contentType: "application/json", receivedAt: this.now().toISOString() },
        permit: (org, trigger) => org === route.organizationId && permitsAnalysis(trigger),
      },
    );
    if (result.status !== "accepted") throw new Error("analysis unavailable");
    return result.runId;
  }

  async advance(route: Route, job: Job) {
    const s = job.state;
    const now = this.now();
    const later = (ms: number) => new Date(this.now().getTime() + ms);
    const { update, finish, queued, fallback, unknown } = this.transitions(route, job);
    if (route.mode === "shadow" && !["dispatch", "waiting"].includes(s.stage))
      return finish("shadow_write_denied");
    const resolve = async () => {
      const run = await this.deps.database.findTriggerRunById(s.run!);
      if (!run || run.organizationId !== route.organizationId) return { error: "missing_run" };
      if (run.status === "running") return { waiting: true };
      if (run.status !== "succeeded") return { error: "analysis_" + run.status };
      const steps = await this.deps.database.listWorkflowStepRunsForTriggerRun(run.id);
      const report = readReport(steps.at(-1)?.output, route.environment);
      return report ? { report } : { error: "invalid_report" };
    };
    const post = async () => {
      const report = s.error ? undefined : (await resolve()).report;
      const text = report
        ? "🤖 自动分析（" + s.count + " 条）\n" + report.text
        : "自动分析未完成，请人工核对告警。";
      const phone = report?.level === "P0" && route.phone;
      const reply = await this.delivery.replyInThread(
        s.message!,
        text,
        phone ? [] : route.owners,
        digest("reply:" + job.id).slice(0, 32),
      );
      const finalState: Partial<State> = report
        ? { stage: "complete", reply }
        : { stage: "failed", reply, error: s.error ?? "invalid_report" };
      return { phone, reply, finalState };
    };
    try {
      switch (s.stage) {
        case "card": {
          const message = await this.delivery.sendCard(route.chat, card(job.payload), job.id);
          if (job.payload.severity === "success")
            return update({ stage: "complete", message }, null);
          return queued({ message });
        }
        case "dispatch": {
          const run = await this.dispatch(route, job);
          return update({ stage: "waiting", run }, later(3000));
        }
        case "waiting": {
          const result = await resolve();
          if (result.waiting) return update({}, later(5000));
          if (result.error) return fallback(result.error);
          if (!s.message) return finish(s.error);
          return update({ stage: "reply" });
        }
        case "reply": {
          const { phone, reply, finalState } = await post();
          if (phone) return update({ stage: "check", rung: 0, reply });
          return update(finalState, null);
        }
        case "check": {
          if (await this.delivery.acknowledged(s.message!))
            return update({ stage: "complete", acknowledged: true }, null);
          const rung = s.rung!;
          const user = route.owners[rung];
          if (!user) return finish("invalid_roster");
          // Persist the uncertainty BEFORE calling. A crash anywhere after this point
          // leaves a manual check; a reclaimed lease must not repeat a phone call.
          await this.store.save(job, { ...s, stage: "calling" }, now, true);
          try {
            await this.delivery.phone(s.reply!, user);
          } catch {
            return unknown();
          }
          return rung + 1 < route.owners.length
            ? update({ rung: rung + 1 }, later(300000))
            : update({ stage: "complete", rung: rung + 1 }, null);
        }
        case "calling":
          return unknown();
        default:
          return finish("unexpected_stage");
      }
    } catch {
      return this.retry(route, job);
    }
  }

  private transitions(route: Route, job: Job) {
    const s = job.state;
    const now = this.now();
    const update = (patch: Partial<State>, due: Date | null = now) => {
      const state = { ...s, attempts: 0, ...patch };
      if (state.error && due === null)
        logger.error({ id: job.id, reason: state.error }, "alert needs review");
      return this.store.save(job, state, due);
    };
    const finish = (error?: string) =>
      error ? update({ stage: "failed", error }, null) : update({ stage: "complete" }, null);
    const queued = (patch: Partial<State>) =>
      update({ stage: "queued", ...patch }, analysisDue(route, job.payload, job.received_at));
    const fallback = (error: string) =>
      s.message ? update({ stage: "reply", error }) : finish(error);
    const unknown = () => update({ stage: "manual", error: "phone_delivery_unknown" }, null);
    return { update, finish, queued, fallback, unknown };
  }

  private retry(route: Route, job: Job) {
    const { update, queued, fallback, finish } = this.transitions(route, job);
    const s = job.state;
    const later = (ms: number) => new Date(this.now().getTime() + ms);

    const attempts = (s.attempts ?? 0) + 1;
    if (attempts < 4) return update({ attempts }, later([5000, 30000, 60000][attempts - 1]!));
    if (s.stage === "card")
      return job.payload.severity === "success"
        ? finish("card_failed")
        : queued({ error: "card_failed" });
    if (s.stage === "dispatch" || s.stage === "waiting") return fallback(s.stage + "_failed");
    return finish(s.stage + "_failed");
  }
}
