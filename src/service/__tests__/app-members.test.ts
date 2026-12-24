import { and, eq } from "drizzle-orm";
import {
  addMember,
  assignRole,
  enableApp,
  getUser,
  seedApp,
  seedOrg,
  seedRole,
  seedUser,
} from "../../__tests__/fixtures.js";
import { activityOf, allActivity, MISSING_ID } from "../../admin/__tests__/harness.js";
import {
  memberRoles,
  memberships,
  oidcStore,
  orgAppSuspendedMembers,
  roles,
  users,
} from "../../db/schema/index.js";
import { setMemberLimit } from "../../members/member-limits.js";
import { verifyPassword } from "../../users/passwords.js";
import { bootService, type ServiceHarness } from "./harness.js";

let h: ServiceHarness;
beforeAll(async () => {
  h = await bootService();
});
afterAll(() => h.close());

type User = Awaited<ReturnType<typeof seedUser>>;

/** A shop: an org with the calling app, its owner (the actor), and a second app beside it. */
async function scenario() {
  const { app, call, tokenFor } = await h.serviceApp("members:manage");
  const org = await seedOrg(h.db);
  await enableApp(h.db, org.id, app.id);
  const owner = await seedRole(h.db, app.id, "Pemilik");
  const cashier = await seedRole(h.db, app.id, "Kasir");
  const other = await seedApp(h.db);
  await enableApp(h.db, org.id, other.id);
  const otherRole = await seedRole(h.db, other.id, "Lain");
  const person = async (roleIds: string[], v: Parameters<typeof seedUser>[1] = {}) => {
    const user = await seedUser(h.db, { createdInOrgId: org.id, ...v });
    await addMember(h.db, user.id, org.id);
    for (const id of roleIds) await assignRole(h.db, user.id, org.id, id);
    return user;
  };
  const actor = await person([owner.id]);
  const act = (user: User, verb: string, body: object = {}, by: string = actor.id) =>
    call("POST", org.id, `/members/${user.id}/${verb}`, { actor_user_id: by, ...body });
  const add = (body: object) =>
    call("POST", org.id, "/members", {
      actor_user_id: actor.id,
      name: "Budi",
      role_ids: [cashier.id],
      ...body,
    });
  const setRoles = (user: User, role_ids: string[], by: string = actor.id) =>
    call("PUT", org.id, `/members/${user.id}/roles`, { actor_user_id: by, role_ids });
  const list = async () => (await call("GET", org.id, "/members")).json().data.items;
  const rolesOf = async (user: User) =>
    (
      await h.db
        .select()
        .from(memberRoles)
        .where(and(eq(memberRoles.orgId, org.id), eq(memberRoles.userId, user.id)))
    )
      .map((r) => r.roleId)
      .sort();
  const membershipOf = (user: User) =>
    h.db
      .select()
      .from(memberships)
      .where(and(eq(memberships.orgId, org.id), eq(memberships.userId, user.id)));
  const ids = { owner: owner.id, cashier: cashier.id, other: otherRole.id };
  return {
    app,
    other,
    call,
    tokenFor,
    org,
    ids,
    actor,
    person,
    act,
    add,
    setRoles,
    list,
    rolesOf,
    membershipOf,
  };
}

const reason = (res: { json(): { data?: { reason?: string } } }) => res.json().data?.reason;

