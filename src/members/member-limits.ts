import { AppError } from "@mono/server-kit";
import { and, countDistinct, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { apps, memberRoles, memberships, orgAppMemberLimits, roles } from "../db/schema/index.js";
import { MESSAGES_AUTH } from "../messages.js";

export type MemberLimit = { maxMembers: number; upgradeHint: string | null };

/** Serialises limit checks and limit changes of one org until the transaction ends. */
async function lockOrg(tx: Db, orgId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`member-limit:${orgId}`}))`);
}

/** People with an active membership and at least one role of the app. */
export async function countAppMembers(db: Db, orgId: string, appId: string): Promise<number> {
  const [row] = await db
    .select({ total: countDistinct(memberships.userId) })
    .from(memberships)
    .innerJoin(
      memberRoles,
      and(eq(memberRoles.orgId, memberships.orgId), eq(memberRoles.userId, memberships.userId))
    )
    .innerJoin(roles, eq(roles.id, memberRoles.roleId))
    .where(
      and(eq(memberships.orgId, orgId), eq(memberships.isActive, true), eq(roles.appId, appId))
    );
  return row?.total ?? 0;
}

export async function getMemberLimit(
  db: Db,
  orgId: string,
  appId: string
): Promise<MemberLimit | null> {
  const [row] = await db
    .select({
      maxMembers: orgAppMemberLimits.maxMembers,
      upgradeHint: orgAppMemberLimits.upgradeHint,
    })
    .from(orgAppMemberLimits)
    .where(and(eq(orgAppMemberLimits.orgId, orgId), eq(orgAppMemberLimits.appId, appId)));
  return row ?? null;
}

/** Null `maxMembers` removes the limit. People already above a new limit keep their access. */
export async function setMemberLimit(
  db: Db,
  orgId: string,
  appId: string,
  { maxMembers, upgradeHint }: { maxMembers: number | null; upgradeHint: string | null }
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockOrg(tx, orgId);
    if (maxMembers === null) {
      await tx
        .delete(orgAppMemberLimits)
        .where(and(eq(orgAppMemberLimits.orgId, orgId), eq(orgAppMemberLimits.appId, appId)));
      return;
    }
    const values = { maxMembers, upgradeHint, updatedAt: new Date() };
    await tx
      .insert(orgAppMemberLimits)
      .values({ orgId, appId, ...values })
      .onConflictDoUpdate({
        target: [orgAppMemberLimits.orgId, orgAppMemberLimits.appId],
        set: values,
      });
  });
}

/**
 * Runs a change that may give people access to an app, and refuses it (403 `member_limit`) when
 * it raised an app's member count above its limit. Only growth is refused: an org already above
 * a lowered limit can still swap roles and take people off. Call it inside the transaction of
 * the change, so a refusal undoes it.
 */
export async function withMemberLimits<T>(
  tx: Db,
  orgId: string,
  change: () => Promise<T>
): Promise<T> {
  await lockOrg(tx, orgId);
  const limits = await tx
    .select({
      appId: orgAppMemberLimits.appId,
      appName: apps.name,
      maxMembers: orgAppMemberLimits.maxMembers,
      upgradeHint: orgAppMemberLimits.upgradeHint,
    })
    .from(orgAppMemberLimits)
    .innerJoin(apps, eq(apps.id, orgAppMemberLimits.appId))
    .where(eq(orgAppMemberLimits.orgId, orgId));

  const before = new Map<string, number>();
  for (const { appId } of limits) before.set(appId, await countAppMembers(tx, orgId, appId));
  const result = await change();
  for (const { appId, appName, maxMembers, upgradeHint } of limits) {
    const after = await countAppMembers(tx, orgId, appId);
    if (after > maxMembers && after > (before.get(appId) ?? 0)) {
      throw new AppError(403, MESSAGES_AUTH.memberLimit(maxMembers, appName, upgradeHint), {
        data: { reason: "member_limit" },
      });
    }
  }
  return result;
}
