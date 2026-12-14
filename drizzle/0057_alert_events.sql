CREATE TABLE "alert_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"route" text NOT NULL,
	"policy" text NOT NULL,
	"event_id" text NOT NULL,
	"fingerprint" text NOT NULL,
	"payload" jsonb NOT NULL,
	"batch_id" uuid NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"state" jsonb NOT NULL,
	"due_at" timestamp with time zone,
	"lease" uuid,
	"lease_until" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "alert_event_identity" ON "alert_events" USING btree ("route","event_id");--> statement-breakpoint
CREATE INDEX "alert_due" ON "alert_events" USING btree ("route","due_at") WHERE "alert_events"."due_at" is not null;--> statement-breakpoint
CREATE INDEX "alert_batch" ON "alert_events" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "alert_fingerprint" ON "alert_events" USING btree ("route","fingerprint","received_at");