describe("list", () => {
  it("shows only people of this app, with only its roles", async () => {
    const s = await scenario();
    const both = await s.person([s.ids.cashier, s.ids.other]);
    await s.person([s.ids.other]);
    await s.person([]);
    const items = await s.list();
    expect(items.map((m: { user_id: string }) => m.user_id).sort()).toEqual(
      [s.actor.id, both.id].sort()
    );
    expect(items.find((m: { user_id: string }) => m.user_id === both.id)).toEqual({
      user_id: both.id,
      name: both.name,
      email: both.email,
      roles: [{ id: s.ids.cashier, name: "Kasir" }],
      permissions: [],
      active: true,
      can_reset_password: false,
    });
  });

  it("gives each active person the permissions of the app's roles they hold", async () => {
    const s = await scenario();
    const pm = await seedRole(h.db, s.app.id, "PM", ["project:manage", "project:view"]);
    const sales = await seedRole(h.db, s.app.id, "Marketing", [
      "project.intake:manage",
      "project:view",
    ]);
    const foreign = await seedRole(h.db, s.other.id, "Asing", ["foreign:all"]);
    const both = await s.person([pm.id, sales.id, foreign.id]);
    const gone = await s.person([sales.id]);
    expect((await s.act(gone, "deactivate")).statusCode).toBe(200);
    const items = await s.list();
    const of = (id: string) => items.find((m: { user_id: string }) => m.user_id === id);
    expect(of(both.id).permissions).toEqual([
      "project.intake:manage",
      "project:manage",
      "project:view",
    ]);
    expect(of(gone.id)).toMatchObject({ active: false, permissions: [] });
  });

  it("lists this app's roles", async () => {
    const s = await scenario();
    const res = await s.call("GET", s.org.id, "/roles");
    expect(res.json().data.items).toEqual([
      { id: s.ids.cashier, name: "Kasir", description: "", permissions: [] },
      { id: s.ids.owner, name: "Pemilik", description: "", permissions: [] },
    ]);
  });

  it("roles list each role's permissions", async () => {
    const s = await scenario();
    const staff = await seedRole(h.db, s.app.id, "Admin Toko", [
      "shop.staff:manage",
      "shop.order:view",
    ]);
    const res = await s.call("GET", s.org.id, "/roles");
    const item = res.json().data.items.find((r: { id: string }) => r.id === staff.id);
    expect(item.permissions).toEqual(["shop.order:view", "shop.staff:manage"]);
    const bare = res.json().data.items.find((r: { id: string }) => r.id === s.ids.cashier);
    expect(bare.permissions).toEqual([]);
  });
});

describe("add", () => {
  it("creates an account with a temporary password, returned once", async () => {
    const s = await scenario();
    const res = await s.add({ email: `NEW-${s.app.clientId}@example.com` });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const { member, created, temporary_password } = res.json().data;
    expect(created).toBe(true);
    expect(member).toMatchObject({
      name: "Budi",
      email: `new-${s.app.clientId}@example.com`,
      roles: [{ id: s.ids.cashier, name: "Kasir" }],
      active: true,
      can_reset_password: true,
    });
    const user = await getUser(h.db, member.user_id);
    expect(user.mustChangePassword).toBe(true);
    expect(await verifyPassword(user.passwordHash ?? "", temporary_password)).toBe(true);
    const log = (await activityOf(h.db, "service.member.added")).filter(
      (r) => r.targetId === member.user_id
    );
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ actorUserId: s.actor.id, orgId: s.org.id });
    expect(JSON.stringify(await allActivity(h.db))).not.toContain(temporary_password);
  });

  it("adds an existing account as it is", async () => {
    const s = await scenario();
    const user = await seedUser(h.db, { name: "Nama Asli", passwordHash: "kept" });
    const { created, temporary_password } = (await s.add({ email: user.email })).json().data;
    expect({ created, temporary_password }).toEqual({ created: false });
    expect(await getUser(h.db, user.id)).toMatchObject({ name: "Nama Asli", passwordHash: "kept" });
    expect(await s.rolesOf(user)).toEqual([s.ids.cashier]);
  });

  it("refuses an account another org made that its owner has not taken over yet", async () => {
    const [a, b] = [await scenario(), await scenario()];
    const email = `shared-${a.app.clientId}@example.com`;
    const made = await a.add({ email });
    expect(made.json().data.created).toBe(true);
    const { user_id } = made.json().data.member;

    const refused = await b.add({ email });
    expect(refused.statusCode).toBe(409);
    expect(reason(refused)).toBe("account_unclaimed");
    expect(await b.membershipOf({ id: user_id } as User)).toEqual([]);

    // Its own org may give it back, and anyone may add it once a password of its own is set.
    await a.act({ id: user_id } as User, "remove");
    expect((await a.add({ email })).statusCode).toBe(200);
    await h.db.update(users).set({ mustChangePassword: false }).where(eq(users.id, user_id));
    expect((await b.add({ email })).statusCode).toBe(200);
  });

  it("gives this app to a member of another one, keeping that one", async () => {
    const s = await scenario();
    const user = await s.person([s.ids.other]);
    expect((await s.add({ email: user.email })).statusCode).toBe(200);
    expect(await s.rolesOf(user)).toEqual([s.ids.cashier, s.ids.other].sort());
  });

  it("refuses who is already here, suspended, or switched off", async () => {
    const s = await scenario();
    const here = await s.person([s.ids.cashier]);
    expect(reason(await s.add({ email: here.email }))).toBe("member_exists");
    await s.act(here, "deactivate");
    const suspended = await s.add({ email: here.email });
    expect(suspended.statusCode).toBe(409);
    expect(reason(suspended)).toBe("member_suspended");
    const off = await seedUser(h.db);
    await addMember(h.db, off.id, s.org.id, false);
    expect(reason(await s.add({ email: off.email }))).toBe("member_inactive");
    const gone = await seedUser(h.db, { isActive: false });
    expect(reason(await s.add({ email: gone.email }))).toBe("user_inactive");
  });

  it("takes only this app's roles, at least one", async () => {
    const s = await scenario();
    const email = `r-${s.app.clientId}@example.com`;
    const foreign = await s.add({ email, role_ids: [s.ids.cashier, s.ids.other] });
    expect(foreign.statusCode).toBe(422);
    expect(reason(foreign)).toBe("unknown_role");
    expect((await s.add({ email, role_ids: [] })).statusCode).toBeGreaterThanOrEqual(400);
    expect((await s.list()).length).toBe(1);
  });
});

