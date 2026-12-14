# Alert delivery in a self-hosted Hub

The optional server-side alert processor uses Hub's existing worker lifecycle, PostgreSQL runtime and authenticated webhook triggers. No additional service is required. Unset `PASEO_HUB_ALERTS` disables it. Restart to apply changes. Existing `wh_…` endpoints and mention workflows are unchanged.

## Operator configuration

Create a dedicated `webhook.received` trigger with a read-only execution target, a bounded runtime and a required string output field named `report`. Use one foreground step, an explicit agent with `mode: read-only` and `continuation: { mode: new }`. Omit custom agent options, environment overrides, GitHub grants, integration tools and outbound actions. Hub checks the active revision under lock when queuing a new run. Enable it and create its webhook secret. Bind the endpoint to the **same organization**. Use a separate Feishu delivery identity with access only to the destination groups. Keep the interactive mention app and its encrypted callback configuration in Apps. Open IDs are app-specific.

Provide `PASEO_HUB_ALERTS` as a server-side secret containing a JSON object. The following placeholders are intentionally invalid. Do not commit real values, give the internal webhook credential to an event producer, or expose either credential to the agent.

```json
{
  "appId": "<delivery app ID>",
  "appSecret": "<delivery app secret>",
  "routes": [
    {
      "name": "alert_example",
      "organizationId": "<organization ID>",
      "source": "generic",
      "secret": "<unique inbound secret>",
      "environment": "prod",
      "mode": "shadow",
      "endpoint": "<wh_...>",
      "token": "<whsec_...>",
      "chat": "<delivery chat ID>",
      "owners": [],
      "phone": false,
      "batchSeconds": 120,
      "concurrency": 1
    }
  ]
}
```

- Route names match `alert_[a-z0-9_-]{1,48}`. Up to 32 routes, each with a unique 24–256 character printable non-space ASCII secret. Invalid configuration fails startup without logging values.
- Start in `shadow` with a separate route. This **executes the agent** and consumes its allowance. Hub's delivery processor cannot send cards, replies or calls in this mode. Only use a restricted agent with no other notification tools or credentials.
- In `live`, an app must be able to send cards, reply to the source thread, and read thread messages for acknowledgment. Up to 10 distinct owner Open IDs are allowed. With `phone: false` (default), the reply mentions the owners. Phone escalation requires explicit opt-in, production environment (`prod` or `production`), live mode, the urgent phone permission, a validated roster and authorization for any charges.
- Optional `followupTrigger` names a dedicated `feishu.mention` trigger. Restrict both its sender list and channel list. Only a filtered mention in the same organization, named trigger, chat and original thread receives the source identifiers, fields, status and validated report text. Never use the alert ID supplied by a user to select another thread.
- Stop new submissions and drain outstanding work before changing a route's organization, app, destination, source, mode, environment, endpoint or roster. A policy change isolates pending old records. Rotating just the secrets does not change the policy. Never reuse a route name across organizations.

## Intake

`POST /webhooks/<route name>`. Generic requests use `Authorization: Bearer <inbound secret>`, `Idempotency-Key: <event id>` and `X-Alert-Mode: shadow` or `live`. The body must be UTF-8 JSON up to 32 KiB.

```json
{
  "id": "notification-0123",
  "title": "Background task failed",
  "environment": "prod",
  "severity": "error",
  "occurredAt": "2026-12-14T00:00:00Z",
  "summary": "Retry limit reached",
  "fields": [{ "label": "task", "value": "sync" }]
}
```

Optional fields are `fingerprint`, `link` (HTTPS without credentials, query or fragment), `footer` and already uploaded `images` keys. Send only group- and Hub-safe values. No caller-selected recipient, model or callback is accepted. For Sentry configure `source: sentry` with the integration signing secret and exact environment. The original request body (up to 1 MiB) is verified before extracting selected facts from `event_alert` and `metric_alert`. Other signed resources receive 204. Missing environments are rejected. Use independent integrations for shadow and live traffic.

202 with `{"status":"accepted","id":"…"}` means persisted, not posted. Replays with the same route, ID and content return the same receipt. Changed content or mode returns 409. Malformed, unauthorized, oversized and wrong-environment deliveries return 400, 401, 413 and 422. Retry temporary failures with the same ID. Keep an independent emergency path for Hub outages.

## Processing and recovery

A batch leader sends the original card immediately in live mode. A success event only sends a recovery card in live mode. In shadow mode it is recorded without analysis. Same-route, same-environment and same-severity events with an explicit shared fingerprint join one open batch for 0–300 seconds (default 120). The analysis receives the first event and occurrence count, not a unique-user count. Without a fingerprint each event is independent. Sentry uses the issue ID for grouping. Route analysis concurrency is 1–16 (default 1). Existing webhook metering and rate limits apply separately.

The final workflow step must emit a `report` string containing a level heading beginning with `###`, six lines beginning with `- 影响：`, `- 原因：`, `- 处理：`, `- 恢复：`, `- 依据：`, `- 待确认：`, then a fenced JSON summary tagged `json`. Fields: `environment` (production normalizes to prod), `level` (P0–P3), `notify` (phone for P0, mention_owner otherwise), and `handle_within` (now, today, this_week, none in priority order). The summary stays out of the reply. Invalid results and failed runs produce a manual-review notice without calls. No agent can select a recipient.

Retries use the same card, analysis or reply identity, with 5, 30 and 60 second backoffs. Provider-side message deduplication has a finite window. Phone calls are different: before each call the processor checks the thread for a human response, then durably marks the attempt. Only confirmed success schedules the next owner five minutes later. An interrupted or ambiguous request requires manual reconciliation. Do not blindly replay. Completed batches are pruned after 30 days. Failed or ambiguous batches remain for review. Normal Hub execution retention is independent.

Use an independent monitor for `GET /health?check=alerts`. 503 indicates disabled or unhealthy processing, including an invalid target credential, stale check (90 seconds), overdue work (2 minutes), active work older than 20 minutes, or failed/manual events received within the last hour. The regular liveness endpoint is unchanged. Monitor delivery failures and unresolved manual records separately. To investigate, use Hub Activity for the run and read only receipt ID, route, stage, error and run ID from `alert_events`. Never dump payloads. Verify actual delivery and human acknowledgment in the original thread.
