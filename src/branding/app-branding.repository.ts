import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { type AppImageKind, appBranding, appImages, apps } from "../db/schema/index.js";

export type BrandingText = {
  headline: string | null;
  body: string | null;
  colorFrom: string | null;
  colorTo: string | null;
};
export type BrandingPatch = Partial<BrandingText>;
export type ImageMeta = { etag: string; size: number; updatedAt: Date };

export async function findBranding(db: Db, appId: string): Promise<BrandingText | undefined> {
  const [row] = await db
    .select({
      headline: appBranding.headline,
      body: appBranding.body,
      colorFrom: appBranding.colorFrom,
      colorTo: appBranding.colorTo,
    })
    .from(appBranding)
    .where(eq(appBranding.appId, appId));
  return row;
}

/** Only the keys present in `patch` change; the rest keep their value. */
export async function upsertBranding(
  db: Db,
  appId: string,
  patch: BrandingPatch,
  updatedBy: string
): Promise<void> {
  const values = { ...patch, updatedAt: new Date(), updatedBy };
  await db
    .insert(appBranding)
    .values({ appId, ...values })
    .onConflictDoUpdate({ target: appBranding.appId, set: values });
}

export async function imageMetas(
  db: Db,
  appId: string
): Promise<Partial<Record<AppImageKind, ImageMeta>>> {
  const rows = await db
    .select({
      kind: appImages.kind,
      etag: appImages.etag,
      size: appImages.size,
      updatedAt: appImages.updatedAt,
    })
    .from(appImages)
    .where(eq(appImages.appId, appId));
  return Object.fromEntries(
    rows.map((r) => [r.kind, { etag: r.etag, size: r.size, updatedAt: r.updatedAt }])
  );
}

export async function upsertImage(
  db: Db,
  v: {
    appId: string;
    kind: AppImageKind;
    content: Buffer;
    mime: string;
    etag: string;
    updatedBy: string;
  }
): Promise<void> {
  const values = { ...v, size: v.content.length, updatedAt: new Date() };
  await db
    .insert(appImages)
    .values(values)
    .onConflictDoUpdate({ target: [appImages.appId, appImages.kind], set: values });
}

export async function deleteImage(db: Db, appId: string, kind: AppImageKind): Promise<boolean> {
  const rows = await db
    .delete(appImages)
    .where(and(eq(appImages.appId, appId), eq(appImages.kind, kind)))
    .returning({ kind: appImages.kind });
  return rows.length > 0;
}

/** An image of an **active** app, by client id; null when the app is unknown, inactive or lacks it. */
export async function findImageByClientId(db: Db, clientId: string, kind: AppImageKind) {
  const [row] = await db
    .select({ content: appImages.content, mime: appImages.mime, etag: appImages.etag })
    .from(appImages)
    .innerJoin(apps, eq(apps.id, appImages.appId))
    .where(and(eq(apps.clientId, clientId), eq(apps.isActive, true), eq(appImages.kind, kind)));
  return row ?? null;
}

/** The app row + branding text + image etags for the sign-in page; undefined for unknown/inactive apps. */
export async function findShowcaseRow(db: Db, clientId: string) {
  const [app] = await db
    .select({ id: apps.id, name: apps.name })
    .from(apps)
    .where(and(eq(apps.clientId, clientId), eq(apps.isActive, true)));
  if (!app) return undefined;
  return {
    app,
    text: await findBranding(db, app.id),
    images: await imageMetas(db, app.id),
  };
}

export async function appExists(db: Db, appId: string): Promise<boolean> {
  const [row] = await db.select({ id: apps.id }).from(apps).where(eq(apps.id, appId));
  return row !== undefined;
}