describe("roles", () => {
  it("replaces this app's roles only", async () => {
    const s = await scenario();
    const user = await s.person([s.ids.cashier, s.ids.other]);
    const res = await s.setRoles(user, [s.ids.owner]);
    expect(res.json().data.roles).toEqual([{ id: s.ids.owner, name: "Pemilik" }]);
    expect(await s.rolesOf(user)).toEqual([s.ids.owner, s.ids.other].sort());
    expect((await s.setRoles(user, [s.ids.other])).statusCode).toBe(422);
  });

  it("changes a suspended person's kept roles and leaves them suspended", async () => {
    const s = await scenario();
    const user = await s.person([s.ids.cashier]);
    await s.act(user, "deactivate");
    const res = await s.setRoles(user, [s.ids.owner]);
    expect(res.json().data).toMatchObject({
      active: false,
      roles: [{ id: s.ids.owner, name: "Pemilik" }],
    });
    expect(await s.rolesOf(user)).toEqual([]);
  });
});

describe("suspend and restore", () => {
  it("cuts this app only, and gives the same roles back", async () => {
    const s = await scenario();
    const user = await s.person([s.ids.cashier, s.ids.other]);
    const grant = (id: string, clientId: string) => ({
      id: `${id}-${user.id}`,
      kind: "Grant",
      payload: { clientId },
      userId: user.id,
      orgId: s.org.id,
    });
    await h.db.insert(oidcStore).values([grant("a", s.app.clientId), grant("b", s.other.clientId)]);
    const off = await s.act(user, "deactivate");
    expect(off.json().data).toMatchObject({
      active: false,
      roles: [{ id: s.ids.cashier, name: "Kasir" }],
    });
    expect(await s.rolesOf(user)).toEqual([s.ids.other]);
    const left = await h.db.select().from(oidcStore).where(eq(oidcStore.userId, user.id));
    expect(left.map((g) => g.id)).toEqual([`b-${user.id}`]);
    expect((await s.list()).map((m: { active: boolean }) => m.active).sort()).toEqual([
      false,
      true,
    ]);

    expect((await s.act(user, "activate")).json().data.active).toBe(true);
    expect(await s.rolesOf(user)).toEqual([s.ids.cashier, s.ids.other].sort());
  });

  it("restores the roles that still exist, and asks for one when none do", async () => {
    const s = await scenario();
    const user = await s.person([s.ids.cashier]);
    await s.act(user, "deactivate");
    await h.db.delete(roles).where(eq(roles.id, s.ids.cashier));
    const res = await s.act(user, "activate");
    expect(res.statusCode).toBe(422);
    expect(reason(res)).toBe("unknown_role");
    await s.setRoles(user, [s.ids.owner]);
    expect((await s.act(user, "activate")).statusCode).toBe(200);
    expect(await s.rolesOf(user)).toEqual([s.ids.owner]);
  });

  it("counts a person given a role elsewhere meanwhile as active", async () => {
    const s = await scenario();
    const user = await s.person([s.ids.cashier]);
    await s.act(user, "deactivate");
    await assignRole(h.db, user.id, s.org.id, s.ids.owner);
    const row = (await s.list()).find((m: { user_id: string }) => m.user_id === user.id);
    expect(row).toMatchObject({ active: true, roles: [{ id: s.ids.owner, name: "Pemilik" }] });
    await s.act(user, "activate");
    expect(await s.rolesOf(user)).toEqual([s.ids.owner]);
  });

  it("forgets an old suspension when an active person's roles are changed", async () => {
    const s = await scenario();
    const user = await s.person([s.ids.cashier]);
    await s.act(user, "deactivate");
    await assignRole(h.db, user.id, s.org.id, s.ids.owner);
    expect((await s.setRoles(user, [s.ids.cashier])).statusCode).toBe(200);
    const kept = await h.db
      .select()
      .from(orgAppSuspendedMembers)
      .where(eq(orgAppSuspendedMembers.userId, user.id));
    expect(kept).toEqual([]);
  });

  it("cannot lift a membership switched off for the whole org", async () => {
    const s = await scenario();
    const user = await s.person([s.ids.cashier]);
    await h.db.update(memberships).set({ isActive: false }).where(eq(memberships.userId, user.id));
    expect(reason(await s.act(user, "activate"))).toBe("member_inactive");
  });
});

