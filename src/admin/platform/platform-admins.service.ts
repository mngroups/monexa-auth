import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import type { UserRow } from "../../db/schema/index.js";
import type { Env } from "../../env.js";
import { MESSAGES_AUTH } from "../../messages.js";
import { revokeGrants } from "../../oidc/revoke.js";
import { newPasswordError } from "../../users/password-policy.js";
import { hashPassword } from "../../users/passwords.js";
import { type Actor, audit, iso, orConflict, type PageQuery } from "./common.js";
import * as repo from "./platform-admins.repository.js";

/** The user as the API shows it: never the password hash. */
export const toUser = (u: UserRow, orgs: repo.UserOrg[]) => ({
  id: u.id,
  email: u.email,
  username: u.username,
  name: u.name,
  isActive: u.isActive,
  isPlatformAdmin: u.isPlatformAdmin,
  mustChangePassword: u.mustChangePassword,
  createdAt: iso(u.createdAt),
  orgs,
});

async function userViews(db: Db, rows: UserRow[]) {
  const orgs = await repo.orgsOfUsers(
    db,
    rows.map((u) => u.id)
  );
  return rows.map((u) => toUser(u, orgs.get(u.id) ?? []));
}

async function userView(db: Db, row: UserRow) {
  return (await userViews(db, [row]))[0] as ReturnType<typeof toUser>;
}

export async function listUsers(db: Db, q: PageQuery & { q?: string }) {
  const { items, total } = await repo.listUsers(db, q);
  return { items: await userViews(db, items), page: q.page, pageSize: q.pageSize, total };
}

/** The password is temporary: the user must change it at first sign-in. */
export async function createUser(
  db: Db,
  actor: Actor,
  input: { email: string; username?: string; name: string; temporaryPassword: string }
) {
  const problem = newPasswordError(input.temporaryPassword, input.temporaryPassword);
  if (problem) throw new AppError(422, problem);
  const passwordHash = await hashPassword(input.temporaryPassword);
  return orConflict(MESSAGES_AUTH.emailTaken, () =>
    db.transaction(async (tx) => {
      const user = await repo.insertUser(tx, {
        email: input.email,
        username: input.username,
        name: input.name,
        passwordHash,
      });
      await audit(tx, actor, {
        action: "admin.user.created",
        targetType: "user",
        targetId: user.id,
        metadata: { email: user.email, username: user.username },
      });
      return userView(tx, user);
    })
  );
}

export function grantPlatformAdmin(db: Db, actor: Actor, userId: string) {
  return db.transaction(async (tx) => {
    const user = await repo.setPlatformAdmin(tx, userId, true);
    if (!user) throw new AppError(404, MESSAGES_AUTH.userNotFound);
    await audit(tx, actor, {
      action: "admin.user.platform_admin_granted",
      targetType: "user",
      targetId: userId,
    });
    return userView(tx, user);
  });
}

/**
 * Revoking also ends the user's admin-app grants (no new tokens), and the admin guard re-checks
 * `is_platform_admin` on every request, so an already-issued token loses `platform:all` at once.
 */
export function revokePlatformAdmin(db: Db, env: Env, actor: Actor, userId: string) {
  if (actor.userId === userId) throw new AppError(422, MESSAGES_AUTH.selfRevokeNotAllowed);
  return db.transaction(async (tx) => {
    const user = await repo.setPlatformAdmin(tx, userId, false);
    if (!user) throw new AppError(404, MESSAGES_AUTH.userNotFound);
    const adminAppId = await repo.findAppIdByClientId(tx, env.ADMIN_CLIENT_ID);
    if (adminAppId) await revokeGrants(tx, { userId, appId: adminAppId });
    await audit(tx, actor, {
      action: "admin.user.platform_admin_revoked",
      targetType: "user",
      targetId: userId,
    });
    return userView(tx, user);
  });
}

/** Deactivating ends every grant, refresh token and session of the user, everywhere. */
export function setUserActive(db: Db, actor: Actor, userId: string, isActive: boolean) {
  if (!isActive && actor.userId === userId) {
    throw new AppError(422, MESSAGES_AUTH.selfRevokeNotAllowed);
  }
  return db.transaction(async (tx) => {
    const user = await repo.setUserActive(tx, userId, isActive);
    if (!user) throw new AppError(404, MESSAGES_AUTH.userNotFound);
    if (!isActive) await revokeGrants(tx, { userId });
    await audit(tx, actor, {
      action: isActive ? "admin.user.activated" : "admin.user.deactivated",
      targetType: "user",
      targetId: userId,
    });
    return userView(tx, user);
  });
}

/**
 * Any user, including multi-org users and other platform admins (org admins cannot reset those),
 * never yourself. Ends every grant and session of the user.
 */
export async function resetUserPassword(
  db: Db,
  actor: Actor,
  userId: string,
  temporaryPassword: string
) {
  if (actor.userId === userId) throw new AppError(422, MESSAGES_AUTH.selfActionNotAllowed);
  const problem = newPasswordError(temporaryPassword, temporaryPassword);
  if (problem) throw new AppError(422, problem);
  const passwordHash = await hashPassword(temporaryPassword);
  return db.transaction(async (tx) => {
    const user = await repo.setTemporaryPassword(tx, userId, passwordHash);
    if (!user) throw new AppError(404, MESSAGES_AUTH.userNotFound);
    await revokeGrants(tx, { userId });
    await audit(tx, actor, {
      action: "admin.user.password_reset",
      targetType: "user",
      targetId: userId,
    });
    return userView(tx, user);
  });
}
