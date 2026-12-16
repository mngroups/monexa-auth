import { and, eq } from "drizzle-orm";
import { createTestDb } from "../../__tests__/db.js";
import {
  addMember,
  assignRole,
  enableApp,
  seedApp,
  seedOrg,
  seedRole,
  seedUser,
} from "../../__tests__/fixtures.js";
import { setMemberRoles } from "../../admin/org/roles.service.js";
import type { Db } from "../../db/client.js";
import { memberRoles, memberships } from "../../db/schema/index.js";
import {
  countAppMembers,
  getMemberLimit,
  setMemberLimit,
  withMemberLimits,
} from "../member-limits.js";

let db: Db;
let closeDb: () => Promise<void>;
beforeAll(async () => {
  ({ db, close: closeDb } = await createTestDb());
});
afterAll(() => closeDb());

const HINT = "Naik ke paket X untuk menambah staf.";

/** An org with one app and two of its roles. */
async function scenario() {
  const org = await seedOrg(db);
  const app = await seedApp(db);
  await enableApp(db, org.id, app.id);
  const cashier = await seedRole(db, app.id, "Kasir");
  const owner = await seedRole(db, app.id, "Pemilik");
  const person = async (roleId?: string, isActive = true) => {
    const user = await seedUser(db);
    await addMember(db, user.id, org.id, isActive);
    if (roleId) await assignRole(db, user.id, org.id, roleId);
    return user;
  };
  const limit = (maxMembers: number | null) =>
    setMemberLimit(db, org.id, app.id, { maxMembers, upgradeHint: HINT });
  const give = (userId: string, roleId: string) =>
    db.transaction((tx) =>
      withMemberLimits(tx, org.id, () => assignRole(tx, userId, org.id, roleId))
    );
  const rolesOf = (userId: string) =>
    db
      .select()
      .from(memberRoles)
      .where(and(eq(memberRoles.orgId, org.id), eq(memberRoles.userId, userId)));
  return { org, app, cashier, owner, person, limit, give, rolesOf };
}

describe("countAppMembers", () => {
  it("counts active members with a role of the app only", async () => {
    const s = await scenario();
    const other = await seedApp(db);
    const otherRole = await seedRole(db, other.id, "Lain");
    const twice = await s.person(s.cashier.id);
    await assignRole(db, twice.id, s.org.id, s.owner.id);
    await s.person(s.cashier.id, false);
    await s.person();
    await s.person(otherRole.id);
    expect(await countAppMembers(db, s.org.id, s.app.id)).toBe(1);
  });
});

describe("setMemberLimit", () => {
  it("stores, replaces and removes the limit", async () => {
    const s = await scenario();
    await s.limit(1);
    await setMemberLimit(db, s.org.id, s.app.id, { maxMembers: 5, upgradeHint: null });
    expect(await getMemberLimit(db, s.org.id, s.app.id)).toEqual({
      maxMembers: 5,
      upgradeHint: null,
    });
    await s.limit(null);
    expect(await getMemberLimit(db, s.org.id, s.app.id)).toBeNull();
  });
});

describe("withMemberLimits", () => {
  it("refuses growth past the limit, naming the app and the way out", async () => {
    const s = await scenario();
    await s.limit(1);
    await s.person(s.cashier.id);
    const second = await s.person();
    await expect(s.give(second.id, s.cashier.id)).rejects.toMatchObject({
      code: 403,
      message: `Batas 1 staf untuk aplikasi ${s.app.name} sudah tercapai. ${HINT}`,
      data: { reason: "member_limit" },
    });
    expect(await s.rolesOf(second.id)).toHaveLength(0);
  });

  it("lets an org above its limit change roles and take people off", async () => {
    const s = await scenario();
    const actor = { userId: (await seedUser(db)).id, isPlatformAdmin: true };
    const first = await s.person(s.cashier.id);
    await s.person(s.cashier.id);
    await s.limit(1);
    await setMemberRoles(db, actor, s.org.id, first.id, [s.owner.id]);
    expect((await s.rolesOf(first.id)).map((r) => r.roleId)).toEqual([s.owner.id]);
    await db.transaction((tx) =>
      withMemberLimits(tx, s.org.id, () =>
        tx.update(memberships).set({ isActive: false }).where(eq(memberships.userId, first.id))
      )
    );
    expect(await countAppMembers(db, s.org.id, s.app.id)).toBe(1);
  });

  it("does nothing without a limit", async () => {
    const s = await scenario();
    for (let i = 0; i < 3; i++) await s.give((await s.person()).id, s.cashier.id);
    expect(await countAppMembers(db, s.org.id, s.app.id)).toBe(3);
  });

  it("lets only one of two simultaneous adds take the last seat", async () => {
    const s = await scenario();
    await s.limit(1);
    const actor = { userId: (await seedUser(db)).id, isPlatformAdmin: true };
    const people = [await s.person(), await s.person()];
    const results = await Promise.allSettled(
      people.map((p) => setMemberRoles(db, actor, s.org.id, p.id, [s.cashier.id]))
    );
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await countAppMembers(db, s.org.id, s.app.id)).toBe(1);
  });
});
