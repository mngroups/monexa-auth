import { and, asc, count, eq, ilike, inArray, ne, or } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  apps,
  memberships,
  type OrganizationRow,
  orgApps,
  organizations,
} from "../../db/schema/index.js";
import { containsPattern, type PageQuery, paging } from "./common.js";

export async function listOrgs(db: Db, q: PageQuery & { q?: string }) {
  const where = q.q
    ? or(
        ilike(organizations.name, containsPattern(q.q)),
        ilike(organizations.slug, containsPattern(q.q))
      )
    : undefined;
  const items = await db
    .select()
    .from(organizations)
    .where(where)
    .orderBy(asc(organizations.name), asc(organizations.id))
    .limit(paging(q).limit)
    .offset(paging(q).offset);
  const [row] = await db.select({ total: count() }).from(organizations).where(where);
  return { items, total: row?.total ?? 0 };
}

export type OrgCounts = { memberCount: number; enabledAppCount: number };

/**
 * Memberships (inactive ones too) and usable apps per org: enabled for it and active, without
 * the admin app, which alone gives members nothing to work in.
 */
export async function orgCounts(
  db: Db,
  orgIds: string[],
  adminClientId: string
): Promise<Map<string, OrgCounts>> {
  const counts = new Map(orgIds.map((id) => [id, { memberCount: 0, enabledAppCount: 0 }]));
  if (orgIds.length === 0) return counts;
  const members = await db
    .select({ orgId: memberships.orgId, total: count() })
    .from(memberships)
    .where(inArray(memberships.orgId, orgIds))
    .groupBy(memberships.orgId);
  const enabled = await db
    .select({ orgId: orgApps.orgId, total: count() })
    .from(orgApps)
    .innerJoin(apps, eq(apps.id, orgApps.appId))
    .where(
      and(inArray(orgApps.orgId, orgIds), eq(apps.isActive, true), ne(apps.clientId, adminClientId))
    )
    .groupBy(orgApps.orgId);
  for (const { orgId, total } of members) {
    const entry = counts.get(orgId);
    if (entry) entry.memberCount = total;
  }
  for (const { orgId, total } of enabled) {
    const entry = counts.get(orgId);
    if (entry) entry.enabledAppCount = total;
  }
  return counts;
}

export async function findOrg(db: Db, id: string): Promise<OrganizationRow | undefined> {
  const [row] = await db.select().from(organizations).where(eq(organizations.id, id));
  return row;
}

export async function insertOrg(db: Db, v: { slug: string; name: string }) {
  const [row] = await db.insert(organizations).values(v).returning();
  return row as OrganizationRow;
}

export async function updateOrg(
  db: Db,
  id: string,
  v: Partial<{ slug: string; name: string; isActive: boolean }>
) {
  const [row] = await db
    .update(organizations)
    .set({ ...v, updatedAt: new Date() })
    .where(eq(organizations.id, id))
    .returning();
  return row;
}

export async function appExists(db: Db, appId: string): Promise<boolean> {
  const [row] = await db.select({ id: apps.id }).from(apps).where(eq(apps.id, appId));
  return Boolean(row);
}

export async function enableOrgApp(db: Db, orgId: string, appId: string): Promise<void> {
  await db.insert(orgApps).values({ orgId, appId }).onConflictDoNothing();
}

export async function disableOrgApp(db: Db, orgId: string, appId: string): Promise<boolean> {
  const removed = await db
    .delete(orgApps)
    .where(and(eq(orgApps.orgId, orgId), eq(orgApps.appId, appId)))
    .returning({ appId: orgApps.appId });
  return removed.length > 0;
}

/** Every app, with whether the org has it enabled. */
export async function appsWithEnablement(db: Db, orgId: string) {
  const rows = await db
    .select({
      appId: apps.id,
      clientId: apps.clientId,
      name: apps.name,
      isActive: apps.isActive,
      enabledAppId: orgApps.appId,
    })
    .from(apps)
    .leftJoin(orgApps, and(eq(orgApps.appId, apps.id), eq(orgApps.orgId, orgId)))
    .orderBy(asc(apps.name), asc(apps.id));
  return rows.map(({ enabledAppId, ...a }) => ({ ...a, enabled: enabledAppId !== null }));
}
