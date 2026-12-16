import { insertUser } from "../admin/platform/platform-admins.repository.js";
import type { Db } from "../db/client.js";
import { memberships, type UserRow } from "../db/schema/index.js";

/**
 * Creates a user (who must change the password at first sign-in) and their membership in
 * `orgId`, in the caller's transaction. Shared by the admin member routes and service
 * provisioning; the account is recorded as created in `orgId`. Pass `lastOrgId` to open the new user straight into that org.
 */
export async function createUserWithMembership(
  tx: Db,
  input: {
    orgId: string;
    email: string;
    username?: string;
    name: string;
    passwordHash: string;
    lastOrgId?: string;
  }
): Promise<UserRow> {
  const { orgId, ...user } = input;
  const created = await insertUser(tx, { ...user, createdInOrgId: orgId });
  await tx.insert(memberships).values({ orgId, userId: created.id });
  return created;
}
