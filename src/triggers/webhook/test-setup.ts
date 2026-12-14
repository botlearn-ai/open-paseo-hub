import { randomUUID } from "node:crypto";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { createHubApplication } from "../../app.js";
import { createPostgresTestRuntime } from "../../db/test-utils/runtime.js";
import { UNLIMITED_TEMPLATE } from "../../entitlements/catalog.js";
import { EntitlementsService } from "../../entitlements/service.js";
import { acceptingAgentValidator } from "../../test-utils/agent-validator.js";
import { OrganizationTriggerStore } from "../store.js";

export async function setup() {
  const postgres = await new PostgreSqlContainer("postgres:17-alpine").start();
  let runtime: Awaited<ReturnType<typeof createPostgresTestRuntime>>["runtime"] | undefined;
  try {
    const storage = await createPostgresTestRuntime(postgres.getConnectionUri());
    runtime = storage.runtime;
    const { database } = storage;
    await runtime.query(
      "insert into organization (id, name, slug) values ('webhook-org', 'Webhook', 'webhook')",
    );
    const entitlements = new EntitlementsService(database, { seats: async () => 0 });
    await entitlements.stamp("webhook-org", UNLIMITED_TEMPLATE, {
      source: "provisioning",
      planId: null,
    });
    await database.issueEnrollmentToken({
      id: randomUUID(),
      verifier: "test-webhook-enrollment",
      organizationId: "webhook-org",
      expiresAt: new Date(Date.now() + 60_000),
      consumedAt: null,
    });
    await database.enrollDaemon({
      daemonId: randomUUID(),
      idempotencyKey: randomUUID(),
      suggestedSlug: "devbox",
      tokenVerifier: "test-webhook-enrollment",
      serverId: randomUUID(),
      credentialVerifier: "credential",
      permissions: ["hub.execute"],
      now: new Date(),
    });
    const app = createHubApplication({
      database,
      entitlements,
      publicApi: { status: "unavailable" },
    });
    const store = new OrganizationTriggerStore(database, "webhook-org", acceptingAgentValidator());
    return {
      app,
      store,
      locks: storage.locks,
      runtime,
      database,
      entitlements,
      async close() {
        try {
          await app.hub.stop();
          await storage.runtime.close();
        } finally {
          await postgres.stop();
        }
      },
    };
  } catch (error) {
    await runtime?.close();
    await postgres.stop();
    throw error;
  }
}
