import { createFileRoute } from "@tanstack/react-router";

import { getApplication } from "../server/runtime.js";

export const Route = createFileRoute("/health")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        if (new URL(request.url).searchParams.get("check") !== "alerts")
          return Response.json({ ok: true });
        const ok = (await getApplication()).operations.alertsHealthy?.() ?? false;
        return Response.json(
          { ok },
          { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } },
        );
      },
    },
  },
});
