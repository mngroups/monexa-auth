import { AppError } from "@mono/server-kit";
import { logActivity } from "../activity/log.js";
import { isUniqueViolation, orConflict } from "../admin/platform/common.js";
import type { Db } from "../db/client.js";
import { createUserWithMembership } from "../members/create-member.js";
import { withMemberLimits } from "../members/member-limits.js";
import { MESSAGES_AUTH } from "../messages.js";
import { hashPassword } from "../users/passwords.js";
import { generateTemporaryPassword } from "../users/temporary-password.js";
import * as repo from "./provision.repository.js";

export type ProvisionInput = { email: string; name: string; roleName: string };
export type ProvisionResult = {
  user_id: string;
  email: string;
  name: string;
  created: boolean;
  temporary_password?: string;
};

const refuse = (code: number, message: string, reason: string) =>
  new AppError(code, message, { data: { reason } });

/**
 * Provisions a member of `orgId` for the calling app, in one transaction:
 * org must exist and be active (404) with the app enabled (403); the user is created with a
 * generated temporary password (returned once, `must_change_password` set) or found by email
 * (never modified); an existing membership is kept, but an inactive one or an inactive user is
 * refused (409), never reactivated; someone new past the app's member limit is refused (403);
 * the role must belong to the calling app (422) and is merged into the member's roles. Repeating the call changes nothing and returns no password.
 */
export async function provisionMember(
  db: Db,
  app: { appId: string; clientId: string },
  orgId: string,
  input: ProvisionInput
): Promise<ProvisionResult> {
  const email = input.email.toLowerCase();
  const run = () =>
    db.transaction(async (tx) => {
      const org = await repo.findOrg(tx, orgId);
      if (!org?.isActive) throw new AppError(404, MESSAGES_AUTH.orgNotFound);
      if (!(await repo.isAppEnabled(tx, orgId, app.appId))) {
        throw refuse(403, MESSAGES_AUTH.appNotEnabledForOrg, "app_not_enabled");
      }
      const role = await repo.findAppRole(tx, app.appId, input.roleName);
      if (!role) throw refuse(422, MESSAGES_AUTH.unknownRole, "unknown_role");

      let password: string | undefined;
      let user = await repo.findUserByEmail(tx, email);
      const created = !user;
      if (user) {
        if (!user.isActive) throw refuse(409, MESSAGES_AUTH.userInactive, "user_inactive");
        const membership = await repo.findMembership(tx, orgId, user.id);
        if (membership && !membership.isActive) {
          throw refuse(409, MESSAGES_AUTH.memberInactive, "member_inactive");
        }
        if (!membership) await repo.insertMembership(tx, orgId, user.id);
      } else {
        password = generateTemporaryPassword();
        user = await createUserWithMembership(tx, {
          orgId,
          email,
          name: input.name,
          passwordHash: await hashPassword(password),
          lastOrgId: orgId,
        });
      }
      const { id: userId } = user;
      await withMemberLimits(tx, orgId, () => repo.addMemberRole(tx, orgId, userId, role.id));
      await logActivity(tx, {
        actorUserId: null,
        orgId,
        action: "service.member.provisioned",
        targetType: "user",
        targetId: user.id,
        metadata: { email: user.email, role: role.name, created, clientId: app.clientId },
      });
      return {
        user_id: user.id,
        email: user.email,
        // An existing user's stored name is not echoed (no email -> identity oracle).
        name: created ? user.name : input.name,
        created,
        ...(password && { temporary_password: password }),
      };
    });
  // A concurrent first-time call for the same email may win the insert: the loser retries
  // once and takes the existing-user path, so both calls answer 200.
  try {
    return await run();
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    return orConflict(MESSAGES_AUTH.emailTaken, run);
  }
}
