import { AppError } from "@mono/server-kit";
import { logActivity } from "../activity/log.js";
import {
  deleteMembership,
  findUserByEmail,
  insertMembership,
  resetPassword,
} from "../admin/org/members.repository.js";
import { isUniqueViolation } from "../admin/platform/common.js";
import type { Db } from "../db/client.js";
import { createUserWithMembership } from "../members/create-member.js";
import { withMemberLimits } from "../members/member-limits.js";
import { MESSAGES_AUTH } from "../messages.js";
import { revokeGrants } from "../oidc/revoke.js";
import { hashPassword } from "../users/passwords.js";
import { generateTemporaryPassword } from "../users/temporary-password.js";
import * as repo from "./app-members.repository.js";
import { findMembership, findOrg, isAppEnabled } from "./provision.repository.js";

/** The app calling, the org it acts on, and (for changes) the person using it. */
export type AppScope = { appId: string; clientId: string; orgId: string };
export type ActingScope = AppScope & { actorUserId: string };

export type AppMember = {
  user_id: string;
  name: string;
  email: string;
  roles: { id: string; name: string }[];
  active: boolean;
  can_reset_password: boolean;
};

const refuse = (code: number, message: string, reason: string) =>
  new AppError(code, message, { data: { reason } });
const unknownRole = () => refuse(422, MESSAGES_AUTH.unknownRole, "unknown_role");

/** Roles held now win over a leftover suspension (an admin may have given one meanwhile). */
const isSuspended = (m: repo.AppMemberRow) => m.roleIds.length === 0;
const roleIdsOf = (m: repo.AppMemberRow) => (isSuspended(m) ? (m.keptRoleIds ?? []) : m.roleIds);

/**
 * A reset hands over the whole account, so the account must be this org's own and used by
 * nothing but this app.
 */
const canReset = (m: repo.AppMemberRow, orgId: string) =>
  m.createdInOrgId === orgId && !m.isPlatformAdmin && !m.usedElsewhere;

function toView(m: repo.AppMemberRow, orgId: string, appRoles: repo.AppRole[]): AppMember {
  const held = new Set(roleIdsOf(m));
  return {
    user_id: m.userId,
    name: m.name,
    email: m.email,
    roles: appRoles.filter((r) => held.has(r.id)).map(({ id, name }) => ({ id, name })),
    active: m.membershipActive && !isSuspended(m),
    can_reset_password: canReset(m, orgId),
  };
}

async function requireOrgApp(db: Db, { orgId, appId }: AppScope): Promise<void> {
  const org = await findOrg(db, orgId);
  if (!org?.isActive) throw new AppError(404, MESSAGES_AUTH.orgNotFound);
  if (!(await isAppEnabled(db, orgId, appId))) {
    throw refuse(403, MESSAGES_AUTH.appNotEnabledForOrg, "app_not_enabled");
  }
}

async function requireAppMember(db: Db, s: AppScope, userId: string) {
  const [member] = await repo.appMembers(db, s.orgId, s.appId, userId);
  if (!member) throw new AppError(404, MESSAGES_AUTH.userNotFound);
  return member;
}

async function viewOf(db: Db, s: AppScope, userId: string): Promise<AppMember> {
  return toView(await requireAppMember(db, s, userId), s.orgId, await repo.appRoles(db, s.appId));
}

/** A listed member also carries what their roles let them do, so the app can pick recipients. */
export type ListedAppMember = AppMember & { permissions: string[] };

export async function listAppMembers(db: Db, s: AppScope): Promise<ListedAppMember[]> {
  await requireOrgApp(db, s);
  const appRoles = await repo.appRoles(db, s.appId);
  const members = await repo.appMembers(db, s.orgId, s.appId);
  const granted = await repo.permissionsOfRoles(db, [
    ...new Set(members.flatMap((m) => m.roleIds)),
  ]);
  return members.map((m) => {
    const view = toView(m, s.orgId, appRoles);
    // Suspended or inactive people may do nothing; held roles of other apps never count.
    const permissions = view.active
      ? [...new Set(m.roleIds.flatMap((id) => granted.get(id) ?? []))].sort()
      : [];
    return { ...view, permissions };
  });
}

