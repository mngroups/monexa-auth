import { createServer } from "node:net";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { decodeJwt } from "jose";
import { createTestDb } from "../../__tests__/db.js";
import {
  addMember,
  assignRole,
  enableApp,
  seedClient,
  seedOrg,
  seedRole,
  seedUser,
} from "../../__tests__/fixtures.js";
import { testEnv } from "../../__tests__/helpers.js";
import { mintToken } from "../../admin/__tests__/harness.js";
import { buildApp } from "../../app.js";
import type { Db } from "../../db/client.js";
import { activityLog, apps, memberRoles, memberships, users } from "../../db/schema/index.js";
import type { Env } from "../../env.js";
import { setMemberLimit } from "../../members/member-limits.js";
import { verifyPassword } from "../../users/passwords.js";
import { generateTemporaryPassword } from "../../users/temporary-password.js";

const SCOPE = "members:provision";
let db: Db;
let closeDb: () => Promise<void>;
let env: Env;
let key: Buffer;
let server: FastifyInstance;
let issuer: string;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

async function tokenRequest(clientId: string, secret: string, params: Record<string, string>) {
  const res = await fetch(`${issuer}/token`, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(params),
  });
  return { status: res.status, body: (await res.json()) as Record<string, string> };
}

const serviceToken = async (clientId: string, secret: string, scope = SCOPE) => {
  const res = await tokenRequest(clientId, secret, { grant_type: "client_credentials", scope });
  return res.body.access_token as string;
};

/** An app allowed client_credentials, enabled in an org, with a `Client` role. */
async function scenario() {
  const { app, secret } = await seedClient(db, key, {
    allowedGrants: ["client_credentials"],
  });
  const org = await seedOrg(db);
  await enableApp(db, org.id, app.id);
  const client = await seedRole(db, app.id, "Client", ["project.client:view"]);
  const token = await serviceToken(app.clientId, secret);
  const call = (orgId: string, payload: object, bearer: string | null = token) =>
    server.inject({
      method: "POST",
      url: `/api/service/orgs/${orgId}/members/provision`,
      payload,
      headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
    });
  const email = `klien-${app.clientId}@example.com`;
  const body = { email: email.toUpperCase(), name: "Pak Klien", roleName: "Client" };
  return { app, secret, org, client, token, call, body, email };
}

beforeAll(async () => {
  ({ db, close: closeDb } = await createTestDb());
  const port = await freePort();
  env = testEnv({ OIDC_ISSUER: `http://127.0.0.1:${port}` });
  key = Buffer.from(env.CLIENT_SECRET_KEY, "base64");
  issuer = `${env.OIDC_ISSUER}/oidc`;
  server = await buildApp({ env, db });
  await server.listen({ port, host: "127.0.0.1" });
});

afterAll(async () => {
  await server.close();
  await closeDb();
});

