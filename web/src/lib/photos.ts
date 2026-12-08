import { randomBytes } from "node:crypto";
import { and, count, eq, gt, inArray, isNull, lt, or } from "drizzle-orm";
import { photos, shares, type Photo, type User } from "@/db/schema";
import { sha256 } from "./auth";
import { getDb } from "./db";
import { HttpError } from "./http";
import {
  MAX_PHOTO_BYTES,
  createSignedUploadUrl,
  deleteObjects,
  headObject,
  sniffImage,
} from "./storage";

const DAY_MS = 24 * 60 * 60 * 1000;
// The cloud copy only exists to be shared, so it is removed a week after its last share was made.
export const PHOTO_TTL_DAYS = 7;
export const MAX_SHARE_DAYS = 7;
// Supabase signed upload URLs last two hours; a pending photo older than this was abandoned.
export const PENDING_TTL_MS = 3 * 60 * 60 * 1000;
const PHOTOS_PER_HOUR = 30;

export type ContentType = Photo["contentType"];

const extension = (t: ContentType) => (t === "image/png" ? "png" : "jpg");

export async function createPhoto(user: User, contentType: ContentType) {
  const db = await getDb();
  const [{ n }] = await db
    .select({ n: count() })
    .from(photos)
    .where(and(eq(photos.ownerId, user.id), gt(photos.createdAt, new Date(Date.now() - 60 * 60 * 1000))));
  if (n >= PHOTOS_PER_HOUR) throw new HttpError(429, "too many photos, try again later");

  const id = crypto.randomUUID();
  const objectKey = `${user.id}/${id}.${extension(contentType)}`;
  // Sign first: if storage is down nothing is left behind.
  const uploadUrl = await createSignedUploadUrl(objectKey);
  const [photo] = await db
    .insert(photos)
    .values({ id, ownerId: user.id, objectKey, contentType, expiresAt: new Date(Date.now() + PHOTO_TTL_DAYS * DAY_MS) })
    .returning();
  return { photo, uploadUrl };
}

export async function ownedPhoto(user: User, id: string): Promise<Photo> {
  const db = await getDb();
  const [photo] = await db.select().from(photos).where(and(eq(photos.id, id), eq(photos.ownerId, user.id)));
  if (!photo || photo.expiresAt.getTime() <= Date.now()) throw new HttpError(404, "photo not found");
  return photo;
}

async function discard(photo: Photo) {
  await deleteObjects([photo.objectKey]);
  const db = await getDb();
  await db.delete(photos).where(eq(photos.id, photo.id));
}

// Confirms the upload landed, is no larger than the limit and really is the image type it claims.
export async function completePhoto(user: User, id: string): Promise<Photo> {
  const photo = await ownedPhoto(user, id);
  if (photo.status === "ready") return photo;

  const head = await headObject(photo.objectKey);
  if (!head) throw new HttpError(409, "upload not found");
  if (head.size > MAX_PHOTO_BYTES) {
    await discard(photo);
    throw new HttpError(413, "photo is larger than 10 MB");
  }
  if (sniffImage(head.firstBytes) !== photo.contentType) {
    await discard(photo);
    throw new HttpError(415, "file is not the declared image type");
  }

  const db = await getDb();
  const [ready] = await db
    .update(photos)
    .set({ status: "ready", byteSize: head.size })
    .where(eq(photos.id, photo.id))
    .returning();
  return ready;
}

export async function createShare(user: User, photoId: string, days: number) {
  const photo = await ownedPhoto(user, photoId);
  if (photo.status !== "ready") throw new HttpError(409, "photo upload is not complete");

  // 256 random bits; only the hash is stored, so the link cannot be recovered from the database.
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + days * DAY_MS);
  const db = await getDb();
  const [share] = await db
    .insert(shares)
    .values({ photoId: photo.id, tokenHash: sha256(token), expiresAt })
    .returning();
  // Keep the cloud copy for as long as its newest link is valid.
  if (photo.expiresAt < expiresAt) await db.update(photos).set({ expiresAt }).where(eq(photos.id, photo.id));
  return { share, token };
}

export async function revokeShare(user: User, shareId: string): Promise<void> {
  const db = await getDb();
  const [row] = await db
    .select({ id: shares.id, revokedAt: shares.revokedAt })
    .from(shares)
    .innerJoin(photos, eq(photos.id, shares.photoId))
    .where(and(eq(shares.id, shareId), eq(photos.ownerId, user.id)));
  if (!row) throw new HttpError(404, "share not found");
  if (!row.revokedAt) await db.update(shares).set({ revokedAt: new Date() }).where(eq(shares.id, row.id));
}

// Removes the stored image first, then the row; its shares go with it, so every link dies at once.
export async function deletePhoto(user: User, id: string): Promise<void> {
  const db = await getDb();
  const [photo] = await db.select().from(photos).where(and(eq(photos.id, id), eq(photos.ownerId, user.id)));
  if (!photo) throw new HttpError(404, "photo not found");
  await discard(photo);
}

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

// The photo behind a share link, or null when the link is unknown, revoked or expired.
export async function resolveShare(token: string): Promise<{ photo: Photo; expiresAt: Date } | null> {
  if (!TOKEN.test(token)) return null;
  const db = await getDb();
  const now = new Date();
  const [row] = await db
    .select({ photo: photos, expiresAt: shares.expiresAt })
    .from(shares)
    .innerJoin(photos, eq(photos.id, shares.photoId))
    .where(
      and(
        eq(shares.tokenHash, sha256(token)),
        isNull(shares.revokedAt),
        gt(shares.expiresAt, now),
        eq(photos.status, "ready"),
        gt(photos.expiresAt, now),
      ),
    );
  return row ?? null;
}

// Deletes expired photos and abandoned uploads (objects first, so a storage failure leaves the rows
// for the next run), then share rows that expired more than a day ago.
export async function cleanup(now = new Date()): Promise<{ photos: number; shares: number }> {
  const db = await getDb();
  const stale = await db
    .select({ id: photos.id, objectKey: photos.objectKey })
    .from(photos)
    .where(
      or(
        lt(photos.expiresAt, now),
        and(eq(photos.status, "pending"), lt(photos.createdAt, new Date(now.getTime() - PENDING_TTL_MS))),
      ),
    )
    .limit(1000);
  if (stale.length > 0) {
    await deleteObjects(stale.map((p) => p.objectKey));
    await db.delete(photos).where(inArray(photos.id, stale.map((p) => p.id)));
  }
  const old = await db
    .delete(shares)
    .where(lt(shares.expiresAt, new Date(now.getTime() - DAY_MS)))
    .returning({ id: shares.id });
  return { photos: stale.length, shares: old.length };
}

export function shareBaseUrl(req: Request): string {
  const configured = process.env.SHARE_BASE_URL?.replace(/\/+$/, "");
  return configured || new URL(req.url).origin;
}
