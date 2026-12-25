import { and, asc, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { orgApps, organizations } from "../db/schema/index.js";

/** Active orgs that enabled this app, by name. */
export async function listAppOrgs(
  db: Db,
  appId: string
): Promise<{ id: string; name: string; slug: string }[]> {
  return db
    .select({ id: organizations.id, name: organizations.name, slug: organizations.slug })
    .from(organizations)
    .innerJoin(orgApps, eq(orgApps.orgId, organizations.id))
    .where(and(eq(orgApps.appId, appId), eq(organizations.isActive, true)))
    .orderBy(asc(organizations.name));
}
