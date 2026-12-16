import { and, eq, exists, or, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { apps, orgApps, organizations, orgLogos, orgThemes } from "../db/schema/index.js";
import { type SignInColors, signInColors } from "./sign-in-colors.js";

export type Brand = { slug: string; name: string; hasLogo: boolean; colors: SignInColors | null };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function byHint(hint: unknown): SQL | undefined {
  if (typeof hint !== "string" || hint === "" || hint.length > 100) return undefined;
  return UUID.test(hint)
    ? or(eq(organizations.id, hint), eq(organizations.slug, hint))
    : eq(organizations.slug, hint);
}

/** The remembered org, only while it may use the app being opened. */
function byMemory(db: Db, q: { orgId?: string; clientId: string } | undefined): SQL | undefined {
  if (!q?.orgId) return undefined;
  const enabled = db
    .select({ one: sql`1` })
    .from(orgApps)
    .innerJoin(apps, eq(apps.id, orgApps.appId))
    .where(and(eq(orgApps.orgId, organizations.id), eq(apps.clientId, q.clientId)));
  return and(eq(organizations.id, q.orgId), exists(enabled));
}

/**
 * The org a sign-in page is branded with: the active org named by `org_hint` (id or slug), else
 * the one last signed in to in this browser. Null when there is none, or when it has neither a
 * logo nor a main colour. Independent of the user: it runs before sign-in, and both are public.
 */
export async function resolveBrand(
  db: Db,
  q: { hint: unknown; remembered?: { orgId?: string; clientId: string } }
): Promise<Brand | null> {
  for (const match of [byHint(q.hint), byMemory(db, q.remembered)]) {
    if (!match) continue;
    const [row] = await db
      .select({
        slug: organizations.slug,
        name: organizations.name,
        logoOrgId: orgLogos.orgId,
        heroColor: orgThemes.heroColor,
      })
      .from(organizations)
      .leftJoin(orgLogos, eq(orgLogos.orgId, organizations.id))
      .leftJoin(orgThemes, eq(orgThemes.orgId, organizations.id))
      .where(and(match, eq(organizations.isActive, true)));
    if (!row) continue;
    const hasLogo = row.logoOrgId !== null;
    if (!hasLogo && !row.heroColor) return null;
    const colors = row.heroColor ? signInColors(row.heroColor) : null;
    return { slug: row.slug, name: row.name, hasLogo, colors };
  }
  return null;
}
