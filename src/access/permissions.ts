import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { appPermissions, memberRoles, rolePermissions, roles } from "../db/schema/index.js";
import { isAppOperatorPermission, isPlatformPermission } from "../permissions.js";
import {
  type AccessOptions,
  eligibleOrgs,
  isPlatformAdmin,
  isPlatformAdminOnAdminApp,
} from "./eligibility.js";

export type AccessResult =
  | { ok: true; org: { id: string; name: string; slug: string }; permissions: string[] }
  | { ok: false; reason: "no_app_access" | "org_not_eligible" };

/**
 * Chooses the org (explicit, else last used, else first eligible) and computes the token
 * permissions: role permissions for this app and org, limited to the app's catalog.
 * `platform:*` / `platform.x:*` from roles are dropped. Platform admins get `platform:all` on the
 * admin app, and on any other app only the `platform.x:*` its catalog lists.
 */
export async function resolveAccess(
  db: Db,
  p: {
    userId: string;
    appId: string;
    orgId?: string | null;
    lastOrgId?: string | null;
  } & AccessOptions
): Promise<AccessResult> {
  const orgs = await eligibleOrgs(db, p.userId, p.appId, p);
  const first = orgs[0];
  if (!first) return { ok: false, reason: "no_app_access" };

  let picked: { id: string; name: string; slug: string };
  if (p.orgId) {
    const chosen = orgs.find((o) => o.id === p.orgId);
    if (!chosen) return { ok: false, reason: "org_not_eligible" };
    picked = chosen;
  } else {
    picked = orgs.find((o) => o.id === p.lastOrgId) ?? first;
  }
  const org = { id: picked.id, name: picked.name, slug: picked.slug };

  const rows = await db
    .selectDistinct({ permission: rolePermissions.permission })
    .from(memberRoles)
    .innerJoin(roles, and(eq(roles.id, memberRoles.roleId), eq(roles.appId, p.appId)))
    .innerJoin(rolePermissions, eq(rolePermissions.roleId, roles.id))
    .innerJoin(
      appPermissions,
      and(
        eq(appPermissions.appId, p.appId),
        eq(appPermissions.permission, rolePermissions.permission)
      )
    )
    .where(and(eq(memberRoles.userId, p.userId), eq(memberRoles.orgId, org.id)));

  const permissions = rows.map((r) => r.permission).filter((s) => !isPlatformPermission(s));
  if (await isPlatformAdminOnAdminApp(db, p.userId, p.appId, p)) {
    permissions.push("platform:all");
  } else if (await isPlatformAdmin(db, p.userId)) {
    permissions.push(...(await operatorPermissions(db, p.appId)));
  }
  return { ok: true, org, permissions: permissions.sort() };
}

/** The operator permissions (`platform.x:*`) in an app's catalog. */
async function operatorPermissions(db: Db, appId: string): Promise<string[]> {
  const rows = await db
    .select({ permission: appPermissions.permission })
    .from(appPermissions)
    .where(eq(appPermissions.appId, appId));
  return rows.map((r) => r.permission).filter(isAppOperatorPermission);
}
