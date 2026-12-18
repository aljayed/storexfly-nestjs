ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "courier_collectable_cents" integer;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "courier_delivery_fee_pending" boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE "settlements" ADD COLUMN IF NOT EXISTS "courier_delivery_fee_cents" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE "settlements" ADD COLUMN IF NOT EXISTS "courier_charges" jsonb;
--> statement-breakpoint
ALTER TABLE "deleted_shop_settlements" ADD COLUMN IF NOT EXISTS "courier_delivery_fee_cents" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE "deleted_shop_settlements" ADD COLUMN IF NOT EXISTS "courier_charges" jsonb;
