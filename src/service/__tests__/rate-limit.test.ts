import { enableApp, seedOrg } from "../../__tests__/fixtures.js";
import { bootService, type ServiceHarness } from "./harness.js";

let h: ServiceHarness;
beforeAll(async () => {
  h = await bootService({ RATE_LIMIT_MAX: "2" });
});
afterAll(() => h.close());

it("counts service calls per organization: one app server calls for all of them", async () => {
  const { app, call } = await h.serviceApp("members:manage");
  const orgs = [await seedOrg(h.db), await seedOrg(h.db)];
  for (const org of orgs) await enableApp(h.db, org.id, app.id);
  const [busy, quiet] = orgs.map((o) => o.id) as [string, string];
  const status = async (org: string) => (await call("GET", org, "/members")).statusCode;

  expect([await status(busy), await status(busy), await status(busy)]).toEqual([200, 200, 429]);
  expect(await status(quiet)).toBe(200);
});