describe("remove", () => {
  it("leaves the org when nothing else ties them to it, else only this app", async () => {
    const s = await scenario();
    const only = await s.person([s.ids.cashier]);
    const both = await s.person([s.ids.cashier, s.ids.other]);
    expect((await s.act(only, "remove")).json().data).toEqual({ user_id: only.id });
    await s.act(both, "remove");
    expect(await s.membershipOf(only)).toHaveLength(0);
    expect(await s.membershipOf(both)).toHaveLength(1);
    expect(await s.rolesOf(both)).toEqual([s.ids.other]);
    expect(await s.list()).toHaveLength(1);
  });

  it("removes a suspended person and forgets the kept roles", async () => {
    const s = await scenario();
    const user = await s.person([s.ids.cashier]);
    await s.act(user, "deactivate");
    await s.act(user, "remove");
    await addMember(h.db, user.id, s.org.id);
    expect(await s.list()).toHaveLength(1);
  });
});

describe("reset password", () => {
  it("gives a new temporary password and ends every session", async () => {
    const s = await scenario();
    const user = await s.person([s.ids.cashier]);
    await h.db
      .insert(oidcStore)
      .values({ id: `s-${user.id}`, kind: "Session", payload: {}, userId: user.id });
    const res = await s.act(user, "reset-password");
    expect(res.headers["cache-control"]).toBe("no-store");
    const after = await getUser(h.db, user.id);
    expect(after.mustChangePassword).toBe(true);
    expect(await verifyPassword(after.passwordHash ?? "", res.json().data.temporary_password)).toBe(
      true
    );
    expect(await h.db.select().from(oidcStore).where(eq(oidcStore.userId, user.id))).toEqual([]);
  });

  it("is refused for an account that reaches beyond this app and org", async () => {
    const s = await scenario();
    const elsewhere = await s.person([s.ids.cashier]);
    await addMember(h.db, elsewhere.id, (await seedOrg(h.db)).id);
    const people = [
      elsewhere,
      await s.person([s.ids.cashier, s.ids.other]),
      await s.person([s.ids.cashier], { createdInOrgId: null }),
    ];
    const items = await s.list();
    for (const user of people) {
      expect((await s.act(user, "reset-password")).statusCode).toBe(403);
      const row = items.find((m: { user_id: string }) => m.user_id === user.id);
      expect(row.can_reset_password).toBe(false);
    }
  });
});

