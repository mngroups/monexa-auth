import { enableApp, seedOrg } from "../../__tests__/fixtures.js";
import { bootService, type ServiceHarness } from "./harness.js";

let h: ServiceHarness;
beforeAll(async () => {
  h = await bootService();
});
afterAll(() => h.close());

describe("GET /api/service/orgs", () => {
  it("lists active orgs that enabled the calling app, by name", async () => {
    const { app, get } = await h.serviceApp("orgs:read");
    const b = await seedOrg(h.db, { name: "B" });
    const a = await seedOrg(h.db, { name: "A" });
    const c = await seedOrg(h.db, { name: "C" });
    const d = await seedOrg(h.db, { name: "D", isActive: false });
    for (const o of [b, a, d]) await enableApp(h.db, o.id, app.id);
    expect(c.id).toBeDefined();
    const res = await get("/orgs");
    expect(res.statusCode).toBe(200);
    const { items } = res.json().data;
    expect(items.map((o: { name: string }) => o.name)).toEqual(["A", "B"]);
    expect(items[0]).toEqual({ id: a.id, name: "A", slug: a.slug });
  });

  it("refuses a token without orgs:read", async () => {
    const { get } = await h.serviceApp("members:manage");
    expect((await get("/orgs")).statusCode).toBe(403);
  });

  it("refuses without a token", async () => {
    const { get } = await h.serviceApp("orgs:read");
    expect((await get("/orgs", null)).statusCode).toBe(401);
  });
});
