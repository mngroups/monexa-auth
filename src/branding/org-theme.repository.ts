import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { organizations, orgThemes, type ThemeMode } from "../db/schema/index.js";

export type OrgTheme = { mode: ThemeMode; heroColor: string | null };

const columns = { mode: orgThemes.mode, heroColor: orgThemes.heroColor };

export async function upsertTheme(db: Db, orgId: string, theme: OrgTheme, updatedBy: string) {
  const values = { ...theme, updatedBy, updatedAt: new Date() };
  await db
    .insert(orgThemes)
    .values({ orgId, ...values })
    .onConflictDoUpdate({ target: orgThemes.orgId, set: values });
}

/** The stored themes of these orgs; an org without one is absent. */
export async function themesByOrgIds(db: Db, ids: string[]): Promise<Map<string, OrgTheme>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ orgId: orgThemes.orgId, ...columns })
    .from(orgThemes)
    .where(inArray(orgThemes.orgId, ids));
  return new Map(rows.map(({ orgId, ...theme }) => [orgId, theme]));
}

/** An **active** org's theme (null: none stored); undefined when the org is unknown or inactive. */
export async function activeOrgTheme(db: Db, orgId: string): Promise<OrgTheme | null | undefined> {
  const [row] = await db
    .select({ theme: columns })
    .from(organizations)
    .leftJoin(orgThemes, eq(orgThemes.orgId, organizations.id))
    .where(and(eq(organizations.id, orgId), eq(organizations.isActive, true)));
  return row && (row.theme as OrgTheme | null);
}
