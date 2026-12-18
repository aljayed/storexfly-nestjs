CREATE TABLE "login_codes" (
  "scope" text NOT NULL,
  "email" text NOT NULL,
  "digest" text,
  "expires_at" timestamptz NOT NULL,
  "sent_at" timestamptz NOT NULL,
  "window_start" timestamptz NOT NULL,
  "sends" integer NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  PRIMARY KEY ("scope", "email")
);
--> statement-breakpoint
CREATE INDEX "login_codes_window_idx" ON "login_codes" ("window_start");
--> statement-breakpoint
CREATE TABLE "login_sessions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "kind" text NOT NULL,
  "subject" uuid NOT NULL
);
--> statement-breakpoint
ALTER TABLE "admin_users" ALTER COLUMN "password_hash" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "legacy_sessions_revoked" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE TABLE "login_transfers" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "claims" jsonb NOT NULL,
  "expires_at" timestamptz NOT NULL
);
--> statement-breakpoint
CREATE INDEX "login_transfers_expiry_idx" ON "login_transfers" ("expires_at");
