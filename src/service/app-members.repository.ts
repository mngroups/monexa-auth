import { and, asc, eq, inArray, ne, notInArray, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  memberRoles,
  memberships,
  rolePermissions,
  roles,
  orgAppSuspendedMembers as suspended,
  users,
} from "../db/schema/index.js";

/** Queries for `/api/service/*` member management; every one is limited to one org and one app. */

export type AppRole = { id: string; name: string; description: string; permissions: string[] };

export type AppMemberRow = {
  userId: string;
  name: string;
  email: string;
  isPlatformAdmin: boolean;
  createdInOrgId: string | null;
  membershipActive: boolean;
  /** Roles of the app held now; empty for a suspended person. */
  roleIds: string[];
  /** Roles kept while suspended; null when there is no suspension. */
  keptRoleIds: string[] | null;
  /** In another org, or holding (or keeping) a role of another app in this one. */
  usedElsewhere: boolean;
};

export async function appRoles(db: Db, appId: string): Promise<AppRole[]> {
  const rows = await db
    .select({ id: roles.id, name: roles.name, description: roles.description })
    .from(roles)
    .where(eq(roles.appId, appId))
    .orderBy(asc(roles.name), asc(roles.id));
  const permissions = await permissionsOfRoles(
    db,
    rows.map((r) => r.id)
  );
  return rows.map((r) => ({ ...r, permissions: (permissions.get(r.id) ?? []).sort() }));
}

/** Each role's permissions, for the given roles. */
export async function permissionsOfRoles(
  db: Db,
  roleIds: string[]
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (roleIds.length === 0) return out;
  const rows = await db
    .select({ roleId: rolePermissions.roleId, permission: rolePermissions.permission })
    .from(rolePermissions)
    .where(inArray(rolePermissions.roleId, roleIds));
  for (const r of rows) out.set(r.roleId, [...(out.get(r.roleId) ?? []), r.permission]);
  return out;
}

/** People with a role of the app or suspended from it, by name; one person with `userId`. */
export async function appMembers(
  db: Db,
  orgId: string,
  appId: string,
  userId?: string
): Promise<AppMemberRow[]> {
  const people = await db
    .select({
      userId: users.id,
      name: users.name,
      email: users.email,
      isPlatformAdmin: users.isPlatformAdmin,
      createdInOrgId: users.createdInOrgId,
      membershipActive: memberships.isActive,
      keptRoleIds: suspended.roleIds,
    })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .leftJoin(
      suspended,
      and(
        eq(suspended.orgId, memberships.orgId),
        eq(suspended.userId, memberships.userId),
        eq(suspended.appId, appId)
      )
    )
    .where(
      and(
        eq(memberships.orgId, orgId),
        userId ? eq(memberships.userId, userId) : undefined,
        or(
          sql`${suspended.userId} is not null`,
          inArray(
            memberships.userId,
            db
              .select({ id: memberRoles.userId })
              .from(memberRoles)
              .innerJoin(roles, eq(roles.id, memberRoles.roleId))
              .where(and(eq(memberRoles.orgId, orgId), eq(roles.appId, appId)))
          )
        )
      )
    )
    .orderBy(asc(users.name), asc(users.id));
  if (people.length === 0) return [];

  const ids = people.map((p) => p.userId);
  const held = await db
    .select({ userId: memberRoles.userId, roleId: memberRoles.roleId, appId: roles.appId })
    .from(memberRoles)
    .innerJoin(roles, eq(roles.id, memberRoles.roleId))
    .where(and(eq(memberRoles.orgId, orgId), inArray(memberRoles.userId, ids)));
  const elsewhere = new Set(
    [
      ...(await db
        .select({ userId: memberships.userId })
        .from(memberships)
        .where(and(inArray(memberships.userId, ids), ne(memberships.orgId, orgId)))),
      ...(await db
        .select({ userId: suspended.userId })
        .from(suspended)
        .where(
          and(
            eq(suspended.orgId, orgId),
            inArray(suspended.userId, ids),
            ne(suspended.appId, appId)
          )
        )),
      ...held.filter((r) => r.appId !== appId),
    ].map((r) => r.userId)
  );
  return people.map((p) => ({
    ...p,
    roleIds: held.filter((r) => r.userId === p.userId && r.appId === appId).map((r) => r.roleId),
    usedElsewhere: elsewhere.has(p.userId),
  }));
}

/** Who is acting: their account, and whether they hold a role of the app through a live membership. */
export async function findActor(db: Db, orgId: string, appId: string, userId: string) {
  const [user] = await db
    .select({ isActive: users.isActive, isPlatformAdmin: users.isPlatformAdmin })
    .from(users)
    .where(eq(users.id, userId));
  if (!user) return null;
  const [row] = await db
    .select({ roleId: memberRoles.roleId })
    .from(memberRoles)
    .innerJoin(roles, eq(roles.id, memberRoles.roleId))
    .innerJoin(
      memberships,
      and(eq(memberships.orgId, memberRoles.orgId), eq(memberships.userId, memberRoles.userId))
    )
    .where(
      and(
        eq(memberRoles.orgId, orgId),
        eq(memberRoles.userId, userId),
        eq(roles.appId, appId),
        eq(memberships.isActive, true)
      )
    )
    .limit(1);
  return { ...user, usesApp: Boolean(row) };
}

/** Replaces the person's roles of this app; other apps' roles stay. */
export async function replaceAppRoles(
  db: Db,
  orgId: string,
  appId: string,
  userId: string,
  roleIds: string[]
): Promise<void> {
  await db
    .delete(memberRoles)
    .where(
      and(
        eq(memberRoles.orgId, orgId),
        eq(memberRoles.userId, userId),
        inArray(
          memberRoles.roleId,
          db.select({ id: roles.id }).from(roles).where(eq(roles.appId, appId))
        ),
        roleIds.length > 0 ? notInArray(memberRoles.roleId, roleIds) : undefined
      )
    );
  if (roleIds.length === 0) return;
  await db
    .insert(memberRoles)
    .values(roleIds.map((roleId) => ({ orgId, userId, roleId })))
    .onConflictDoNothing();
}

export async function keepSuspended(
  db: Db,
  orgId: string,
  appId: string,
  userId: string,
  roleIds: string[]
): Promise<void> {
  await db
    .insert(suspended)
    .values({ orgId, appId, userId, roleIds })
    .onConflictDoUpdate({
      target: [suspended.orgId, suspended.appId, suspended.userId],
      set: { roleIds },
    });
}

export async function dropSuspension(
  db: Db,
  orgId: string,
  appId: string,
  userId: string
): Promise<void> {
  await db
    .delete(suspended)
    .where(
      and(eq(suspended.orgId, orgId), eq(suspended.appId, appId), eq(suspended.userId, userId))
    );
}

/** Whether any app of the org still has (or keeps) a role for the person. */
export async function usesAnyApp(db: Db, orgId: string, userId: string): Promise<boolean> {
  const [role] = await db
    .select({ id: memberRoles.roleId })
    .from(memberRoles)
    .where(and(eq(memberRoles.orgId, orgId), eq(memberRoles.userId, userId)))
    .limit(1);
  if (role) return true;
  const [kept] = await db
    .select({ id: suspended.appId })
    .from(suspended)
    .where(and(eq(suspended.orgId, orgId), eq(suspended.userId, userId)))
    .limit(1);
  return Boolean(kept);
}