describe("client_credentials token issuance", () => {
  it("issues a scoped JWT to an app that allows the grant", async () => {
    const { app, secret } = await scenario();
    const res = await tokenRequest(app.clientId, secret, {
      grant_type: "client_credentials",
      scope: SCOPE,
    });
    expect(res.status).toBe(200);
    expect(res.body.scope).toBe(SCOPE);
    expect(decodeJwt(res.body.access_token)).toMatchObject({
      client_id: app.clientId,
      sub: app.clientId,
      aud: app.clientId,
      scope: SCOPE,
    });
  });

  it("refuses an app without the grant", async () => {
    const { app, secret } = await seedClient(db, key, { allowedGrants: ["password"] });
    const res = await tokenRequest(app.clientId, secret, {
      grant_type: "client_credentials",
      scope: SCOPE,
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("unauthorized_client");
  });
});

describe("requireService guard", () => {
  it("401 without or with a bad token", async () => {
    const { org, call, body } = await scenario();
    expect((await call(org.id, body, null)).statusCode).toBe(401);
    expect((await call(org.id, body, "garbage")).statusCode).toBe(401);
  });

  it("403 for a user token", async () => {
    const { org, app, call, body } = await scenario();
    const user = await seedUser(db);
    const token = await mintToken(env, {
      sub: user.id,
      clientId: app.clientId,
      orgId: org.id,
      permissions: [],
    });
    expect((await call(org.id, body, token)).statusCode).toBe(403);
  });

  it("403 without the scope", async () => {
    const { org, app, secret, call, body } = await scenario();
    const token = await serviceToken(app.clientId, secret, "openid");
    expect((await call(org.id, body, token)).statusCode).toBe(403);
  });

  it("403 once the app is inactive or loses the grant", async () => {
    const { org, app, call, body } = await scenario();
    await db
      .update(apps)
      .set({ allowedGrants: ["password"] })
      .where(eq(apps.id, app.id));
    expect((await call(org.id, body)).statusCode).toBe(403);
    await db
      .update(apps)
      .set({ allowedGrants: ["client_credentials"], isActive: false })
      .where(eq(apps.id, app.id));
    expect((await call(org.id, body)).statusCode).toBe(403);
  });
});

describe("POST /api/service/orgs/:orgId/members/provision", () => {
  it("creates the user with a temporary password, membership and role", async () => {
    const { org, app, client, call, body, email } = await scenario();
    const res = await call(org.id, body);
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data).toMatchObject({ email: email, name: "Pak Klien", created: true });
    expect(data.temporary_password).toHaveLength(16);

    const [user] = await db.select().from(users).where(eq(users.id, data.user_id));
    expect(user).toMatchObject({
      mustChangePassword: true,
      username: null,
      lastOrgId: org.id,
      createdInOrgId: org.id,
    });
    expect(await verifyPassword(user?.passwordHash as string, data.temporary_password)).toBe(true);
    const member = await db.select().from(memberships).where(eq(memberships.userId, data.user_id));
    expect(member).toMatchObject([{ orgId: org.id, isActive: true }]);
    const granted = await db.select().from(memberRoles).where(eq(memberRoles.userId, data.user_id));
    expect(granted.map((g) => g.roleId)).toEqual([client.id]);
    const log = await db.select().from(activityLog).where(eq(activityLog.targetId, data.user_id));
    expect(log).toMatchObject([
      { action: "service.member.provisioned", actorUserId: null, orgId: org.id },
    ]);
    expect(JSON.stringify(log)).not.toContain(data.temporary_password);
    expect(app.id).toBeDefined();
  });

  it("is idempotent: a repeat returns no password and changes nothing", async () => {
    const { org, call, body, email } = await scenario();
    const first = (await call(org.id, body)).json().data;
    const again = await call(org.id, { ...body, email: email });
    expect(again.statusCode).toBe(200);
    expect(again.json().data).toEqual({
      user_id: first.user_id,
      email: email,
      name: "Pak Klien",
      created: false,
    });
    const [user] = await db.select().from(users).where(eq(users.id, first.user_id));
    expect(await verifyPassword(user?.passwordHash as string, first.temporary_password)).toBe(true);
    expect(
      await db.select().from(memberRoles).where(eq(memberRoles.userId, first.user_id))
    ).toHaveLength(1);
  });

  it("survives a concurrent first-time race: both 200, one created with a password", async () => {
    const { org, call, body } = await scenario();
    const results = await Promise.all([call(org.id, body), call(org.id, body), call(org.id, body)]);
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    const datas = results.map((r) => r.json().data);
    expect(datas.filter((d) => d.created)).toHaveLength(1);
    expect(datas.filter((d) => d.temporary_password)).toHaveLength(1);
    expect(new Set(datas.map((d) => d.user_id)).size).toBe(1);
    const granted = await db
      .select()
      .from(memberRoles)
      .where(eq(memberRoles.userId, datas[0].user_id));
    expect(granted).toHaveLength(1);
  });

  it("concurrent calls for an existing user are all 200", async () => {
    const { org, call, body, email } = await scenario();
    await seedUser(db, { email });
    const results = await Promise.all([call(org.id, body), call(org.id, body)]);
    expect(results.map((r) => r.statusCode)).toEqual([200, 200]);
  });

  it("never caches the response", async () => {
    const { org, call, body } = await scenario();
    const res = await call(org.id, body);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers.pragma).toBe("no-cache");
  });

  it("adds an existing user without touching their password or other roles", async () => {
    const { org, app, client, call, body, email } = await scenario();
    const other = await seedRole(db, app.id, "Marketing");
    const existing = await seedUser(db, {
      email: email,
      name: "Lama",
      passwordHash: "keep",
    });
    await addMember(db, existing.id, org.id);
    await assignRole(db, existing.id, org.id, other.id);
    const res = await call(org.id, body);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({
      user_id: existing.id,
      email: email,
      name: "Pak Klien",
      created: false,
    });
    const roleIds = (
      await db.select().from(memberRoles).where(eq(memberRoles.userId, existing.id))
    ).map((r) => r.roleId);
    expect(roleIds.sort()).toEqual([client.id, other.id].sort());
    const [after] = await db.select().from(users).where(eq(users.id, existing.id));
    expect(after).toMatchObject({ passwordHash: "keep", mustChangePassword: false });
  });

  it("joins an existing user who is not yet in the org", async () => {
    const { org, call, body, email } = await scenario();
    const existing = await seedUser(db, { email: email });
    expect((await call(org.id, body)).statusCode).toBe(200);
    const [m] = await db
      .select()
      .from(memberships)
      .where(and(eq(memberships.userId, existing.id), eq(memberships.orgId, org.id)));
    expect(m?.isActive).toBe(true);
  });

  it("422 unknown_role, including a role of another app", async () => {
    const { org, call, body, email } = await scenario();
    const { app: otherApp } = await seedClient(db, key);
    await seedRole(db, otherApp.id, "Foreign");
    for (const roleName of ["Nope", "Foreign"]) {
      const res = await call(org.id, { ...body, roleName });
      expect(res.statusCode).toBe(422);
      expect(res.json().data).toEqual({ reason: "unknown_role" });
    }
    expect(await db.select().from(users).where(eq(users.email, email))).toEqual([]);
  });

  it("403 when the app is not enabled for the org, 404 for an unknown or inactive org", async () => {
    const { call, body, org } = await scenario();
    const bare = await seedOrg(db);
    const refused = await call(bare.id, body);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().data).toEqual({ reason: "app_not_enabled" });
    expect((await call("00000000-0000-4000-8000-0000000000ff", body)).statusCode).toBe(404);
    const dead = await seedOrg(db, { isActive: false });
    expect((await call(dead.id, body)).statusCode).toBe(404);
    expect(org.id).toBeDefined();
  });

  it("403 member_limit for someone new past the limit; someone already counted still passes", async () => {
    const { app, org, call, body, email } = await scenario();
    expect((await call(org.id, body)).statusCode).toBe(200);
    await setMemberLimit(db, org.id, app.id, { maxMembers: 1, upgradeHint: null });
    expect((await call(org.id, body)).statusCode).toBe(200);
    const res = await call(org.id, { ...body, email: `baru-${email}` });
    expect(res.statusCode).toBe(403);
    expect(res.json().data).toEqual({ reason: "member_limit" });
    expect(
      await db
        .select()
        .from(users)
        .where(eq(users.email, `baru-${email}`))
    ).toHaveLength(0);
  });

  it("409 member_inactive and user_inactive, never reactivating", async () => {
    const { org, call, body, email } = await scenario();
    const suspended = await seedUser(db, { email: email });
    await addMember(db, suspended.id, org.id, false);
    const res = await call(org.id, body);
    expect(res.statusCode).toBe(409);
    expect(res.json().data).toEqual({ reason: "member_inactive" });
    const [m] = await db.select().from(memberships).where(eq(memberships.userId, suspended.id));
    expect(m?.isActive).toBe(false);

    const gone = await seedUser(db, { email: `gone-${email}`, isActive: false });
    const res2 = await call(org.id, { ...body, email: gone.email });
    expect(res2.statusCode).toBe(409);
    expect(res2.json().data).toEqual({ reason: "user_inactive" });
  });

  it("422 on an invalid body", async () => {
    const { org, call, body } = await scenario();
    expect((await call(org.id, { ...body, email: "nope" })).statusCode).toBe(422);
    expect((await call(org.id, { ...body, name: "" })).statusCode).toBe(422);
    expect((await call(org.id, { ...body, roleName: "x".repeat(101) })).statusCode).toBe(422);
  });
});

describe("generateTemporaryPassword", () => {
  it("is 16 chars with every character class and differs per call", () => {
    const a = generateTemporaryPassword();
    expect(a).toMatch(/^[A-Za-z0-9!@#$%&*?]{16}$/);
    for (const re of [/[a-z]/, /[A-Z]/, /\d/, /[!@#$%&*?]/]) expect(a).toMatch(re);
    expect(generateTemporaryPassword()).not.toBe(a);
  });
});
