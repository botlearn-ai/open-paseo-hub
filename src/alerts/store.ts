import { randomUUID } from "node:crypto";
import type { DatabaseRuntime } from "../db/runtime/index.js";
import type { Locks } from "../db/runtime/locks/index.js";
import { digest, policyKey, type Alert, type Route } from "./intake.js";

export interface State {
  stage:
    | "card"
    | "queued"
    | "dispatch"
    | "waiting"
    | "reply"
    | "check"
    | "calling"
    | "complete"
    | "failed"
    | "manual"
    | "merged";
  attempts?: number;
  message?: string;
  run?: string;
  reply?: string;
  rung?: number;
  error?: string;
  acknowledged?: boolean;
  count?: number;
}
export interface Job {
  id: string;
  payload: Alert;
  state: State;
  received_at: Date;
  lease: string;
}

// Synchronous SQL only under the per-route lock. No leases held in an open transaction during I/O.
export class AlertStore {
  constructor(
    private runtime: DatabaseRuntime,
    private locks: Locks,
    private appId: string,
  ) {}
  async record(route: Route, event: Alert, now: Date) {
    return this.runtime.transaction(async (tx) => {
      await this.locks.withTxLock(tx, "alerts:" + route.name);
      const policy = policyKey(this.appId, route);
      const previous = (
        await tx.query<{ id: string; policy: string }>(
          "select id,policy from alert_events where route=$1 and event_id=$2",
          [route.name, event.id],
        )
      ).rows[0];
      if (previous) {
        const same = await tx.query(
          "select 1 from alert_events where id=$1 and payload = $2::jsonb",
          [previous.id, event],
        );
        return previous.policy === policy && same.rowCount ? previous.id : null;
      }
      const id = randomUUID();
      const fingerprint = digest(
        JSON.stringify([event.environment, event.severity, event.fingerprint ?? null]),
      );
      const leader =
        event.fingerprint && route.batchSeconds
          ? (
              await tx.query<{ id: string }>(
                "select id from alert_events where route=$1 and policy=$2 and fingerprint=$3 and id=batch_id and received_at>$4 and state->>'stage' in ('card','queued') order by received_at desc limit 1",
                [
                  route.name,
                  policy,
                  fingerprint,
                  new Date(now.getTime() - route.batchSeconds * 1000),
                ],
              )
            ).rows[0]
          : undefined;
      const card = route.mode === "live";
      const state: State = { stage: "queued" };
      if (leader) state.stage = "merged";
      else if (card) state.stage = "card";
      else if (event.severity === "success") state.stage = "complete";
      const due = card ? now : analysisDue(route, event, now);
      await tx.query(
        "insert into alert_events (id,route,policy,event_id,fingerprint,payload,batch_id,received_at,state,due_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        [
          id,
          route.name,
          policy,
          event.id,
          fingerprint,
          event,
          leader?.id ?? id,
          now,
          state,
          leader || state.stage === "complete" ? null : due,
        ],
      );
      return id;
    });
  }
  async claim(route: Route, now: Date): Promise<Job | undefined> {
    return this.runtime.transaction(async (tx) => {
      await this.locks.withTxLock(tx, "alerts:" + route.name);
      const policy = policyKey(this.appId, route);
      const job = (
        await tx.query<Job & Record<string, unknown>>(
          "select id,payload,state,received_at from alert_events where route=$1 and policy=$2 and due_at<=$3 and (lease_until is null or lease_until<=$3) " +
            "and (state->>'stage'<>'queued' or (select count(*) from alert_events where route=$1 and policy=$2 and due_at is not null and state->>'stage' in ('dispatch','waiting'))<$4) " +
            "order by due_at,id limit 1 for update skip locked",
          [route.name, policy, now, route.concurrency],
        )
      ).rows[0];
      if (!job) return undefined;
      job.lease = randomUUID();
      if (job.state.stage === "queued") {
        const { rows } = await tx.query<{ n: number }>(
          "select count(*)::int n from alert_events where batch_id=$1",
          [job.id],
        );
        job.state = { ...job.state, stage: "dispatch", count: rows[0]!.n };
      }
      await tx.query("update alert_events set lease=$2,lease_until=$3,state=$4 where id=$1", [
        job.id,
        job.lease,
        new Date(now.getTime() + 120000),
        job.state,
      ]);
      return job;
    });
  }
  async save(job: Job, state: State, due: Date | null, hold = false) {
    const result = await this.runtime.query(
      "update alert_events set state=$3,due_at=$4,lease=case when $5 then lease end,lease_until=case when $5 then lease_until end where id=$1 and lease=$2",
      [job.id, job.lease, state, due, hold],
    );
    if (result.rowCount !== 1) throw new Error("alert lease lost");
  }
  async prune() {
    await this.runtime.query(
      "delete from alert_events where batch_id in (select id from alert_events where id=batch_id and received_at<now()-interval '30 days' and state->>'stage'='complete' limit 200)",
    );
  }
}

export function analysisDue(route: Route, event: Alert, received: Date) {
  return new Date(received.getTime() + (event.fingerprint ? route.batchSeconds * 1000 : 0));
}
