import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  memberRoles,
  memberships,
  orgApps,
  organizations,
  roles,
  users,
} from "../db/schema/index.js";

export async function findOrg(db: Db, orgId: string) {
  const [row] = await db
    .select({ id: organizations.id, isActive: organizations.isActive })
    .from(organizations)
    .where(eq(organizations.id, orgId));
  return row;
}

export async function isAppEnabled(db: Db, orgId: string, appId: string): Promise<boolean> {
  const [row] = await db
    .select({ appId: orgApps.appId })
    .from(orgApps)
    .where(and(eq(orgApps.orgId, orgId), eq(orgApps.appId, appId)));
  return Boolean(row);
}

/** A role of exactly this app, by name. */
export async function findAppRole(db: Db, appId: string, name: string) {
  const [row] = await db
    .select({ id: roles.id, name: roles.name })
    .from(roles)
    .where(and(eq(roles.appId, appId), eq(roles.name, name)))
    .limit(1);
  return row;
}

export async function findUserByEmail(db: Db, email: string) {
  const [row] = await db.select().from(users).where(eq(users.email, email));
  return row;
}

export async function findMembership(db: Db, orgId: string, userId: string) {
  const [row] = await db
    .select({ isActive: memberships.isActive })
    .from(memberships)
    .where(and(eq(memberships.orgId, orgId), eq(memberships.userId, userId)));
  return row;
}

export async function insertMembership(db: Db, orgId: string, userId: string) {
  await db.insert(memberships).values({ orgId, userId }).onConflictDoNothing();
}

/** Merges one role into the member's roles; never touches the others. */
export async function addMemberRole(db: Db, orgId: string, userId: string, roleId: string) {
  await db.insert(memberRoles).values({ orgId, userId, roleId }).onConflictDoNothing();
}
