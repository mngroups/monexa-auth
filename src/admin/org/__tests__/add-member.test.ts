import { count, eq } from "drizzle-orm";
import {
  addMember,
  enableApp,
  getUser,
  seedApp,
  seedRole,
  seedUser,
} from "../../../__tests__/fixtures.js";
import { memberships, users } from "../../../db/schema/index.js";
import { setMemberLimit } from "../../../members/member-limits.js";
import { MESSAGES_AUTH } from "../../../messages.js";
import { verifyPassword } from "../../../users/passwords.js";
import { activityOf, mintToken } from "../../__tests__/harness.js";
import { bootOrg, type OrgHarness } from "./harness.js";

let h: OrgHarness;
let platformToken: string;
let role: { id: string };
let offRole: { id: string };
beforeAll(async () => {
  h = await bootOrg();
  platformToken = await mintToken(h.env, { sub: h.user.id, orgId: h.orgB.id });
  const app = await seedApp(h.db, { name: "Commerce" });
  await enableApp(h.db, h.orgA.id, app.id);
  role = await seedRole(h.db, app.id, "Kasir");
  offRole = await seedRole(h.db, (await seedApp(h.db, { name: "Off" })).id, "Off");
});
afterAll(async () => h.close());

const PASSWORD = "temp-pass-123";
const userCount = async () => (await h.db.select({ n: count() }).from(users))[0]?.n;
const fresh = (email: string, v: object = {}) => ({
  email,
  name: "Orang Baru",
  temporaryPassword: PASSWORD,
  roleIds: [],
  ...v,
});

/** Both entry points act on org A: one by token, one by path. */
const entries = [
  {
    name: "org admin",
    post: (url: string, body: object) => h.call("POST", url, body),
  },
  {
    name: "platform admin",
    post: (url: string, body: object) =>
      h.app.inject({
        method: "POST",
        url: `/api/admin/platform/orgs/${h.orgA.id}${url}`,
        payload: body,
        headers: { authorization: `Bearer ${platformToken}` },
      }),
  },
];

describe.each(entries)("lookup and add as $name", ({ name, post }) => {
  const mail = (label: string) => `${label}-${name.replace(" ", "-")}@example.com`;

  it("looks up new, existing and member, and returns nothing but the status", async () => {
    const existing = await seedUser(h.db);
    const status = async (email: string) => (await post("/members/lookup", { email })).json().data;
    expect(await status(mail("nobody"))).toEqual({ status: "new" });
    expect(await status(existing.email)).toEqual({ status: "existing" });
    expect(await status(h.admin.email)).toEqual({ status: "member" });
  });

  it("finds the same person whatever the case and spaces around the email", async () => {
    const user = await seedUser(h.db, { email: mail("budi") });
    const typed = `  ${user.email.toUpperCase()} `;
    expect((await post("/members/lookup", { email: typed })).json().data.status).toBe("existing");
    const before = await userCount();
    const added = await post("/members/add", fresh(typed));
    expect(added.json().data).toMatchObject({ created: false, member: { userId: user.id } });
    expect(await userCount()).toBe(before);
  });

  it("creates an account with its membership and roles", async () => {
    const res = await post("/members/add", fresh(mail("new"), { roleIds: [role.id] }));
    expect(res.statusCode).toBe(200);
    const { member, created } = res.json().data;
    expect(created).toBe(true);
    expect(member).toMatchObject({ name: "Orang Baru", mustChangePassword: true });
    expect(member.roles.map((r: { id: string }) => r.id)).toEqual([role.id]);
    const user = await getUser(h.db, member.userId);
    expect(await verifyPassword(user.passwordHash ?? "", PASSWORD)).toBe(true);
    for (const action of ["admin.member.created", "admin.member.roles_set"]) {
      const rows = (await activityOf(h.db, action)).filter((r) => r.targetId === member.userId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.orgId).toBe(h.orgA.id);
      expect(JSON.stringify(rows)).not.toContain(PASSWORD);
    }
    expect(res.body).not.toContain(PASSWORD);
  });

  it("adds an existing account without touching its name or password", async () => {
    const user = await seedUser(h.db, { passwordHash: "kept", name: "Nama Asli" });
    const res = await post("/members/add", fresh(user.email, { roleIds: [role.id] }));
    expect(res.json().data).toMatchObject({ created: false, member: { name: "Nama Asli" } });
    expect(await getUser(h.db, user.id)).toMatchObject({
      name: "Nama Asli",
      passwordHash: "kept",
      mustChangePassword: false,
    });
  });

  it("refuses a member, also an inactive one, which stays inactive", async () => {
    const user = await seedUser(h.db);
    await addMember(h.db, user.id, h.orgA.id, false);
    const res = await post("/members/add", fresh(user.email));
    expect(res.statusCode).toBe(409);
    expect(res.json().data).toEqual({ reason: "member_exists" });
    const [row] = await h.db.select().from(memberships).where(eq(memberships.userId, user.id));
    expect(row?.isActive).toBe(false);
  });
});

