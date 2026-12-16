import { and, eq } from "drizzle-orm";
import { addMember, enableApp, seedApp, seedRole, seedUser } from "../../../__tests__/fixtures.js";
import { memberships } from "../../../db/schema/index.js";
import { activityOf, MISSING_ID, mintToken } from "../../__tests__/harness.js";
import { bootOrg, ORG_PERMISSIONS, type OrgHarness } from "../../org/__tests__/harness.js";

let h: OrgHarness;
let platformToken: string;
beforeAll(async () => {
  h = await bootOrg();
  // Signed in to org A; every call below targets org B by path.
  platformToken = await mintToken(h.env, { sub: h.user.id, orgId: h.orgA.id });
});
afterAll(async () => h.close());

type Method = "GET" | "POST" | "PUT" | "DELETE";
const platform = (method: Method, url: string, payload?: object, bearer = platformToken) =>
  h.app.inject({
    method,
    url: `/api/admin/platform/orgs${url}`,
    payload,
    headers: { authorization: `Bearer ${bearer}` },
  });
const isMember = async (userId: string, orgId: string) =>
  (
    await h.db
      .select()
      .from(memberships)
      .where(and(eq(memberships.userId, userId), eq(memberships.orgId, orgId)))
  ).length === 1;

describe("platform member routes", () => {
  it("manages the members of the org in the path, not the token's org", async () => {
    const user = await seedUser(h.db);
    const res = await platform("POST", `/${h.orgB.id}/members/existing`, { email: user.email });
    expect(res.statusCode).toBe(200);
    expect(await isMember(user.id, h.orgB.id)).toBe(true);
    expect(await isMember(user.id, h.orgA.id)).toBe(false);
    const rows = (await activityOf(h.db, "admin.member.added")).filter(
      (r) => r.targetId === user.id
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ orgId: h.orgB.id, actorUserId: h.user.id });

    const ids = async (orgId: string) =>
      (await platform("GET", `/${orgId}/members`))
        .json()
        .data.items.map((m: { userId: string }) => m.userId);
    expect(await ids(h.orgB.id)).toContain(user.id);
    expect(await ids(h.orgA.id)).not.toContain(user.id);
  });

  it("covers create, roles, activation, password reset and removal", async () => {
    const org = `/${h.orgB.id}`;
    const app = await seedApp(h.db, { name: "Commerce" });
    await enableApp(h.db, h.orgB.id, app.id);
    const role = await seedRole(h.db, app.id, "Kasir");

    const created = await platform("POST", `${org}/members`, {
      email: "path@example.com",
      name: "Path",
      temporaryPassword: "temp-pass-123",
    });
    expect(created.statusCode).toBe(200);
    const member = `${org}/members/${created.json().data.userId}`;

    const roles = await platform("GET", `${org}/roles`);
    expect(roles.json().data.map((r: { id: string }) => r.id)).toEqual([role.id]);
    const set = await platform("PUT", `${member}/roles`, { roleIds: [role.id] });
    expect(set.json().data.roles).toEqual([
      { id: role.id, name: "Kasir", appId: app.id, appName: "Commerce" },
    ]);
    expect((await platform("POST", `${member}/deactivate`)).json().data.isActive).toBe(false);
    expect((await platform("POST", `${member}/activate`)).json().data.isActive).toBe(true);
    expect(
      (await platform("POST", `${member}/reset-password`, { temporaryPassword: "temp-pass-456" }))
        .statusCode
    ).toBe(200);
    expect((await platform("DELETE", member)).statusCode).toBe(200);
    expect(await isMember(created.json().data.userId, h.orgB.id)).toBe(false);
  });

  it("answers 404 for an unknown org and for a user outside the org", async () => {
    for (const path of ["members", "roles"]) {
      expect((await platform("GET", `/${MISSING_ID}/${path}`)).statusCode).toBe(404);
    }
    // `admin` belongs to A only.
    const url = `/${h.orgB.id}/members/${h.admin.id}`;
    expect((await platform("POST", `${url}/deactivate`)).statusCode).toBe(404);
    expect((await platform("DELETE", url)).statusCode).toBe(404);
    expect((await platform("PUT", `${url}/roles`, { roleIds: [] })).statusCode).toBe(404);
    expect(await isMember(h.admin.id, h.orgA.id)).toBe(true);
  });

  it("refuses an org admin's token on every route, even for their own org", async () => {
    const token = await h.tokenFor(h.admin.id, h.orgA.id, ORG_PERMISSIONS);
    const org = `/${h.orgA.id}`;
    const member = `${org}/members/${h.admin.id}`;
    const calls: [Method, string, object?][] = [
      ["GET", `${org}/members`],
      ["POST", `${org}/members`, { email: "x@example.com", name: "X", temporaryPassword: "p" }],
      ["POST", `${org}/members/existing`, { email: "x@example.com" }],
      ["DELETE", member],
      ["POST", `${member}/activate`],
      ["POST", `${member}/deactivate`],
      ["POST", `${member}/reset-password`, { temporaryPassword: "temp-pass-123" }],
      ["GET", `${org}/roles`],
      ["PUT", `${member}/roles`, { roleIds: [] }],
    ];
    for (const [method, url, body] of calls) {
      expect((await platform(method, url, body, token)).statusCode, `${method} ${url}`).toBe(403);
    }
  });

  it("still refuses acting on yourself", async () => {
    await addMember(h.db, h.user.id, h.orgB.id);
    const me = `/${h.orgB.id}/members/${h.user.id}`;
    expect((await platform("POST", `${me}/deactivate`)).statusCode).toBe(422);
    expect((await platform("DELETE", me)).statusCode).toBe(422);
    expect((await platform("PUT", `${me}/roles`, { roleIds: [] })).statusCode).toBe(422);
  });
});
