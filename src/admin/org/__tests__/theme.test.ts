import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedOrg, seedUser } from "../../../__tests__/fixtures.js";
import { organizations, orgThemes } from "../../../db/schema/index.js";
import { MESSAGES_AUTH } from "../../../messages.js";
import { activityOf, MISSING_ID, mintToken } from "../../__tests__/harness.js";
import { bootOrg, ORG_PERMISSIONS, type OrgHarness } from "./harness.js";

let h: OrgHarness;
let token: string;
let platformToken: string;
beforeAll(async () => {
  h = await bootOrg();
  token = await h.tokenFor(h.admin.id, h.orgA.id, [...ORG_PERMISSIONS, "org.branding:manage"]);
  const root = await seedUser(h.db, { isPlatformAdmin: true });
  platformToken = await mintToken(h.env, { sub: root.id });
});
afterAll(async () => h.close());

const DEFAULT = { mode: "light", heroColor: null };
const platform = (method: "GET" | "PUT", url: string, payload?: object) =>
  h.app.inject({
    method,
    url: `/api/admin/platform/orgs${url}`,
    payload,
    headers: { authorization: `Bearer ${platformToken}` },
  });
const served = (orgId: string) => h.app.inject({ url: `/branding/org-themes/${orgId}` });

describe("org theme (org admin)", () => {
  it("defaults to light without a colour", async () => {
    expect((await h.call("GET", "/branding", undefined, token)).json().data.theme).toEqual(DEFAULT);
    expect((await served(h.orgA.id)).json()).toEqual(DEFAULT);
  });

  it("saves the token's org theme, normalizes the colour and logs it", async () => {
    const theme = { mode: "dark", heroColor: " #E11D48 " };
    const res = await h.call("PUT", "/theme", theme, token);
    expect(res.statusCode).toBe(200);
    const saved = { mode: "dark", heroColor: "#e11d48" };
    expect(res.json().data).toEqual(saved);
    expect((await h.call("GET", "/branding", undefined, token)).json().data.theme).toEqual(saved);
    expect(await activityOf(h.db, "org.theme.updated")).toMatchObject([
      { orgId: h.orgA.id, actorUserId: h.admin.id, metadata: saved },
    ]);
    expect((await served(h.orgB.id)).json()).toEqual(DEFAULT);
  });

  it("accepts any colour, however light, and goes back to the default", async () => {
    const light = { mode: "light", heroColor: "#ffff00" };
    expect((await h.call("PUT", "/theme", light, token)).json().data).toEqual(light);
    expect((await h.call("PUT", "/theme", DEFAULT, token)).json().data).toEqual(DEFAULT);
    expect((await served(h.orgA.id)).json()).toEqual(DEFAULT);
  });

  it("refuses anything but #rrggbb, and unknown modes", async () => {
    for (const heroColor of ["red", "#fff", "#12345g", "#123456;}", ""]) {
      const res = await h.call("PUT", "/theme", { mode: "light", heroColor }, token);
      expect(res.statusCode).toBe(422);
      expect(res.json().message).toBe(MESSAGES_AUTH.colorInvalid);
    }
    const res = await h.call("PUT", "/theme", { mode: "blue", heroColor: null }, token);
    expect(res.statusCode).toBe(422);
  });

  it("needs org.branding:manage", async () => {
    expect((await h.call("PUT", "/theme", DEFAULT)).statusCode).toBe(403);
  });
});

describe("org theme (platform admin)", () => {
  it("sets any org's theme, and the list shows it", async () => {
    const org = await seedOrg(h.db, { name: "Theme Platform" });
    const theme = { mode: "dark", heroColor: "#0f766e" };
    expect((await platform("PUT", `/${org.id}/theme`, theme)).json().data).toEqual(theme);
    const listed = (await platform("GET", "?q=Theme%20Platform")).json().data.items;
    expect(listed).toMatchObject([{ id: org.id, theme }]);
  });

  it("answers 404 for an unknown org, and 403 for an org admin", async () => {
    expect((await platform("PUT", `/${MISSING_ID}/theme`, DEFAULT)).statusCode).toBe(404);
    const res = await h.app.inject({
      method: "PUT",
      url: `/api/admin/platform/orgs/${h.orgB.id}/theme`,
      payload: DEFAULT,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe("GET /branding/org-themes/:orgId", () => {
  it("is public and cacheable", async () => {
    const res = await served(h.orgB.id);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(res.headers["cache-control"]).toBe("public, max-age=300");
  });

  it("answers 404 for unknown, malformed and inactive orgs", async () => {
    const org = await seedOrg(h.db);
    await h.db.insert(orgThemes).values({ orgId: org.id, mode: "dark" });
    expect((await served(org.id)).json()).toEqual({ mode: "dark", heroColor: null });
    await h.db.update(organizations).set({ isActive: false }).where(eq(organizations.id, org.id));
    for (const id of [org.id, MISSING_ID, "not-a-uuid"]) {
      expect((await served(id)).statusCode).toBe(404);
    }
  });
});
