ALTER TABLE "messages" ADD COLUMN "character" text DEFAULT 'shaonv' NOT NULL;--> statement-breakpoint
CREATE INDEX "messages_user_character" ON "messages" USING btree ("user_id","character","id");