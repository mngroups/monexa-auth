import { createServer } from "node:net";
import { createTestDb } from "../../__tests__/db.js";
import { seedClient } from "../../__tests__/fixtures.js";
import { testEnv } from "../../__tests__/helpers.js";
import { buildApp } from "../../app.js";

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

export type ServiceHarness = Awaited<ReturnType<typeof bootService>>;

/** The whole service on a real port, so apps can fetch real client_credentials tokens. */
export async function bootService(overrides: Record<string, string> = {}) {
  const { db, close: closeDb } = await createTestDb();
  const port = await freePort();
  const env = testEnv({ OIDC_ISSUER: `http://127.0.0.1:${port}`, ...overrides });
  const server = await buildApp({ env, db });
  await server.listen({ port, host: "127.0.0.1" });
  const key = Buffer.from(env.CLIENT_SECRET_KEY, "base64");

  async function tokenOf(clientId: string, secret: string, scope: string): Promise<string> {
    const res = await fetch(`${env.OIDC_ISSUER}/oidc/token`, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ grant_type: "client_credentials", scope }),
    });
    return ((await res.json()) as { access_token: string }).access_token;
  }

  /** An app allowed client_credentials, and a caller holding a token with `scope`. */
  async function serviceApp(scope: string) {
    const { app, secret } = await seedClient(db, key, { allowedGrants: ["client_credentials"] });
    const token = await tokenOf(app.clientId, secret, scope);
    const call = (
      method: "GET" | "POST" | "PUT",
      orgId: string,
      path: string,
      payload?: object,
      bearer: string | null = token
    ) =>
      server.inject({
        method,
        url: `/api/service/orgs/${orgId}${path}`,
        payload,
        headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
      });
    /** A GET on a service path that is not under one org, e.g. `/orgs`. */
    const get = (path: string, bearer: string | null = token) =>
      server.inject({
        method: "GET",
        url: `/api/service${path}`,
        headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
      });
    return { app, call, get, token, tokenFor: (s: string) => tokenOf(app.clientId, secret, s) };
  }

  const close = async () => {
    await server.close();
    await closeDb();
  };
  return { db, env, server, serviceApp, close };
}
