import { AppError } from "@mono/server-kit";
import { z } from "zod";
import { type Actor, audit } from "../admin/platform/common.js";
import type { Db } from "../db/client.js";
import { THEME_MODES } from "../db/schema/index.js";
import { MESSAGES_AUTH } from "../messages.js";
import * as repo from "./org-theme.repository.js";

/** An org's theme as the APIs carry it; `heroColor` null means the app's own colour. */
export const orgThemeSchema = z.object({
  mode: z.enum(THEME_MODES),
  heroColor: z.string().nullable(),
});

export const toTheme = (stored: repo.OrgTheme | null | undefined): repo.OrgTheme =>
  stored ?? { mode: "light", heroColor: null };

const HEX = /^#[0-9a-f]{6}$/;

/**
 * Saves an org's theme and logs it. Any colour is accepted, light ones too: apps derive
 * readable text colours from it.
 */
export async function setTheme(
  db: Db,
  actor: Actor,
  orgId: string,
  input: repo.OrgTheme
): Promise<repo.OrgTheme> {
  const heroColor = input.heroColor === null ? null : input.heroColor.trim().toLowerCase();
  if (heroColor !== null && !HEX.test(heroColor)) {
    throw new AppError(422, MESSAGES_AUTH.colorInvalid);
  }
  const theme = { mode: input.mode, heroColor };
  await db.transaction(async (tx) => {
    await repo.upsertTheme(tx, orgId, theme, actor.userId);
    await audit(tx, actor, {
      action: "org.theme.updated",
      targetType: "org",
      targetId: orgId,
      orgId,
      metadata: theme,
    });
  });
  return theme;
}