describe("who may act, and on whom", () => {
  it("refuses an actor who does not use this app here", async () => {
    const s = await scenario();
    const target = await s.person([s.ids.cashier]);
    const suspended = await s.person([s.ids.owner]);
    await s.act(suspended, "deactivate");
    const switchedOff = await s.person([s.ids.owner], { isActive: false });
    const actors = [
      MISSING_ID,
      (await seedUser(h.db)).id,
      (await s.person([s.ids.other])).id,
      suspended.id,
      switchedOff.id,
    ];
    for (const by of actors) {
      const res = await s.act(target, "remove", {}, by);
      expect(res.statusCode).toBe(403);
      expect(reason(res)).toBe("actor_not_allowed");
    }
    expect(await s.membershipOf(target)).toHaveLength(1);
  });

  it("accepts a platform admin, and protects platform admins from everyone else", async () => {
    const s = await scenario();
    const platform = await seedUser(h.db, { isPlatformAdmin: true });
    const target = await s.person([s.ids.cashier]);
    const boss = await s.person([s.ids.cashier], { isPlatformAdmin: true });
    expect((await s.act(target, "deactivate", {}, platform.id)).statusCode).toBe(200);
    for (const verb of ["deactivate", "remove", "reset-password"]) {
      expect((await s.act(boss, verb)).statusCode).toBe(403);
    }
    expect((await s.setRoles(boss, [s.ids.owner])).statusCode).toBe(403);
    expect((await s.act(boss, "deactivate", {}, platform.id)).statusCode).toBe(200);
  });

  it("never lets people change their own access", async () => {
    const s = await scenario();
    for (const verb of ["deactivate", "activate", "remove", "reset-password"]) {
      expect((await s.act(s.actor, verb)).statusCode).toBe(422);
    }
    expect((await s.setRoles(s.actor, [s.ids.cashier])).statusCode).toBe(422);
  });

  it("answers 404 for people who are not in this app here", async () => {
    const s = await scenario();
    const outsiders = [await seedUser(h.db), await s.person([s.ids.other])];
    for (const user of outsiders) {
      for (const verb of ["deactivate", "activate", "remove", "reset-password"]) {
        expect((await s.act(user, verb)).statusCode).toBe(404);
      }
      expect((await s.setRoles(user, [s.ids.cashier])).statusCode).toBe(404);
    }
  });

  it("needs the scope, a known org, and the app enabled for it", async () => {
    const s = await scenario();
    const wrong = await s.tokenFor("members:limit");
    expect((await s.call("GET", s.org.id, "/members", undefined, wrong)).statusCode).toBe(403);
    expect((await s.call("GET", MISSING_ID, "/members")).statusCode).toBe(404);
    const bare = await seedOrg(h.db);
    expect(reason(await s.call("GET", bare.id, "/members"))).toBe("app_not_enabled");
  });
});

describe("the member limit", () => {
  it("stops adding and restoring; suspending frees a seat", async () => {
    const s = await scenario();
    const user = await s.person([s.ids.cashier]);
    await setMemberLimit(h.db, s.org.id, s.app.id, { maxMembers: 2, upgradeHint: null });
    const email = `l-${s.app.clientId}@example.com`;
    const full = await s.add({ email });
    expect(full.statusCode).toBe(403);
    expect(reason(full)).toBe("member_limit");
    await s.act(user, "deactivate");
    expect((await s.add({ email })).statusCode).toBe(200);
    expect(reason(await s.act(user, "activate"))).toBe("member_limit");
    expect(await s.rolesOf(user)).toEqual([]);
  });
});
