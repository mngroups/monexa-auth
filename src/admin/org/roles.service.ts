import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import { withMemberLimits } from "../../members/member-limits.js";
import { MESSAGES_AUTH } from "../../messages.js";
import { type Actor, audit } from "../platform/common.js";
import { deleteEnabledAppRoles } from "./members.repository.js";
import { memberView, requireManageable } from "./members.service.js";
import * as repo from "./roles.repository.js";

/** Replaces the member's roles in this org's enabled apps; every role's app must be enabled for the org. */
export function setMemberRoles(
  db: Db,
  actor: Actor,
  orgId: string,
  userId: string,
  roleIds: string[]
) {
  return db.transaction(async (tx) => {
    await withMemberLimits(tx, orgId, () => applyMemberRoles(tx, actor, orgId, userId, roleIds));
    return memberView(tx, orgId, userId);
  });
}

/** `setMemberRoles` inside the caller's transaction, which checks the member limits itself. */
export async function applyMemberRoles(
  tx: Db,
  actor: Actor,
  orgId: string,
  userId: string,
  roleIds: string[]
): Promise<void> {
  const wanted = [...new Set(roleIds)];
  await requireManageable(tx, actor, orgId, userId);
  const found = await repo.rolesWithEnablement(tx, orgId, wanted);
  if (found.length !== wanted.length) throw new AppError(422, MESSAGES_AUTH.roleNotFound);
  if (found.some((r) => !r.enabled)) throw new AppError(422, MESSAGES_AUTH.roleAppNotEnabled);
  await deleteEnabledAppRoles(tx, orgId, userId);
  await repo.insertMemberRoles(tx, orgId, userId, wanted);
  await audit(tx, actor, {
    orgId,
    action: "admin.member.roles_set",
    targetType: "user",
    targetId: userId,
    metadata: { roleIds: wanted },
  });
}

/** The roles an org admin may assign: those of apps enabled for the org. */
export const listOrgRoles = (db: Db, orgId: string) => repo.orgRoles(db, orgId);