describe("add, rules", () => {
  it("names a taken username and creates nothing", async () => {
    await seedUser(h.db, { username: "dipakai" });
    const before = await userCount();
    const res = await h.call(
      "POST",
      "/members/add",
      fresh("u@example.com", { username: "Dipakai" })
    );
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      message: MESSAGES_AUTH.usernameTaken,
      data: { reason: "username_taken" },
    });
    expect(await userCount()).toBe(before);
  });

  it("needs a name and a temporary password for a new account", async () => {
    const before = await userCount();
    for (const missing of [{ name: undefined }, { temporaryPassword: undefined }]) {
      const res = await h.call("POST", "/members/add", fresh("half@example.com", missing));
      expect(res.statusCode).toBe(422);
    }
    expect(await userCount()).toBe(before);
  });

  it("creates nothing when a role's app is not enabled", async () => {
    const before = await userCount();
    const body = fresh("rollback@example.com", { roleIds: [offRole.id] });
    expect((await h.call("POST", "/members/add", body)).statusCode).toBe(422);
    expect(await userCount()).toBe(before);
  });

  it("needs org.role:assign for roles, not for an empty list", async () => {
    const token = await h.tokenFor(h.admin.id, h.orgA.id, ["org.member:manage"]);
    const add = (body: object) => h.call("POST", "/members/add", body, token);
    const before = await userCount();
    expect((await add(fresh("a1@example.com", { roleIds: [role.id] }))).statusCode).toBe(403);
    expect(await userCount()).toBe(before);
    expect((await add(fresh("a1@example.com"))).statusCode).toBe(200);
  });

  it("lets an org admin add a platform admin or a deactivated account, but not give the first roles", async () => {
    const boss = await seedUser(h.db, { isPlatformAdmin: true });
    const off = await seedUser(h.db, { isActive: false });
    const add = (email: string, roleIds: string[] = []) =>
      h.call("POST", "/members/add", fresh(email, { roleIds }));
    expect((await add(boss.email, [role.id])).statusCode).toBe(403);
    expect((await add(boss.email)).statusCode).toBe(200);
    expect((await add(off.email)).json().data.member.accountActive).toBe(false);
  });

  it("lets a platform admin add themselves, without roles", async () => {
    const platform = entries[1] as (typeof entries)[number];
    const me = h.user.email;
    expect((await platform.post("/members/lookup", { email: me })).json().data.status).toBe("self");
    expect(
      (await platform.post("/members/add", fresh(me, { roleIds: [role.id] }))).statusCode
    ).toBe(422);
    expect((await platform.post("/members/add", fresh(me))).statusCode).toBe(200);
    expect((await platform.post("/members/lookup", { email: me })).json().data.status).toBe(
      "member"
    );
  });

  it("creates one account when the same new email is added twice at once", async () => {
    const [a, b] = await Promise.all([
      h.call("POST", "/members/add", fresh("race@example.com")),
      h.call("POST", "/members/add", fresh("race@example.com")),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
  });

  it("limits lookups to 30 a minute for each caller", async () => {
    const caller = await seedUser(h.db);
    await addMember(h.db, caller.id, h.orgA.id);
    const token = await h.tokenFor(caller.id, h.orgA.id);
    const look = (bearer?: string) =>
      h.call("POST", "/members/lookup", { email: "x@example.com" }, bearer);
    for (let i = 0; i < 30; i++) expect((await look(token)).statusCode).toBe(200);
    expect((await look(token)).statusCode).toBe(429);
    expect((await look()).statusCode).toBe(200);
  });
});

describe.each(entries)("the app's member limit as $name", ({ name, post }) => {
  it("refuses a person with a role past the limit and creates nothing", async () => {
    const app = await seedApp(h.db, { name: "Terbatas" });
    await enableApp(h.db, h.orgA.id, app.id);
    const limited = await seedRole(h.db, app.id, "Kasir");
    await setMemberLimit(h.db, h.orgA.id, app.id, { maxMembers: 0, upgradeHint: null });
    const email = `limit-${name.replace(" ", "-")}@example.com`;
    const before = await userCount();
    const res = await post("/members/add", fresh(email, { roleIds: [limited.id] }));
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({
      message: "Batas 0 staf untuk aplikasi Terbatas sudah tercapai.",
      data: { reason: "member_limit" },
    });
    expect(await userCount()).toBe(before);
    expect((await post("/members/add", fresh(email))).statusCode).toBe(200);
  });
});
