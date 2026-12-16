import { createHash } from "node:crypto";
import { AppError } from "@mono/server-kit";
import { type Actor, audit, iso } from "../admin/platform/common.js";
import type { Db } from "../db/client.js";
import type { AppImageKind } from "../db/schema/index.js";
import { MESSAGES_AUTH } from "../messages.js";
import * as repo from "./app-branding.repository.js";
import type { LogoUpload } from "./logo.service.js";
import { detectLogoMime, LOGO_MAX_BYTES } from "./logo-file.js";

/** 1.5 MB: the largest showcase preview image. */
export const APP_PREVIEW_MAX_BYTES = 1_572_864;
export const APP_IMAGE_MAX_BYTES: Record<AppImageKind, number> = {
  logo: LOGO_MAX_BYTES,
  preview: APP_PREVIEW_MAX_BYTES,
};

const HEX = /^#[0-9a-f]{6}$/;
/** White text needs at least this contrast on the gradient's colours (WCAG AA, normal text). */
export const MIN_CONTRAST = 4.5;

/** WCAG 2.x relative luminance of a `#rrggbb` colour. */
export function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Contrast ratio of white text on `hex`. */
export const contrastWithWhite = (hex: string): number => 1.05 / (luminance(hex) + 0.05);

/**
 * A colour as it may be stored and rendered into a style attribute: lower-cased `#rrggbb`
 * only (so it can never carry CSS), and dark enough for white text.
 */
export function validColor(value: string): string {
  const hex = value.trim().toLowerCase();
  if (!HEX.test(hex)) throw new AppError(422, MESSAGES_AUTH.colorInvalid);
  if (contrastWithWhite(hex) < MIN_CONTRAST) throw new AppError(422, MESSAGES_AUTH.colorTooLight);
  return hex;
}

export type BrandingInput = {
  headline?: string | null;
  body?: string | null;
  colorFrom?: string | null;
  colorTo?: string | null;
};

const text = (v: string | null) => (v === null || v.trim() === "" ? null : v.trim());
const color = (v: string | null) => (v === null || v.trim() === "" ? null : validColor(v));

const toMeta = (m: repo.ImageMeta | undefined) =>
  m ? { etag: m.etag, size: m.size, updatedAt: iso(m.updatedAt) } : null;

async function assertApp(db: Db, appId: string) {
  if (!(await repo.appExists(db, appId))) throw new AppError(404, MESSAGES_AUTH.appNotFound);
}

/** The admin view: text, colours and image meta (never bytes). */
export async function getBranding(db: Db, appId: string) {
  await assertApp(db, appId);
  const [t, images] = await Promise.all([repo.findBranding(db, appId), repo.imageMetas(db, appId)]);
  return {
    headline: t?.headline ?? null,
    body: t?.body ?? null,
    colorFrom: t?.colorFrom ?? null,
    colorTo: t?.colorTo ?? null,
    logo: toMeta(images.logo),
    preview: toMeta(images.preview),
  };
}

/** Sets the given fields (null or blank clears one; absent keys are left alone) and logs it. */
export async function updateBranding(db: Db, actor: Actor, appId: string, input: BrandingInput) {
  await assertApp(db, appId);
  const patch: repo.BrandingPatch = {};
  if (input.headline !== undefined) patch.headline = text(input.headline);
  if (input.body !== undefined) patch.body = text(input.body);
  if (input.colorFrom !== undefined) patch.colorFrom = color(input.colorFrom);
  if (input.colorTo !== undefined) patch.colorTo = color(input.colorTo);
  await db.transaction(async (tx) => {
    await repo.upsertBranding(tx, appId, patch, actor.userId);
    await audit(tx, actor, {
      action: "app.branding.updated",
      targetType: "app",
      targetId: appId,
      metadata: { fields: Object.keys(patch) },
    });
  });
  return getBranding(db, appId);
}

/** Validates and stores an app's logo or preview (type from the bytes, size per kind) and logs it. */
export async function setImage(
  db: Db,
  actor: Actor,
  appId: string,
  kind: AppImageKind,
  file: LogoUpload | undefined
) {
  await assertApp(db, appId);
  if (!file) throw new AppError(422, MESSAGES_AUTH.imageMissing);
  if (file.truncated || file.content.length > APP_IMAGE_MAX_BYTES[kind]) {
    throw new AppError(
      422,
      kind === "logo" ? MESSAGES_AUTH.logoTooLarge : MESSAGES_AUTH.previewTooLarge
    );
  }
  const mime = detectLogoMime(file.content);
  if (!mime) throw new AppError(422, MESSAGES_AUTH.imageInvalidType);
  const etag = createHash("sha256").update(file.content).digest("hex");
  await db.transaction(async (tx) => {
    await repo.upsertImage(tx, {
      appId,
      kind,
      content: file.content,
      mime,
      etag,
      updatedBy: actor.userId,
    });
    await audit(tx, actor, {
      action: "app.image.updated",
      targetType: "app",
      targetId: appId,
      metadata: { kind, mime, size: file.content.length },
    });
  });
  return getBranding(db, appId);
}

export async function removeImage(db: Db, actor: Actor, appId: string, kind: AppImageKind) {
  await assertApp(db, appId);
  await db.transaction(async (tx) => {
    if (await repo.deleteImage(tx, appId, kind)) {
      await audit(tx, actor, {
        action: "app.image.removed",
        targetType: "app",
        targetId: appId,
        metadata: { kind },
      });
    }
  });
  return getBranding(db, appId);
}

export type Showcase = {
  clientId: string;
  appName: string;
  headline: string | null;
  body: string | null;
  colorFrom: string | null;
  colorTo: string | null;
  logo?: { etag: string };
  preview?: { etag: string };
};

/**
 * What the sign-in page shows for the app that started the login: null for an unknown or
 * inactive app (the page then uses the generic Monexa showcase). Colours are re-checked here,
 * so only `#rrggbb` ever reaches the template whatever is in the database.
 */
export async function resolveShowcase(db: Db, clientId: unknown): Promise<Showcase | null> {
  if (typeof clientId !== "string" || clientId === "" || clientId.length > 100) return null;
  const row = await repo.findShowcaseRow(db, clientId);
  if (!row) return null;
  const safe = (c: string | null | undefined) => (c && HEX.test(c) ? c : null);
  const from = safe(row.text?.colorFrom);
  const to = safe(row.text?.colorTo);
  return {
    clientId,
    appName: row.app.name,
    headline: row.text?.headline ?? null,
    body: row.text?.body ?? null,
    colorFrom: from,
    colorTo: to,
    ...(row.images.logo ? { logo: { etag: row.images.logo.etag } } : {}),
    ...(row.images.preview ? { preview: { etag: row.images.preview.etag } } : {}),
  };
}
