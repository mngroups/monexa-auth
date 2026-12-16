import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import { createUserWithMembership } from "../../members/create-member.js";
import { withMemberLimits } from "../../members/member-limits.js";
import { MESSAGES_AUTH } from "../../messages.js";
import { newPasswordError } from "../../users/password-policy.js";
import { hashPassword } from "../../users/passwords.js";
import { type Actor, audit, violatedConstraint } from "../platform/common.js";
import * as repo from "./members.repository.js";
import { type Member, memberView } from "./members.service.js";
import { applyMemberRoles } from "./roles.service.js";

export const LOOKUP_STATUSES = ["new", "existing", "member", "self"] as const;
export type LookupStatus = (typeof LOOKUP_STATUSES)[number];

const conflict = (message: string, reason: string) =>
  new AppError(409, message, { data: { reason } });
const memberExists = () => conflict(MESSAGES_AUTH.memberExists, "member_exists");

/**
 * What adding this email would do. Only the status: an admin must not learn whose account it is.
 * `self` is a platform admin who is not a member yet.
 */
export async function lookupMember(
  db: Db,
  actor: Actor,
  orgId: string,
  email: string
): Promise<{ status: LookupStatus }> {
  const user = await repo.findUserByEmail(db, email);
  if (!user) return { status: "new" };
  if (await repo.findMember(db, orgId, user.id)) return { status: "member" };
  return { status: user.id === actor.userId ? "self" : "existing" };
}

export type AddMemberInput = {
  email: string;
  name?: string;
  username?: string;
  temporaryPassword?: string;
  roleIds: string[];
};

/**
 * Adds a person by email with their roles, all or nothing. An existing account keeps its name,
 * username and password (`created: false`); otherwise one is created with the temporary password.
 * A membership that exists is refused, never reactivated.
 */
export async function addMember(
  db: Db,
  actor: Actor,
  orgId: string,
  input: AddMemberInput,
  { canAssign }: { canAssign: boolean }
): Promise<{ member: Member; created: boolean }> {
  if (input.roleIds.length > 0 && !canAssign)
    throw new AppError(403, MESSAGES_AUTH.roleAssignNeeded);

  const run = () =>
    db.transaction(async (tx) => {
      const existing = await repo.findUserByEmail(tx, input.email);
      if (existing && (await repo.findMember(tx, orgId, existing.id))) throw memberExists();
      const user = existing ?? (await createAccount(tx, orgId, input));
      if (existing) await repo.insertMembership(tx, orgId, user.id);
      await audit(tx, actor, {
        orgId,
        action: existing ? "admin.member.added" : "admin.member.created",
        targetType: "user",
        targetId: user.id,
        metadata: { email: user.email, ...(!existing && { username: user.username }) },
      });
      if (input.roleIds.length > 0) {
        await withMemberLimits(tx, orgId, () =>
          applyMemberRoles(tx, actor, orgId, user.id, input.roleIds)
        );
      }
      return { member: await memberView(tx, orgId, user.id), created: !existing };
    });

  try {
    return await run();
  } catch (error) {
    // The email was registered meanwhile: once more, as an existing account.
    if (violatedConstraint(error) === "users_email_unique") return run().catch(refuseConflict);
    return refuseConflict(error);
  }
}

function refuseConflict(error: unknown): never {
  const constraint = violatedConstraint(error);
  if (constraint === "memberships_user_id_org_id_pk") throw memberExists();
  if (constraint === "users_username_lower_idx") {
    throw conflict(MESSAGES_AUTH.usernameTaken, "username_taken");
  }
  throw error;
}

/** The password is temporary: the user must change it at first sign-in. */
async function createAccount(tx: Db, orgId: string, input: AddMemberInput) {
  const { email, username, name, temporaryPassword } = input;
  if (!name || !temporaryPassword) throw new AppError(422, MESSAGES_AUTH.newAccountIncomplete);
  const problem = newPasswordError(temporaryPassword, temporaryPassword);
  if (problem) throw new AppError(422, problem);
  const passwordHash = await hashPassword(temporaryPassword);
  return createUserWithMembership(tx, { orgId, email, username, name, passwordHash });
}
