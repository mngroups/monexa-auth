import { addMember, assignRole, seedOrg, seedRole, seedUser } from "../../__tests__/fixtures.js";
import { MISSING_ID } from "../../admin/__tests__/harness.js";
import { getMemberLimit } from "../../members/member-limits.js";
import { bootService, type ServiceHarness } from "./harness.js";

const SCOPE = "members:limit";
const PATH = "/member-limit";
let h: ServiceHarness;
beforeAll(async () => {
  h = await bootService();
});
afterAll(() => h.close());

describe("/api/service/orgs/:orgId/member-limit", () => {
  it("sets and reads the calling app's limit, for an org that has not enabled the app yet", async () => {
    const { app, call } = await h.serviceApp(SCOPE);
    const org = await seedOrg(h.db);
    const empty = await call("GET", org.id, PATH);
    expect(empty.json().data).toEqual({ max_members: null, used: 0 });
    const put = await call("PUT", org.id, PATH, { max_members: 5, upgrade_hint: "x" });
    expect(put.statusCode).toBe(200);
    expect(put.json().data).toEqual({ max_members: 5, used: 0 });
    expect(await getMemberLimit(h.db, org.id, app.id)).toEqual({ maxMembers: 5, upgradeHint: "x" });

    const role = await seedRole(h.db, app.id, "Kasir");
    const user = await seedUser(h.db);
    await addMember(h.db, user.id, org.id);
    await assignRole(h.db, user.id, org.id, role.id);
    expect((await call("GET", org.id, PATH)).json().data).toEqual({ max_members: 5, used: 1 });
  });

  it("removes the limit with null", async () => {
    const { app, call } = await h.serviceApp(SCOPE);
    const org = await seedOrg(h.db);
    await call("PUT", org.id, PATH, { max_members: 5, upgrade_hint: null });
    const res = await call("PUT", org.id, PATH, { max_members: null, upgrade_hint: null });
    expect(res.json().data).toEqual({ max_members: null, used: 0 });
    expect(await getMemberLimit(h.db, org.id, app.id)).toBeNull();
  });

  it("never shows another app's limit", async () => {
    const a = await h.serviceApp(SCOPE);
    const b = await h.serviceApp(SCOPE);
    const org = await seedOrg(h.db);
    await a.call("PUT", org.id, PATH, { max_members: 5, upgrade_hint: null });
    expect((await b.call("GET", org.id, PATH)).json().data.max_members).toBeNull();
  });

  it("404 for an unknown org; refuses a bad limit or hint", async () => {
    const { call } = await h.serviceApp(SCOPE);
    const org = await seedOrg(h.db);
    const ok = { max_members: 1, upgrade_hint: null };
    expect((await call("GET", MISSING_ID, PATH)).statusCode).toBe(404);
    expect((await call("PUT", MISSING_ID, PATH, ok)).statusCode).toBe(404);
    for (const bad of [
      { max_members: -1 },
      { max_members: 1.5 },
      { upgrade_hint: "x".repeat(201) },
    ]) {
      const res = await call("PUT", org.id, PATH, { ...ok, ...bad });
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.statusCode).toBeLessThan(500);
    }
  });

  it("needs its own scope, and that scope opens nothing else", async () => {
    const { call, tokenFor } = await h.serviceApp(SCOPE);
    const org = await seedOrg(h.db);
    const provision = await tokenFor("members:provision");
    expect((await call("GET", org.id, PATH, undefined, provision)).statusCode).toBe(403);
    expect((await call("GET", org.id, PATH, undefined, null)).statusCode).toBe(401);
    const body = { email: "a@example.com", name: "A", roleName: "Kasir" };
    expect((await call("POST", org.id, "/members/provision", body)).statusCode).toBe(403);
  });
});