export async function listAppRoles(db: Db, s: AppScope): Promise<repo.AppRole[]> {
  await requireOrgApp(db, s);
  return repo.appRoles(db, s.appId);
}

/** Every given role must be the calling app's. Returns them without repeats. */
async function requireAppRoles(db: Db, appId: string, roleIds: string[]): Promise<string[]> {
  const known = new Set((await repo.appRoles(db, appId)).map((r) => r.id));
  const wanted = [...new Set(roleIds)];
  if (wanted.length === 0 || wanted.some((id) => !known.has(id))) throw unknownRole();
  return wanted;
}

/**
 * Runs a change in one transaction that checks the org, the actor and the app's member limit.
 * The actor must use this app in this org themselves, or be a platform admin: the app vouches
 * for what they may do in it, not for who they are.
 */
function acting<T>(
  db: Db,
  s: ActingScope,
  change: (tx: Db, actor: { isPlatformAdmin: boolean }) => Promise<T>
): Promise<T> {
  return db.transaction(async (tx) => {
    await requireOrgApp(tx, s);
    const actor = await repo.findActor(tx, s.orgId, s.appId, s.actorUserId);
    if (!actor?.isActive || !(actor.usesApp || actor.isPlatformAdmin)) {
      throw refuse(403, MESSAGES_AUTH.actorNotAllowed, "actor_not_allowed");
    }
    return withMemberLimits(tx, s.orgId, () => change(tx, actor));
  });
}

/** `acting` on someone who uses the app: never oneself, and a platform admin only by another. */
function changing<T>(
  db: Db,
  s: ActingScope,
  userId: string,
  change: (tx: Db, member: repo.AppMemberRow) => Promise<T>
): Promise<T> {
  return acting(db, s, async (tx, actor) => {
    const member = await requireAppMember(tx, s, userId);
    if (userId === s.actorUserId) throw new AppError(422, MESSAGES_AUTH.selfActionNotAllowed);
    if (member.isPlatformAdmin && !actor.isPlatformAdmin) {
      throw new AppError(403, MESSAGES_AUTH.platformAdminProtected);
    }
    return change(tx, member);
  });
}

const log = (
  tx: Db,
  s: ActingScope,
  userId: string,
  action: string,
  metadata: Record<string, unknown> = {}
) =>
  logActivity(tx, {
    actorUserId: s.actorUserId,
    orgId: s.orgId,
    action: `service.member.${action}`,
    targetType: "user",
    targetId: userId,
    metadata: { ...metadata, clientId: s.clientId },
  });

/**
 * Gives a person this app by email. A new account gets a temporary password, returned once; an
 * existing one keeps its name and password.
 */
export async function addAppMember(
  db: Db,
  s: ActingScope,
  input: { email: string; name: string; roleIds: string[] }
): Promise<{ member: AppMember; created: boolean; temporary_password?: string }> {
  const run = () =>
    acting(db, s, async (tx) => {
      const roleIds = await requireAppRoles(tx, s.appId, input.roleIds);
      const existing = await findUserByEmail(tx, input.email);
      let userId = existing?.id;
      let password: string | undefined;
      if (existing) {
        if (!existing.isActive) throw refuse(409, MESSAGES_AUTH.userInactive, "user_inactive");
        // Whoever made the account still knows its password, so it would let them in here.
        if (existing.mustChangePassword && existing.createdInOrgId !== s.orgId) {
          throw refuse(409, MESSAGES_AUTH.accountUnclaimed, "account_unclaimed");
        }
        const membership = await findMembership(tx, s.orgId, existing.id);
        if (membership && !membership.isActive) {
          throw refuse(409, MESSAGES_AUTH.memberInactive, "member_inactive");
        }
        const [here] = await repo.appMembers(tx, s.orgId, s.appId, existing.id);
        if (here) {
          throw isSuspended(here)
            ? refuse(409, MESSAGES_AUTH.memberSuspended, "member_suspended")
            : refuse(409, MESSAGES_AUTH.memberUsesApp, "member_exists");
        }
        if (!membership) await insertMembership(tx, s.orgId, existing.id);
      } else {
        password = generateTemporaryPassword();
        const user = await createUserWithMembership(tx, {
          orgId: s.orgId,
          email: input.email,
          name: input.name,
          passwordHash: await hashPassword(password),
          lastOrgId: s.orgId,
        });
        userId = user.id;
      }
      const id = userId as string;
      await repo.replaceAppRoles(tx, s.orgId, s.appId, id, roleIds);
      await log(tx, s, id, "added", { email: input.email, roleIds, created: !existing });
      return {
        member: await viewOf(tx, s, id),
        created: !existing,
        ...(password && { temporary_password: password }),
      };
    });
  try {
    return await run();
  } catch (error) {
    // The email or membership was created meanwhile: once more, as an existing account.
    if (!isUniqueViolation(error)) throw error;
    return run();
  }
}

