import { bigserial, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    provider: text("provider", { enum: ["google", "apple", "dev"] }).notNull(),
    providerSub: text("provider_sub").notNull(),
    email: text("email"),
    name: text("name"),
    language: text("language", { enum: ["en", "zh"] }).notNull().default("en"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("users_provider_sub").on(t.provider, t.providerSub)],
);

export const refreshTokens = pgTable("refresh_tokens", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const messages = pgTable(
  "messages",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["user", "assistant"] }).notNull(),
    text: text("text").notNull(),
    // Which character the conversation is with: each keeps her own history (lib/persona.ts CHARACTERS).
    character: text("character").notNull().default("shaonv"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("messages_user_created").on(t.userId, t.createdAt),
    index("messages_user_character").on(t.userId, t.character, t.id),
  ],
);

export type User = typeof users.$inferSelect;
export type Language = User["language"];

// AR photos shared through a link. The JPEG/PNG lives in the private Supabase Storage bucket
// `ar-photos`; only the server (service_role key) touches it.
export const photos = pgTable(
  "photos",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    objectKey: text("object_key").notNull().unique(),
    status: text("status", { enum: ["pending", "ready"] }).notNull().default("pending"),
    contentType: text("content_type", { enum: ["image/jpeg", "image/png"] }).notNull(),
    byteSize: integer("byte_size"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // The cloud copy exists only for sharing: removed by the cleanup job once this passes.
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("photos_owner_created").on(t.ownerId, t.createdAt), index("photos_expires").on(t.expiresAt)],
);

export const shares = pgTable(
  "shares",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    photoId: uuid("photo_id")
      .notNull()
      .references(() => photos.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("shares_photo").on(t.photoId)],
);

export type Photo = typeof photos.$inferSelect;