/** Replaces this app's roles. A suspended person stays suspended, with the new roles kept. */
export function setAppMemberRoles(db: Db, s: ActingScope, userId: string, roleIds: string[]) {
  return changing(db, s, userId, async (tx, member) => {
    const wanted = await requireAppRoles(tx, s.appId, roleIds);
    if (isSuspended(member)) await repo.keepSuspended(tx, s.orgId, s.appId, userId, wanted);
    else {
      await repo.replaceAppRoles(tx, s.orgId, s.appId, userId, wanted);
      await repo.dropSuspension(tx, s.orgId, s.appId, userId);
    }
    await log(tx, s, userId, "roles_set", { roleIds: wanted });
    return viewOf(tx, s, userId);
  });
}

/** Takes this app away and keeps the roles for later; other apps are untouched. */
export function suspendAppMember(db: Db, s: ActingScope, userId: string) {
  return changing(db, s, userId, async (tx, member) => {
    if (!isSuspended(member)) {
      await repo.keepSuspended(tx, s.orgId, s.appId, userId, member.roleIds);
      await repo.replaceAppRoles(tx, s.orgId, s.appId, userId, []);
      await revokeGrants(tx, { userId, orgId: s.orgId, appId: s.appId });
      await log(tx, s, userId, "deactivated");
    }
    return viewOf(tx, s, userId);
  });
}

/** Gives back the kept roles that still exist. */
export function restoreAppMember(db: Db, s: ActingScope, userId: string) {
  return changing(db, s, userId, async (tx, member) => {
    if (!member.membershipActive) {
      throw refuse(409, MESSAGES_AUTH.memberInactive, "member_inactive");
    }
    if (isSuspended(member)) {
      const known = new Set((await repo.appRoles(tx, s.appId)).map((r) => r.id));
      const roleIds = roleIdsOf(member).filter((id) => known.has(id));
      if (roleIds.length === 0) throw unknownRole();
      await repo.replaceAppRoles(tx, s.orgId, s.appId, userId, roleIds);
      await log(tx, s, userId, "activated", { roleIds });
    }
    await repo.dropSuspension(tx, s.orgId, s.appId, userId);
    return viewOf(tx, s, userId);
  });
}

/** Takes this app away for good; the membership too when no other app of the org uses it. */
export function removeAppMember(db: Db, s: ActingScope, userId: string) {
  return changing(db, s, userId, async (tx) => {
    await repo.replaceAppRoles(tx, s.orgId, s.appId, userId, []);
    await repo.dropSuspension(tx, s.orgId, s.appId, userId);
    await revokeGrants(tx, { userId, orgId: s.orgId, appId: s.appId });
    if (!(await repo.usesAnyApp(tx, s.orgId, userId))) {
      await deleteMembership(tx, s.orgId, userId);
      await revokeGrants(tx, { userId, orgId: s.orgId });
    }
    await log(tx, s, userId, "removed");
    return { user_id: userId };
  });
}

/** A new temporary password, returned once; ends every session of the person. */
export function resetAppMemberPassword(db: Db, s: ActingScope, userId: string) {
  return changing(db, s, userId, async (tx, member) => {
    if (!canReset(member, s.orgId)) throw new AppError(403, MESSAGES_AUTH.appResetNotAllowed);
    const password = generateTemporaryPassword();
    await resetPassword(tx, userId, await hashPassword(password));
    await revokeGrants(tx, { userId });
    await log(tx, s, userId, "password_reset");
    return { temporary_password: password };
  });
}
