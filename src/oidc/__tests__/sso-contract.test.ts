import { createServer } from "node:net";
import { auth, envelope, errorHandler, MESSAGES } from "@mono/server-kit";
import { and, eq } from "drizzle-orm";
import Fastify, { type FastifyInstance } from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import { decodeJwt } from "jose";
import { createTestDb } from "../../__tests__/db.js";
import {
  addMember,
  assignRole,
  enableApp,
  getUser,
  seedClient,
  seedOrg,
  seedRole,
  seedUser,
} from "../../__tests__/fixtures.js";
import { testEnv } from "../../__tests__/helpers.js";
import { buildApp } from "../../app.js";
import { PNG } from "../../branding/__tests__/files.js";
import { resolveShowcase } from "../../branding/app-branding.service.js";
import { upsertLogo } from "../../branding/logo.repository.js";
import { upsertTheme } from "../../branding/org-theme.repository.js";
import type { Db } from "../../db/client.js";
import {
  activityLog,
  appBranding,
  appImages,
  apps as appsTable,
  memberships,
  oidcStore,
  organizations,
  users,
} from "../../db/schema/index.js";
import type { Env } from "../../env.js";
import { MESSAGES_AUTH } from "../../messages.js";
import { hashPassword } from "../../users/passwords.js";

const PASSWORD = "correct horse battery";
const CATALOG = ["example.item:view", "example.item:edit"];
const FE_CALLBACK = "https://app.example.com/auth/callback";
const FE_LOGGED_OUT = "https://app.example.com/logged-out";

let db: Db;
let closeDb: () => Promise<void>;
let env: Env;
let key: Buffer;
let server: FastifyInstance;
let origin: string;
let issuer: string;
let passwordHash: string;
const kits: FastifyInstance[] = [];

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

/** A browser: carries cookies between requests and never follows redirects on its own. */
class Browser {
  private readonly cookies = new Map<string, string>();

  async request(url: string, init: RequestInit = {}): Promise<Response> {
    const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    const res = await fetch(new URL(url, origin), {
      ...init,
      redirect: "manual",
      headers: { ...(init.headers as Record<string, string>), ...(cookie ? { cookie } : {}) },
    });
    for (const line of res.headers.getSetCookie()) {
      const [pair = "", ...attrs] = line.split(";");
      const name = pair.slice(0, pair.indexOf("=")).trim();
      const value = pair.slice(pair.indexOf("=") + 1).trim();
      const expired = attrs.some((a) => {
        const [k = "", v = ""] = a.split("=");
        return k.trim().toLowerCase() === "expires" && new Date(v) <= new Date();
      });
      if (!value || expired) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return res;
  }

  get(url: string) {
    return this.request(url);
  }

  set(name: string, value: string) {
    this.cookies.set(name, value);
  }

  /** Drops cookies by name prefix, e.g. to act as a browser from before they existed. */
  forget(prefix: string) {
    for (const name of this.cookies.keys()) {
      if (name.startsWith(prefix)) this.cookies.delete(name);
    }
  }

  post(url: string, fields: Record<string, string>) {
    return this.request(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields),
    });
  }
}

function location(res: Response): string {
  const value = res.headers.get("location");
  if (!value) throw new Error(`expected a redirect, got ${res.status}`);
  return new URL(value, origin).toString();
}

/** A Monexa backend: the real kit `auth` plugin in sso mode against monexa-auth. */
async function kitApp(clientId: string, clientSecret: string) {
  const app = Fastify({ logger: false });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(envelope);
  await app.register(errorHandler);
  await app.register(auth, {
    mode: "sso",
    issuer,
    clientId,
    clientSecret,
    redirectUris: [FE_CALLBACK],
    postLogoutRedirectUri: FE_LOGGED_OUT,
    jwksCooldownMs: 0,
  });
  kits.push(app);
  return app;
}

/** An sso app enabled in two orgs; the user is a member of both, last used org B. */
async function scenario() {
  const { app, secret } = await seedClient(
    db,
    key,
    {
      allowedGrants: ["authorization_code"],
      redirectUris: [FE_CALLBACK],
      postLogoutRedirectUris: [FE_LOGGED_OUT],
      refreshTtlSeconds: 3600,
      accessTtlSeconds: 300,
    },
    CATALOG
  );
  const orgA = await seedOrg(db, { name: "Alpha" });
  const orgB = await seedOrg(db, { name: "Beta" });
  const user = await seedUser(db, { passwordHash, lastOrgId: orgB.id });
  for (const org of [orgA, orgB]) {
    await enableApp(db, org.id, app.id);
    await addMember(db, user.id, org.id);
  }
  const viewer = await seedRole(db, app.id, "viewer", ["example.item:view"]);
  const editor = await seedRole(db, app.id, "editor", ["example.item:edit"]);
  await assignRole(db, user.id, orgA.id, viewer.id);
  await assignRole(db, user.id, orgB.id, editor.id);
  const kit = await kitApp(app.clientId, secret);
  return { app, secret, orgA, orgB, user, kit };
}

/** Kit authorize-url, then the browser opens it: the redirect to the interaction (or the FE). */
async function authorize(b: Browser, kit: FastifyInstance, extra: Record<string, string> = {}) {
  const res = await kit.inject({
    url: `/v1/auth/authorize-url?redirect_uri=${encodeURIComponent(FE_CALLBACK)}`,
  });
  expect(res.statusCode).toBe(200);
  const { url, state, code_verifier } = res.json().data;
  const target = new URL(url);
  for (const [k, v] of Object.entries(extra)) target.searchParams.set(k, v);
  const opened = await b.get(target.toString());
  expect(opened.status).toBe(303);
  return { next: location(opened), state: state as string, verifier: code_verifier as string };
}

/** Follows a finished interaction back through the provider to the FE callback; returns the code. */
async function codeFrom(b: Browser, res: Response, state: string): Promise<string> {
  let current = res;
  for (let hops = 0; hops < 5; hops++) {
    expect([302, 303]).toContain(current.status);
    const next = location(current);
    if (next.startsWith(FE_CALLBACK)) {
      const params = new URL(next).searchParams;
      expect(params.get("state")).toBe(state);
      return params.get("code") as string;
    }
    current = await b.get(next);
  }
  throw new Error("never reached the FE callback");
}

async function exchange(kit: FastifyInstance, code: string, verifier: string) {
  return kit.inject({
    method: "POST",
    url: "/v1/auth/callback",
    payload: { code, code_verifier: verifier, redirect_uri: FE_CALLBACK },
  });
}

function formAction(res: Response): string | undefined {
  const csp = res.headers.get("content-security-policy") ?? "";
  return /(?:^|;)form-action ([^;]*)/.exec(csp)?.[1];
}

function refresh(kit: FastifyInstance, refreshToken: string) {
  return kit.inject({
    method: "POST",
    url: "/v1/auth/refresh",
    payload: { refresh_token: refreshToken },
  });
}

function uidOf(interactionUrl: string): string {
  return new URL(interactionUrl).pathname.split("/").pop() as string;
}

const login = (url: string, identifier: string, password = PASSWORD) => ({
  uid: uidOf(url),
  step: "login",
  identifier,
  password,
});

beforeAll(async () => {
  ({ db, close: closeDb } = await createTestDb());
  passwordHash = await hashPassword(PASSWORD);
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  env = testEnv({ OIDC_ISSUER: origin });
  key = Buffer.from(env.CLIENT_SECRET_KEY, "base64");
  issuer = `${origin}/oidc`;
  server = await buildApp({ env, db });
  await server.listen({ port, host: "127.0.0.1" });
});

afterAll(async () => {
  await Promise.all(kits.map((k) => k.close()));
  await server.close();
  await closeDb();
});

describe("sso contract (kit auth plugin in sso mode → monexa-auth interactions)", () => {
  it("logs in, picks org B from the picker and hands the kit tokens for org B", async () => {
    const { app, orgA, orgB, user, kit } = await scenario();
    const b = new Browser();
    const { next, state, verifier } = await authorize(b, kit);
    expect(next).toMatch(new RegExp(`^${origin}/interaction/[\\w-]+$`));

    const page = await b.get(next);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    const loginHtml = await page.text();
    expect(loginHtml).toContain('name="identifier"');
    expect(loginHtml).toContain('name="password"');
    expect(loginHtml).toContain(`value="${uidOf(next)}"`);
    expect(loginHtml).toMatch(/\/assets\/monexa-theme\.css\?v=[0-9a-f]{12}"/);
    expect(loginHtml).toContain("<h1>Masuk ke akun Anda</h1>");

    const picker = await b.post(next, login(next, user.email));
    expect(picker.status).toBe(200);
    const pickerHtml = await picker.text();
    expect(pickerHtml).toContain("Alpha");
    expect(pickerHtml).toContain("Beta");
    expect(pickerHtml).toMatch(new RegExp(`value="${orgB.id}"[^>]*checked`));
    expect(pickerHtml).not.toMatch(new RegExp(`value="${orgA.id}"[^>]*checked`));

    const chosen = await b.post(next, { uid: uidOf(next), step: "select-org", org_id: orgB.id });
    const code = await codeFrom(b, chosen, state);
    await db.update(users).set({ username: "ada", name: "Ada L" }).where(eq(users.id, user.id));
    const tokens = await exchange(kit, code, verifier);
    expect(tokens.statusCode).toBe(200);
    const data = tokens.json().data;
    expect(data.refresh_expires_in).toBe(3600);
    expect(decodeJwt(data.access_token)).toMatchObject({
      name: "Ada L",
      preferred_username: "ada",
      sub: user.id,
      aud: app.clientId,
      azp: app.clientId,
      org_id: orgB.id,
      org_name: "Beta",
      permissions: ["example.item:edit"],
    });

    // The code-flow refresh token keeps the grant's org.
    await db.update(users).set({ lastOrgId: orgA.id }).where(eq(users.id, user.id));
    const refreshed = await kit.inject({
      method: "POST",
      url: "/v1/auth/refresh",
      payload: { refresh_token: data.refresh_token },
    });
    expect(refreshed.statusCode).toBe(200);
    expect(decodeJwt(refreshed.json().data.access_token)).toMatchObject({ org_id: orgB.id });

    // A renamed user shows up on the next refresh (nothing is cached).
    await db.update(users).set({ name: "Ada Lovelace" }).where(eq(users.id, user.id));
    const renamed = await kit.inject({
      method: "POST",
      url: "/v1/auth/refresh",
      payload: { refresh_token: refreshed.json().data.refresh_token },
    });
    expect(decodeJwt(renamed.json().data.access_token)).toMatchObject({
      name: "Ada Lovelace",
      preferred_username: "ada",
    });

    const [logged] = await db
      .select()
      .from(activityLog)
      .where(
        and(eq(activityLog.actorUserId, user.id), eq(activityLog.action, "auth.login.succeeded"))
      );
    expect(logged).toMatchObject({ orgId: orgB.id, metadata: { client_id: app.clientId } });
    expect((await getUser(db, user.id)).lastOrgId).toBe(orgA.id);
  });

  it("remembers the picked org as the last used one", async () => {
    const { orgA, user, kit } = await scenario();
    const b = new Browser();
    const { next, state } = await authorize(b, kit);
    await b.get(next);
    await b.post(next, login(next, user.email));
    const chosen = await b.post(next, { uid: uidOf(next), step: "select-org", org_id: orgA.id });
    await codeFrom(b, chosen, state);
    expect((await getUser(db, user.id)).lastOrgId).toBe(orgA.id);
  });

  it("skips the picker for a single-org user", async () => {
    const { orgA, kit } = await scenario();
    const loner = await seedUser(db, { passwordHash });
    await addMember(db, loner.id, orgA.id);
    const b = new Browser();
    const { next, state, verifier } = await authorize(b, kit);
    const done = await b.post(next, login(next, loner.username ?? loner.email));
    const tokens = await exchange(kit, await codeFrom(b, done, state), verifier);
    expect(decodeJwt(tokens.json().data.access_token)).toMatchObject({ org_id: orgA.id });
  });

  it("skips the picker for an eligible org_hint", async () => {
    const { orgA, user, kit } = await scenario();
    const b = new Browser();
    const { next, state, verifier } = await authorize(b, kit, { org_hint: orgA.id });
    const done = await b.post(next, login(next, user.email));
    const tokens = await exchange(kit, await codeFrom(b, done, state), verifier);
    expect(decodeJwt(tokens.json().data.access_token)).toMatchObject({ org_id: orgA.id });
  });

  it("skips the picker for an eligible org_hint given as a slug", async () => {
    const { orgA, user, kit } = await scenario();
    const b = new Browser();
    const { next, state, verifier } = await authorize(b, kit, { org_hint: orgA.slug });
    const done = await b.post(next, login(next, user.email));
    const tokens = await exchange(kit, await codeFrom(b, done, state), verifier);
    expect(decodeJwt(tokens.json().data.access_token)).toMatchObject({ org_id: orgA.id });
  });

  it("brands the login page with the hinted org's logo, and only for an active org with one", async () => {
    const { orgA, orgB, user, kit } = await scenario();
    await upsertLogo(db, {
      orgId: orgA.id,
      content: PNG,
      mime: "image/png",
      etag: "e1",
      updatedBy: user.id,
    });
    const pageFor = async (hint?: string) => {
      const b = new Browser();
      const { next } = await authorize(b, kit, hint ? { org_hint: hint } : {});
      return (await b.get(next)).text();
    };
    for (const hint of [orgA.slug, orgA.id]) {
      expect(await pageFor(hint)).toContain(`src="/branding/orgs/${orgA.slug}/logo"`);
    }
    // No logo, unknown, no hint: the default mark.
    for (const hint of [orgB.slug, "no-such-org", undefined]) {
      expect(await pageFor(hint)).not.toContain("/branding/");
    }
    await db.update(organizations).set({ isActive: false }).where(eq(organizations.id, orgA.id));
    expect(await pageFor(orgA.slug)).not.toContain("/branding/");
    await db.update(organizations).set({ isActive: true }).where(eq(organizations.id, orgA.id));
  });

  it("brands the showcase by the login's client_id, and the admin console keeps the default", async () => {
    const { app, user, kit } = await scenario();
    const page = async (k: FastifyInstance) => {
      const b = new Browser();
      const { next } = await authorize(b, k);
      return (await b.get(next)).text();
    };
    const plain = await page(kit);
    expect(plain).toContain("Satu akun untuk semua layanan Monexa.");
    expect(plain).toContain("Satu akun, semua aplikasi");
    expect(plain).not.toContain("--sc-from");

    await db.insert(appBranding).values({
      appId: app.id,
      headline: "Pantau proyek Anda",
      colorFrom: "#005a6b",
      colorTo: "#007a91",
      updatedBy: user.id,
    });
    await db.insert(appImages).values({
      appId: app.id,
      kind: "preview",
      content: PNG,
      mime: "image/png",
      size: PNG.length,
      etag: "pv1",
    });
    const branded = await page(kit);
    expect(branded).toContain("Pantau proyek Anda");
    expect(branded).toContain('style="--sc-from:#005a6b;--sc-to:#007a91"');
    expect(branded).toContain(`src="/branding/apps/${app.clientId}/preview?v=pv1"`);
    expect(branded).not.toContain("Satu akun, semua aplikasi");

    // An inactive app falls back to the default look.
    expect(await resolveShowcase(db, app.clientId)).not.toBeNull();
    await db.update(appsTable).set({ isActive: false }).where(eq(appsTable.id, app.id));
    expect(await resolveShowcase(db, app.clientId)).toBeNull();
    await db.update(appsTable).set({ isActive: true }).where(eq(appsTable.id, app.id));
  });

  it("always shows the default org logo: the sign-in pages are light only", async () => {
    const { orgA, user, kit } = await scenario();
    const logo = { orgId: orgA.id, content: PNG, mime: "image/png", updatedBy: user.id };
    await upsertLogo(db, { ...logo, etag: "e3" });
    const page = async () => {
      const b = new Browser();
      const { next } = await authorize(b, kit, { org_hint: orgA.slug });
      return (await b.get(next)).text();
    };
    const before = await page();
    expect(before).not.toContain("<source");
    expect(before).not.toContain("<picture");
    await upsertLogo(db, { ...logo, etag: "e4" }, "dark");
    const html = await page();
    expect(html).not.toContain("<source");
    expect(html).not.toContain("variant=dark");
    expect(html).toContain('<meta name="color-scheme" content="light">');
    expect(html).toContain(`<img class="brand-logo" src="/branding/orgs/${orgA.slug}/logo"`);
  });

  it("puts the brand inside the card and shows Admin Console only for the admin client", async () => {
    const { orgA, user, kit } = await scenario();
    await upsertLogo(db, {
      orgId: orgA.id,
      content: PNG,
      mime: "image/png",
      etag: "e2",
      updatedBy: user.id,
    });
    const page = async (k: FastifyInstance) => {
      const b = new Browser();
      const { next } = await authorize(b, k, { org_hint: orgA.slug });
      return (await b.get(next)).text();
    };
    const html = await page(kit);
    const card = html.slice(html.indexOf('<main class="card'), html.indexOf("</main>"));
    expect(card).toContain(`<img class="brand-logo" src="/branding/orgs/${orgA.slug}/logo"`);
    expect(html.indexOf("<main")).toBeLessThan(html.indexOf("brand-logo"));
    expect(html).not.toContain("Admin Console");

    const { secret } = await seedClient(
      db,
      key,
      {
        clientId: env.ADMIN_CLIENT_ID,
        allowedGrants: ["authorization_code"],
        redirectUris: [FE_CALLBACK],
        postLogoutRedirectUris: [FE_LOGGED_OUT],
      },
      CATALOG
    );
    const adminHtml = await page(await kitApp(env.ADMIN_CLIENT_ID, secret));
    expect(adminHtml).toContain("Admin Console");
  });

  describe("the organization's look", () => {
    const HERO = "#7c3aed";
    const brandOf = (html: string) => /<html[^>]*style="--brand:(#[0-9a-f]{6});/.exec(html)?.[1];
    const setTheme = (orgId: string, userId: string, heroColor = HERO) =>
      upsertTheme(db, orgId, { mode: "dark", heroColor }, userId);
    const loginPage = async (
      b: Browser,
      kit: FastifyInstance,
      extra: Record<string, string> = {}
    ) => {
      const { next } = await authorize(b, kit, { prompt: "login", ...extra });
      return (await b.get(next)).text();
    };
    /** A browser that has signed in to `orgId` through this app. */
    const signedIn = async (kit: FastifyInstance, email: string, orgId: string) => {
      const b = new Browser();
      const { next, state } = await authorize(b, kit, { org_hint: orgId });
      await codeFrom(b, await b.post(next, login(next, email)), state);
      return b;
    };

    it("brands the next sign-in with the organization last signed in to", async () => {
      const { orgA, user, kit } = await scenario();
      await setTheme(orgA.id, user.id);
      const logo = { orgId: orgA.id, content: PNG, mime: "image/png", updatedBy: user.id };
      await upsertLogo(db, { ...logo, etag: "look" });
      expect(brandOf(await loginPage(new Browser(), kit))).toBeUndefined();

      const html = await loginPage(await signedIn(kit, user.email, orgA.id), kit);
      expect(brandOf(html)).toBe(HERO);
      expect(html).toContain(`src="/branding/orgs/${orgA.slug}/logo"`);
    });

    it("keeps the remembered organization in a long-lived, script-proof cookie", async () => {
      const { orgA, user, kit } = await scenario();
      const b = new Browser();
      const { next } = await authorize(b, kit, { org_hint: orgA.id });
      const done = await b.post(next, login(next, user.email));
      const cookie = done.headers.getSetCookie().find((c) => c.startsWith("_monexa_org="));
      expect(cookie).toBe(
        `_monexa_org=${orgA.id}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax`
      );
    });

    it("prefers org_hint, even when the hinted organization has no look of its own", async () => {
      const { orgA, orgB, user, kit } = await scenario();
      await setTheme(orgA.id, user.id);
      const b = await signedIn(kit, user.email, orgA.id);
      expect(brandOf(await loginPage(b, kit, { org_hint: orgB.slug }))).toBeUndefined();
      await setTheme(orgB.id, user.id, "#be123c");
      expect(brandOf(await loginPage(b, kit, { org_hint: orgB.slug }))).toBe("#be123c");
      expect(brandOf(await loginPage(b, kit, { org_hint: "no-such-org" }))).toBe(HERO);
    });

    it("ignores a remembered organization that is inactive or lacks this app", async () => {
      const { orgA, user, kit } = await scenario();
      const other = await scenario();
      await setTheme(orgA.id, user.id);
      const b = await signedIn(kit, user.email, orgA.id);
      expect(brandOf(await loginPage(b, other.kit))).toBeUndefined();
      await db.update(organizations).set({ isActive: false }).where(eq(organizations.id, orgA.id));
      expect(brandOf(await loginPage(b, kit))).toBeUndefined();
    });

    it("ignores a tampered cookie", async () => {
      const { kit } = await scenario();
      const b = new Browser();
      b.set("_monexa_org", "x%22%3E%3C/style%3E'--");
      const html = await loginPage(b, kit);
      expect(html).toContain('name="identifier"');
      expect(brandOf(html)).toBeUndefined();
    });

    it("shows the name and first letter for a colour without a logo", async () => {
      const { orgA, user, kit } = await scenario();
      await setTheme(orgA.id, user.id);
      const html = await loginPage(new Browser(), kit, { org_hint: orgA.slug });
      // The stylesheet hides a plain `.brand` in the card: only `.brand-org` shows.
      expect(html).toContain('<div class="brand brand-org">');
      expect(html).toContain('<span class="brand-mark brand-initial" aria-hidden="true">A</span>');
      expect(html).toContain('<span class="brand-name">Alpha</span>');
      expect(html).not.toContain("brand-logo");
    });

    it("puts its colour over the app's panel colours and keeps the app's text", async () => {
      const { app, orgA, user, kit } = await scenario();
      await setTheme(orgA.id, user.id);
      await db.insert(appBranding).values({
        appId: app.id,
        headline: "Teks aplikasi",
        colorFrom: "#005a6b",
        colorTo: "#007a91",
        updatedBy: user.id,
      });
      const html = await loginPage(new Browser(), kit, { org_hint: orgA.slug });
      expect(html).toContain("Teks aplikasi");
      expect(html).toContain(`--sc-to:${HERO}"`);
      expect(html).not.toContain("#005a6b");
    });

    it("does not skip the organization picker", async () => {
      const { orgA, user, kit } = await scenario();
      const b = await signedIn(kit, user.email, orgA.id);
      const { next } = await authorize(b, kit, { prompt: "login" });
      const res = await b.post(next, login(next, user.email));
      expect(await res.text()).toContain('value="select-org"');
    });

    it("is never remembered for the admin console", async () => {
      const { orgA, user, kit } = await scenario();
      await setTheme(orgA.id, user.id);
      // Seeded by the test above.
      const [admin] = await db
        .select({ id: appsTable.id })
        .from(appsTable)
        .where(eq(appsTable.clientId, env.ADMIN_CLIENT_ID));
      await enableApp(db, orgA.id, (admin as { id: string }).id);
      const b = await signedIn(kit, user.email, orgA.id);
      const adminKit = await kitApp(env.ADMIN_CLIENT_ID, "unused");
      expect(brandOf(await loginPage(b, adminKit))).toBeUndefined();
      expect(brandOf(await loginPage(b, adminKit, { org_hint: orgA.slug }))).toBe(HERO);
    });
  });

  it("reuses the remembered grant for a slug org_hint naming the same org", async () => {
    const first = await scenario();
    const b = new Browser();
    const one = await authorize(b, first.kit, { org_hint: first.orgA.slug });
    await codeFrom(b, await b.post(one.next, login(one.next, first.user.email)), one.state);
    const same = await authorize(b, first.kit, { org_hint: first.orgA.slug });
    expect(same.next).not.toMatch(/\/interaction\//);
  });

  it("shows the picker for an org_hint the user cannot enter", async () => {
    const { user, kit } = await scenario();
    const other = await seedOrg(db);
    const b = new Browser();
    const { next } = await authorize(b, kit, { org_hint: other.id });
    const res = await b.post(next, login(next, user.email));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('name="org_id"');
  });

  it("re-renders the picker with an error for an org that is not eligible", async () => {
    const { user, kit } = await scenario();
    const other = await seedOrg(db);
    const b = new Browser();
    const { next } = await authorize(b, kit);
    await b.post(next, login(next, user.email));
    const res = await b.post(next, { uid: uidOf(next), step: "select-org", org_id: other.id });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain(MESSAGES_AUTH.orgNotEligible);
    expect(html).toContain('name="org_id"');
  });

  it("re-renders the login form on a wrong password, without redirecting or leaking it", async () => {
    const { app, user, kit } = await scenario();
    const b = new Browser();
    const { next } = await authorize(b, kit);
    const res = await b.post(next, login(next, user.email, "wrong password"));
    expect(res.status).toBe(401);
    expect(res.headers.get("location")).toBeNull();
    const html = await res.text();
    expect(html).toContain(MESSAGES.invalidCredentials);
    expect(html).toContain('name="password"');
    expect(html).not.toContain("wrong password");

    const typed = "my-Password-typed-as-username";
    await b.post(next, login(next, typed, "whatever"));
    const failures = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.action, "auth.login.failed"));
    const mine = failures.filter((r) => r.targetId === user.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]?.metadata).toEqual({ client_id: app.clientId, reason: "invalid_credentials" });
    const unknown = failures.filter((r) => r.actorUserId === null);
    expect(unknown.at(-1)).toMatchObject({ targetId: "unknown" });
    expect(JSON.stringify(failures)).not.toContain(typed);
    expect(JSON.stringify(failures)).not.toContain("wrong password");
  });

  it("re-renders the login form when a field is missing", async () => {
    const { kit } = await scenario();
    const b = new Browser();
    const { next } = await authorize(b, kit);
    const res = await b.post(next, { uid: uidOf(next), step: "login", identifier: "" });
    expect(res.status).toBe(401);
    expect(await res.text()).toContain(MESSAGES.invalidCredentials);
  });

  it("never completes the interaction for an inactive user", async () => {
    const { user, kit } = await scenario();
    await db.update(users).set({ isActive: false }).where(eq(users.id, user.id));
    const b = new Browser();
    const { next } = await authorize(b, kit);
    const res = await b.post(next, login(next, user.email));
    expect(res.status).toBe(401);
    expect(await res.text()).toContain(MESSAGES.invalidCredentials);
  });

  it("forces a password change first; bad input re-renders; the new password then works", async () => {
    const { orgA, kit, app } = await scenario();
    const stale = await seedUser(db, { passwordHash, mustChangePassword: true });
    await addMember(db, stale.id, orgA.id);
    const b = new Browser();
    const { next, state, verifier } = await authorize(b, kit);

    const form = await b.post(next, login(next, stale.email));
    expect(form.status).toBe(200);
    const formHtml = await form.text();
    expect(formHtml).toContain(MESSAGES_AUTH.passwordChangeRequired);
    expect(formHtml).toContain('name="new_password"');

    const change = (fields: Record<string, string>) =>
      b.post(next, { uid: uidOf(next), step: "change-password", ...fields });
    const mismatch = await change({
      current_password: PASSWORD,
      new_password: "brand new secret",
      confirm_password: "brand new secreT",
    });
    expect(mismatch.status).toBe(400);
    expect(await mismatch.text()).toContain(MESSAGES_AUTH.passwordMismatch);
    const short = await change({
      current_password: PASSWORD,
      new_password: "short",
      confirm_password: "short",
    });
    expect(short.status).toBe(400);
    expect(await short.text()).toContain(MESSAGES_AUTH.passwordTooShort);
    const wrongCurrent = await change({
      current_password: "not it at all",
      new_password: "brand new secret",
      confirm_password: "brand new secret",
    });
    expect(wrongCurrent.status).toBe(400);
    expect(await wrongCurrent.text()).toContain(MESSAGES_AUTH.currentPasswordWrong);
    // The org picker cannot be reached before the password is changed.
    const skipped = await b.post(next, { uid: uidOf(next), step: "select-org", org_id: orgA.id });
    expect(skipped.status).toBe(200);
    expect(await skipped.text()).toContain('name="new_password"');

    const done = await change({
      current_password: PASSWORD,
      new_password: "brand new secret",
      confirm_password: "brand new secret",
    });
    const tokens = await exchange(kit, await codeFrom(b, done, state), verifier);
    expect(decodeJwt(tokens.json().data.access_token)).toMatchObject({
      sub: stale.id,
      org_id: orgA.id,
    });
    expect((await getUser(db, stale.id)).mustChangePassword).toBe(false);
    const [changed] = await db
      .select()
      .from(activityLog)
      .where(
        and(eq(activityLog.actorUserId, stale.id), eq(activityLog.action, "auth.password.changed"))
      );
    expect(changed).toMatchObject({ targetId: stale.id, metadata: { client_id: app.clientId } });
    expect(JSON.stringify(changed)).not.toContain("brand new secret");

    // A fresh browser logs in with the new password; the old one is refused.
    const fresh = new Browser();
    const again = await authorize(fresh, kit);
    expect((await fresh.post(again.next, login(again.next, stale.email))).status).toBe(401);
    const ok = await fresh.post(again.next, login(again.next, stale.email, "brand new secret"));
    expect((await codeFrom(fresh, ok, again.state)).length).toBeGreaterThan(0);
  });

  it("offers another account for an app the user cannot use, and another account can sign in", async () => {
    const { user, kit, orgA } = await scenario();
    const outsider = await seedUser(db, { passwordHash });
    const b = new Browser();
    const { next, state } = await authorize(b, kit);
    const res = await b.post(next, login(next, outsider.email));
    expect(res.status).toBe(403);
    expect(res.headers.get("location")).toBeNull();
    const html = await res.text();
    expect(html).toContain(MESSAGES_AUTH.noAppAccessSwitch);
    expect(html).toContain('value="other-account"');
    expect((await b.post(next, login(next, user.email))).status).toBe(200);
    const ok = await b.post(next, { uid: uidOf(next), step: "select-org", org_id: orgA.id });
    expect((await codeFrom(b, ok, state)).length).toBeGreaterThan(0);
  });

  it("rejects a POST for another interaction's uid with 400", async () => {
    const { user, kit } = await scenario();
    const mine = new Browser();
    const theirs = new Browser();
    const a = await authorize(mine, kit);
    const other = await authorize(theirs, kit);
    const res = await mine.post(other.next, login(other.next, user.email));
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("text/html");
    // A uid field that does not match the URL is refused too.
    const forged = await mine.post(a.next, {
      ...login(a.next, user.email),
      uid: uidOf(other.next),
    });
    expect(forged.status).toBe(400);
    // Without any interaction cookie.
    expect((await new Browser().get(a.next)).status).toBe(400);
  });

  it("ends the central session through the kit's end_session_url", async () => {
    const { app, orgA, kit } = await scenario();
    await db.insert(appBranding).values({ appId: app.id, headline: "Headline keluar" });
    const loner = await seedUser(db, { passwordHash });
    await addMember(db, loner.id, orgA.id);
    const b = new Browser();
    const first = await authorize(b, kit);
    const done = await b.post(first.next, login(first.next, loner.email));
    const tokens = await exchange(kit, await codeFrom(b, done, first.state), first.verifier);

    // With the central session, a new authorize goes straight back to the FE.
    const sso = await authorize(b, kit);
    expect(sso.next.startsWith(`${issuer}/auth/`) || sso.next.startsWith(FE_CALLBACK)).toBe(true);

    const logout = await kit.inject({
      method: "POST",
      url: "/v1/auth/logout",
      payload: { refresh_token: tokens.json().data.refresh_token },
    });
    const endSessionUrl = logout.json().data.end_session_url as string;
    expect(endSessionUrl).toContain(`${issuer}/session/end`);

    const page = await b.get(endSessionUrl);
    expect(page.status).toBe(200);
    const html = await page.text();
    const action = /action="([^"]+)"/.exec(html)?.[1] as string;
    const xsrf = /name="xsrf" value="([^"]+)"/.exec(html)?.[1] as string;
    expect(html).toContain('name="logout" value="yes"');
    expect(html).toMatch(/\/assets\/auto-submit\.js\?v=[0-9a-f]{12}"/);
    const confirmed = await b.post(action, { xsrf, logout: "yes" });
    expect(location(confirmed)).toBe(FE_LOGGED_OUT);

    const after = await authorize(b, kit);
    expect(after.next).toMatch(/\/interaction\//);
    expect(await (await b.get(after.next)).text()).toContain('name="password"');
  });

  it("shows the logged-out page when no post_logout_redirect_uri is given", async () => {
    const { orgA, kit } = await scenario();
    const loner = await seedUser(db, { passwordHash });
    await addMember(db, loner.id, orgA.id);
    const b = new Browser();
    const first = await authorize(b, kit);
    await codeFrom(b, await b.post(first.next, login(first.next, loner.email)), first.state);
    const page = await (await b.get(`${issuer}/session/end`)).text();
    const action = /action="([^"]+)"/.exec(page)?.[1] as string;
    const xsrf = /name="xsrf" value="([^"]+)"/.exec(page)?.[1] as string;
    const confirmed = await b.post(action, { xsrf, logout: "yes" });
    const success = await b.get(location(confirmed));
    expect(success.status).toBe(200);
    expect(await success.text()).toContain(MESSAGES_AUTH.loggedOut);
  });

  it("starts a new interaction for another app with the session and only asks for the org", async () => {
    const first = await scenario();
    const b = new Browser();
    const one = await authorize(b, first.kit);
    await b.post(one.next, login(one.next, first.user.email));
    const chosen = await b.post(one.next, {
      uid: uidOf(one.next),
      step: "select-org",
      org_id: first.orgA.id,
    });
    await codeFrom(b, chosen, one.state);

    // A second app in the same orgs: the session skips the login, the picker remains.
    const { app: second, secret } = await seedClient(db, key, {
      allowedGrants: ["authorization_code"],
      redirectUris: [FE_CALLBACK],
    });
    await enableApp(db, first.orgA.id, second.id);
    await enableApp(db, first.orgB.id, second.id);
    const kit2 = await kitApp(second.clientId, secret);
    const two = await authorize(b, kit2);
    const html = await (await b.get(two.next)).text();
    expect(html).toContain('name="org_id"');
    expect(html).not.toContain('name="password"');
    const done = await b.post(two.next, {
      uid: uidOf(two.next),
      step: "select-org",
      org_id: first.orgB.id,
    });
    const tokens = await exchange(kit2, await codeFrom(b, done, two.state), two.verifier);
    expect(decodeJwt(tokens.json().data.access_token)).toMatchObject({
      sub: first.user.id,
      aud: second.clientId,
      org_id: first.orgB.id,
    });
  });

  it("asks for the login again when the session's user was deactivated", async () => {
    const first = await scenario();
    const b = new Browser();
    const one = await authorize(b, first.kit, { org_hint: first.orgA.id });
    await codeFrom(b, await b.post(one.next, login(one.next, first.user.email)), one.state);
    await db.update(users).set({ isActive: false }).where(eq(users.id, first.user.id));
    const again = await authorize(b, first.kit);
    expect(again.next).toMatch(/\/interaction\//);
    expect(await (await b.get(again.next)).text()).toContain('name="password"');
  });

  it("asks for the org again when the session's grant lost its membership", async () => {
    const first = await scenario();
    const b = new Browser();
    const one = await authorize(b, first.kit, { org_hint: first.orgA.id });
    await codeFrom(b, await b.post(one.next, login(one.next, first.user.email)), one.state);
    await db
      .update(memberships)
      .set({ isActive: false })
      .where(and(eq(memberships.userId, first.user.id), eq(memberships.orgId, first.orgA.id)));
    const again = await authorize(b, first.kit);
    expect(again.next).toMatch(/\/interaction\//);
    // Only org B is left, so the interaction finishes without asking.
    const res = await b.get(again.next);
    const tokens = await exchange(first.kit, await codeFrom(b, res, again.state), again.verifier);
    expect(decodeJwt(tokens.json().data.access_token)).toMatchObject({ org_id: first.orgB.id });
  });

  it("runs the interaction again for an org_hint other than the remembered grant's org", async () => {
    const first = await scenario();
    const b = new Browser();
    const one = await authorize(b, first.kit, { org_hint: first.orgA.id });
    await codeFrom(b, await b.post(one.next, login(one.next, first.user.email)), one.state);
    const same = await authorize(b, first.kit, { org_hint: first.orgA.id });
    expect(same.next).not.toMatch(/\/interaction\//);
    const other = await authorize(b, first.kit, { org_hint: first.orgB.id });
    expect(other.next).toMatch(/\/interaction\//);
    const res = await b.get(other.next);
    const tokens = await exchange(first.kit, await codeFrom(b, res, other.state), other.verifier);
    expect(decodeJwt(tokens.json().data.access_token)).toMatchObject({ org_id: first.orgB.id });
  });

  it("asks a session user flagged for a password change to change it first", async () => {
    const first = await scenario();
    const b = new Browser();
    const one = await authorize(b, first.kit, { org_hint: first.orgA.id });
    await codeFrom(b, await b.post(one.next, login(one.next, first.user.email)), one.state);
    await db.update(users).set({ mustChangePassword: true }).where(eq(users.id, first.user.id));
    const { app: second, secret } = await seedClient(db, key, {
      allowedGrants: ["authorization_code"],
      redirectUris: [FE_CALLBACK],
    });
    await enableApp(db, first.orgA.id, second.id);
    const two = await authorize(b, await kitApp(second.clientId, secret));
    expect(await (await b.get(two.next)).text()).toContain('name="new_password"');
  });

  it("offers the way back to the app when the login page expired", async () => {
    const { app, user, kit } = await scenario();
    const b = new Browser();
    const { next } = await authorize(b, kit);
    expect((await b.get(next)).status).toBe(200);
    await db.delete(oidcStore).where(eq(oidcStore.uid, uidOf(next)));
    await db.delete(oidcStore).where(eq(oidcStore.id, uidOf(next)));
    const res = await b.post(next, login(next, user.email));
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain(MESSAGES_AUTH.interactionExpiredTitle);
    expect(html).toContain(MESSAGES_AUTH.interactionNotFound);
    expect(html).toContain('href="https://app.example.com/"');
    expect(html).toContain(MESSAGES_AUTH.interactionRetry(app.name));
    // A browser that never opened a login page here gets a back button instead.
    const fresh = await (await new Browser().get(next)).text();
    expect(fresh).toContain("data-history-back");
    expect(fresh).not.toContain("https://app.example.com/");
  });

  it("shows an error page when the app was deactivated during the interaction", async () => {
    const { app, user, kit } = await scenario();
    const b = new Browser();
    const { next } = await authorize(b, kit);
    await db.update(appsTable).set({ isActive: false }).where(eq(appsTable.id, app.id));
    const res = await b.post(next, login(next, user.email));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(MESSAGES.badRequest);
    expect((await b.get(next)).status).toBe(400);
  });

  it("caches a versioned asset for a year and an unversioned or stale one briefly", async () => {
    const { b, next } = await (async () => {
      const { kit } = await scenario();
      const browser = new Browser();
      return { b: browser, next: (await authorize(browser, kit)).next };
    })();
    const html = await (await b.get(next)).text();
    const href = /href="(\/assets\/monexa-theme\.css\?v=[0-9a-f]{12})"/.exec(html)?.[1] as string;
    const versioned = await fetch(`${origin}${href}`);
    expect(versioned.status).toBe(200);
    expect(versioned.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    const stale = await fetch(`${origin}/assets/monexa-theme.css?v=000000000000`);
    expect(stale.headers.get("cache-control")).toBe("public, max-age=3600");
    const bare = await fetch(`${origin}/assets/monexa-theme.css`);
    expect(bare.headers.get("cache-control")).toBe("public, max-age=3600");
  });

  it("links the Monexa favicon and answers /favicon.ico with it", async () => {
    const { kit } = await scenario();
    const b = new Browser();
    const html = await (await b.get((await authorize(b, kit)).next)).text();
    const icon = /<link rel="icon"[^>]*href="(\/assets\/favicon\.png\?v=[0-9a-f]{12})"/.exec(
      html
    )?.[1];
    expect(icon).toBeDefined();
    expect(html).toMatch(/<link rel="apple-touch-icon" href="\/assets\/apple-touch-icon\.png\?v=/);
    const png = await fetch(`${origin}${icon}`);
    expect(png.headers.get("content-type")).toBe("image/png");
    const ico = await fetch(`${origin}/favicon.ico`);
    expect(ico.status).toBe(200);
    expect(ico.headers.get("content-type")).toBe("image/png");
    expect(ico.headers.get("cache-control")).toBe("public, max-age=86400");
  });

  it("serves the theme CSS and renders provider errors as an Indonesian page", async () => {
    const css = await fetch(`${origin}/assets/monexa-theme.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toContain("text/css");
    expect(await css.text()).toContain("--brand");
    expect((await fetch(`${origin}/assets/nope.css`)).status).toBe(404);

    const res = await fetch(`${issuer}/auth?client_id=nope&response_type=code`);
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain(MESSAGES.badRequest);
  });

  it("allows form submits only to itself plus the app's callback (login) or logout origin", async () => {
    const { orgA, kit } = await scenario();
    const loner = await seedUser(db, { passwordHash });
    await addMember(db, loner.id, orgA.id);
    const b = new Browser();
    const { next, state } = await authorize(b, kit);
    const page = await b.get(next);
    expect(formAction(page)).toBe("'self' https://app.example.com");
    const failed = await b.post(next, login(next, loner.email, "wrong password"));
    expect(formAction(failed)).toBe("'self' https://app.example.com");
    await codeFrom(b, await b.post(next, login(next, loner.email)), state);

    const logout = await kit.inject({ method: "POST", url: "/v1/auth/logout", payload: {} });
    const logoutPage = await b.get(logout.json().data.end_session_url);
    expect(formAction(logoutPage)).toBe("'self' https://app.example.com");
    // Everything else keeps helmet's default.
    expect(formAction(await fetch(`${origin}/assets/monexa-theme.css`))).toBe("'self'");
  });

  it("returns a browser without a session to the app's logged-out page", async () => {
    const { kit } = await scenario();
    const b = new Browser();
    const logout = await kit.inject({ method: "POST", url: "/v1/auth/logout", payload: {} });
    const page = await b.get(logout.json().data.end_session_url);
    expect(page.status).toBe(200);
    expect(formAction(page)).toBe("'self' https://app.example.com");
    const html = await page.text();
    const action = /action="([^"]+)"/.exec(html)?.[1] as string;
    const xsrf = /name="xsrf" value="([^"]+)"/.exec(html)?.[1] as string;
    expect(html).toContain('name="logout" value="yes"');
    expect(location(await b.post(action, { xsrf, logout: "yes" }))).toBe(FE_LOGGED_OUT);
  });

  it("revokes the grant a new interaction replaces, and logout ends the current one", async () => {
    const first = await scenario();
    const b = new Browser();
    const one = await authorize(b, first.kit, { org_hint: first.orgA.id });
    await b.get(one.next);
    const done = await b.post(one.next, login(one.next, first.user.email));
    const tokensA = (
      await exchange(first.kit, await codeFrom(b, done, one.state), one.verifier)
    ).json().data;

    const two = await authorize(b, first.kit, { org_hint: first.orgB.id });
    const tokensB = (
      await exchange(first.kit, await codeFrom(b, await b.get(two.next), two.state), two.verifier)
    ).json().data;
    expect(decodeJwt(tokensB.access_token)).toMatchObject({ org_id: first.orgB.id });
    expect((await refresh(first.kit, tokensA.refresh_token)).statusCode).toBe(401);
    const rotated = await refresh(first.kit, tokensB.refresh_token);
    expect(rotated.statusCode).toBe(200);

    // Logout without handing the kit a refresh token: only end_session can revoke it.
    const logout = await first.kit.inject({ method: "POST", url: "/v1/auth/logout", payload: {} });
    const page = await (await b.get(logout.json().data.end_session_url)).text();
    const action = /action="([^"]+)"/.exec(page)?.[1] as string;
    const xsrf = /name="xsrf" value="([^"]+)"/.exec(page)?.[1] as string;
    expect(location(await b.post(action, { xsrf, logout: "yes" }))).toBe(FE_LOGGED_OUT);
    expect((await refresh(first.kit, rotated.json().data.refresh_token)).statusCode).toBe(401);
    const current = await db.select().from(oidcStore).where(eq(oidcStore.userId, first.user.id));
    expect(current.filter((r) => r.kind === "RefreshToken")).toEqual([]);
  });
});

/** Follows redirects and self-submitting provider forms (e.g. the logout of another account). */
async function codeThroughForms(b: Browser, res: Response, state: string): Promise<string> {
  let current = res;
  for (let hops = 0; hops < 10; hops++) {
    if (current.status === 200) {
      const html = await current.text();
      const action = /<form[^>]*action="([^"]+)"/.exec(html)?.[1];
      if (!action) throw new Error("expected a self-submitting form");
      const fields: Record<string, string> = {};
      for (const m of html.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"/g)) {
        fields[m[1] as string] = m[2] as string;
      }
      current = await b.post(action.replace(/&amp;/g, "&"), fields);
      continue;
    }
    const next = location(current);
    if (next.startsWith(FE_CALLBACK)) {
      const params = new URL(next).searchParams;
      expect(params.get("state")).toBe(state);
      return params.get("code") as string;
    }
    current = await b.get(next);
  }
  throw new Error("never reached the FE callback");
}

/** The scenario's user signed in to its app (A) and to a second app (B) in one browser, org A. */
async function signedIntoTwoApps() {
  const s = await scenario();
  const { app: second, secret } = await seedClient(
    db,
    key,
    {
      allowedGrants: ["authorization_code"],
      redirectUris: [FE_CALLBACK],
      postLogoutRedirectUris: [FE_LOGGED_OUT],
    },
    CATALOG
  );
  for (const org of [s.orgA, s.orgB]) await enableApp(db, org.id, second.id);
  const kitB = await kitApp(second.clientId, secret);
  const b = new Browser();
  const one = await authorize(b, s.kit, { org_hint: s.orgA.id });
  const done = await b.post(one.next, login(one.next, s.user.email));
  const tokensA = (await exchange(s.kit, await codeFrom(b, done, one.state), one.verifier)).json()
    .data;
  const two = await authorize(b, kitB, { org_hint: s.orgA.id });
  const tokensB = (
    await exchange(kitB, await codeFrom(b, await b.get(two.next), two.state), two.verifier)
  ).json().data;
  return { ...s, b, kitB, tokensA, tokensB };
}

async function endSessionFrom(b: Browser, kit: FastifyInstance) {
  const logout = await kit.inject({ method: "POST", url: "/v1/auth/logout", payload: {} });
  const page = await (await b.get(logout.json().data.end_session_url)).text();
  const action = /action="([^"]+)"/.exec(page)?.[1] as string;
  // Post what the page holds: whether `logout` is there decides if the central session ends.
  const fields: Record<string, string> = {};
  for (const m of page.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"/g)) {
    fields[m[1] as string] = m[2] as string;
  }
  expect(location(await b.post(action, fields))).toBe(FE_LOGGED_OUT);
}

describe("grants never escape the central session", () => {
  it("replaces only this app's grant when another account signs in on the browser", async () => {
    const s = await signedIntoTwoApps();
    const other = await seedUser(db, { passwordHash });
    await addMember(db, other.id, s.orgA.id);

    const again = await authorize(s.b, s.kit, { prompt: "login" });
    const res = await s.b.post(again.next, login(again.next, other.email));
    // The provider's logout form for the old account: the chain after it ends at the app's
    // callback, so its origin must be allowed or the browser stops on a blank page.
    const switching = await s.b.get(location(res));
    expect(switching.status).toBe(200);
    expect(formAction(switching)).toBe(`'self' ${new URL(FE_CALLBACK).origin}`);
    const code = await codeThroughForms(s.b, switching, again.state);
    const tokens = await exchange(s.kit, code, again.verifier);
    expect(tokens.statusCode).toBe(200);
    expect(decodeJwt(tokens.json().data.access_token)).toMatchObject({ sub: other.id });

    expect((await refresh(s.kit, s.tokensA.refresh_token)).statusCode).toBe(401);
    // The other app stays signed in, with its own account.
    const kept = await refresh(s.kitB, s.tokensB.refresh_token);
    expect(kept.statusCode).toBe(200);
    expect(decodeJwt(kept.json().data.access_token)).toMatchObject({ sub: s.user.id });
    expect((await refresh(s.kit, tokens.json().data.refresh_token)).statusCode).toBe(200);
  });

  it("keeps an org-switched grant in the session, so logout from another app ends it", async () => {
    const s = await signedIntoTwoApps();
    const switched = await fetch(`${issuer}/token`, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${s.app.clientId}:${s.secret}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "urn:monexa:params:oauth:grant-type:org-switch",
        refresh_token: s.tokensA.refresh_token,
        org_id: s.orgB.id,
      }),
    });
    expect(switched.status).toBe(200);
    const body = (await switched.json()) as Record<string, string>;
    expect(decodeJwt(body.access_token as string)).toMatchObject({ org_id: s.orgB.id });

    await endSessionFrom(s.b, s.kitB);
    expect((await refresh(s.kit, body.refresh_token as string)).statusCode).toBe(401);
    expect((await refresh(s.kitB, s.tokensB.refresh_token)).statusCode).toBe(401);
  });

  it("a forced password change at sign-in ends the user's other sessions, and the sign-in completes", async () => {
    const s = await scenario();
    const first = new Browser();
    const one = await authorize(first, s.kit, { org_hint: s.orgA.id });
    const old = (
      await exchange(
        s.kit,
        await codeFrom(first, await first.post(one.next, login(one.next, s.user.email)), one.state),
        one.verifier
      )
    ).json().data;
    await db.update(users).set({ mustChangePassword: true }).where(eq(users.id, s.user.id));

    const second = new Browser();
    const two = await authorize(second, s.kit, { org_hint: s.orgA.id });
    const form = await second.post(two.next, login(two.next, s.user.email));
    expect(await form.text()).toContain('name="new_password"');
    const done = await second.post(two.next, {
      uid: uidOf(two.next),
      step: "change-password",
      current_password: PASSWORD,
      new_password: "brand new secret",
      confirm_password: "brand new secret",
    });
    const fresh = await exchange(s.kit, await codeFrom(second, done, two.state), two.verifier);
    expect(fresh.statusCode).toBe(200);
    expect((await refresh(s.kit, old.refresh_token)).statusCode).toBe(401);
    expect((await refresh(s.kit, fresh.json().data.refresh_token)).statusCode).toBe(200);
  });

  it("a session user's forced password change ends their other grants and still completes", async () => {
    const s = await signedIntoTwoApps();
    await db.update(users).set({ mustChangePassword: true }).where(eq(users.id, s.user.id));
    const { app: third, secret } = await seedClient(db, key, {
      allowedGrants: ["authorization_code"],
      redirectUris: [FE_CALLBACK],
    });
    await enableApp(db, s.orgA.id, third.id);
    const kitC = await kitApp(third.clientId, secret);
    const three = await authorize(s.b, kitC);
    expect(await (await s.b.get(three.next)).text()).toContain('name="new_password"');
    const done = await s.b.post(three.next, {
      uid: uidOf(three.next),
      step: "change-password",
      current_password: PASSWORD,
      new_password: "brand new secret",
      confirm_password: "brand new secret",
    });
    const tokens = await exchange(kitC, await codeFrom(s.b, done, three.state), three.verifier);
    expect(tokens.statusCode).toBe(200);
    expect((await refresh(s.kit, s.tokensA.refresh_token)).statusCode).toBe(401);
    expect((await refresh(s.kitB, s.tokensB.refresh_token)).statusCode).toBe(401);
    expect((await refresh(kitC, tokens.json().data.refresh_token)).statusCode).toBe(200);
  });
});

/** App A on the user's account, then app B switched to `other`'s account in the same browser. */
async function twoAccounts(
  before: (s: Awaited<ReturnType<typeof signedIntoTwoApps>>) => Promise<void> = async () => {}
) {
  const s = await signedIntoTwoApps();
  await before(s);
  const other = await seedUser(db, { passwordHash, name: "Sari" });
  await addMember(db, other.id, s.orgA.id);
  const signIn = async (kit: FastifyInstance, email: string) => {
    const at = await authorize(s.b, kit, { prompt: "login", org_hint: s.orgA.id });
    const code = await codeThroughForms(
      s.b,
      await s.b.post(at.next, login(at.next, email)),
      at.state
    );
    return (await exchange(kit, code, at.verifier)).json().data;
  };
  const otherTokensB = await signIn(s.kitB, other.email);
  return { ...s, other, otherTokensB, signIn };
}

describe("apps on different accounts in one browser", () => {
  const step = (next: string, name: string, extra: Record<string, string> = {}) => ({
    uid: uidOf(next),
    step: name,
    ...extra,
  });

  it("asks before an app changes account, and continues on confirmation", async () => {
    const s = await twoAccounts();
    const at = await authorize(s.b, s.kit);
    const html = await (await s.b.get(at.next)).text();
    expect(html).toContain("Lanjutkan sebagai Sari");
    expect(html).toContain(s.other.email);
    expect(html).not.toContain(s.user.email);
    // The question can't be skipped by posting a later step.
    const skipped = await s.b.post(at.next, step(at.next, "select-org", { org_id: s.orgA.id }));
    expect(skipped.status).toBe(200);
    expect(await skipped.text()).toContain('value="continue-account"');

    const done = await s.b.post(at.next, step(at.next, "continue-account"));
    const tokens = await exchange(s.kit, await codeFrom(s.b, done, at.state), at.verifier);
    expect(decodeJwt(tokens.json().data.access_token)).toMatchObject({ sub: s.other.id });
    expect((await refresh(s.kit, s.tokensA.refresh_token)).statusCode).toBe(401);
    // Now A's account: no question the next time.
    const again = await authorize(s.b, s.kit);
    expect(again.next.startsWith(`${FE_CALLBACK}?code=`)).toBe(true);
  });

  it("lets the app go back to its own account without touching the other app", async () => {
    const s = await twoAccounts();
    const at = await authorize(s.b, s.kit, { org_hint: s.orgA.id });
    await s.b.get(at.next);
    const form = await s.b.post(at.next, step(at.next, "other-account"));
    expect(form.status).toBe(200);
    expect(await form.text()).toContain('name="step" value="login"');
    const res = await s.b.post(at.next, login(at.next, s.user.email));
    const code = await codeThroughForms(s.b, res, at.state);
    const tokens = await exchange(s.kit, code, at.verifier);
    expect(decodeJwt(tokens.json().data.access_token)).toMatchObject({ sub: s.user.id });
    expect((await refresh(s.kitB, s.otherTokensB.refresh_token)).statusCode).toBe(200);
  });

  it("still forces a password change after the confirmation", async () => {
    const s = await twoAccounts();
    await db.update(users).set({ mustChangePassword: true }).where(eq(users.id, s.other.id));
    const at = await authorize(s.b, s.kit);
    expect(await (await s.b.get(at.next)).text()).toContain('value="continue-account"');
    const next = await s.b.post(at.next, step(at.next, "continue-account"));
    expect(await next.text()).toContain('name="new_password"');
  });

  it("ignores a continue step nobody was asked for", async () => {
    const { kit } = await scenario();
    const b = new Browser();
    const at = await authorize(b, kit);
    const res = await b.post(at.next, step(at.next, "continue-account"));
    expect(await res.text()).toContain('name="step" value="login"');
  });

  it("names the browser's account when it can't use the app, never a typed one", async () => {
    const s = await twoAccounts();
    const { app, secret } = await seedClient(
      db,
      key,
      { allowedGrants: ["authorization_code"], redirectUris: [FE_CALLBACK] },
      CATALOG
    );
    const closed = await kitApp(app.clientId, secret);
    const at = await authorize(s.b, closed);
    const page = await s.b.get(at.next);
    expect(page.status).toBe(403);
    const html = await page.text();
    expect(html).toContain(s.other.email);
    expect(html).toContain(app.name);
    expect(html).toContain('value="other-account"');
    // The app has no previous account in this browser: nothing to offer but another one.
    expect(html).not.toContain('value="previous-account"');

    const typed = await s.b.post(at.next, login(at.next, s.user.email));
    expect(typed.status).toBe(403);
    expect(await typed.text()).toContain(MESSAGES_AUTH.noAppAccessSwitch);
    // Nothing else changed.
    expect((await refresh(s.kit, s.tokensA.refresh_token)).statusCode).toBe(200);
    expect((await refresh(s.kitB, s.otherTokensB.refresh_token)).statusCode).toBe(200);
  });

  describe("when the browser's account can't use the app", () => {
    // The browser is on Sari, who left org A; the app was last signed in with the first user.
    const noAccess = async () => {
      const s = await twoAccounts();
      // Unique per test: the database is shared by the whole file.
      const username = `budi-${s.user.id.slice(0, 8)}`;
      await db.update(users).set({ username }).where(eq(users.id, s.user.id));
      await db.delete(memberships).where(eq(memberships.userId, s.other.id));
      return { ...s, username };
    };

    it("offers the app's previous account and signs it in with its password", async () => {
      const s = await noAccess();
      const at = await authorize(s.b, s.kit);
      const page = await s.b.get(at.next);
      expect(page.status).toBe(403);
      const html = await page.text();
      expect(html).toContain(s.other.email);
      expect(html).toContain(`Lanjutkan sebagai ${s.user.name}`);
      expect(html).toContain(s.username);
      expect(html).toContain('value="previous-account"');
      expect(html).toContain('value="other-account"');

      const form = await s.b.post(at.next, step(at.next, "previous-account"));
      const prefilled = await form.text();
      expect(prefilled).toContain('name="step" value="login"');
      expect(prefilled).toContain(`value="${s.username}"`);

      const res = await s.b.post(at.next, login(at.next, s.username));
      const code = await codeThroughForms(s.b, res, at.state);
      const tokens = await exchange(s.kit, code, at.verifier);
      expect(decodeJwt(tokens.json().data.access_token)).toMatchObject({ sub: s.user.id });
    });

    it("shows the email when the previous account has no username", async () => {
      const s = await noAccess();
      await db.update(users).set({ username: null }).where(eq(users.id, s.user.id));
      const at = await authorize(s.b, s.kit);
      expect(await (await s.b.get(at.next)).text()).toContain(s.user.email);
      const form = await s.b.post(at.next, step(at.next, "previous-account"));
      expect(await form.text()).toContain(`value="${s.user.email}"`);
    });

    it("offers no deactivated previous account", async () => {
      const s = await noAccess();
      await db.update(users).set({ isActive: false }).where(eq(users.id, s.user.id));
      const at = await authorize(s.b, s.kit);
      const html = await (await s.b.get(at.next)).text();
      expect(html).not.toContain('value="previous-account"');
      expect(html).toContain('value="other-account"');
      // Posting the step anyway only shows an empty login form.
      const form = await (await s.b.post(at.next, step(at.next, "previous-account"))).text();
      expect(form).toContain('name="step" value="login"');
      expect(form).not.toContain(s.username);
    });

    it("offers no previous account that lost the app too", async () => {
      const s = await noAccess();
      await db.delete(memberships).where(eq(memberships.userId, s.user.id));
      const at = await authorize(s.b, s.kit);
      const html = await (await s.b.get(at.next)).text();
      expect(html).not.toContain('value="previous-account"');
      expect(html).not.toContain(s.username);
    });

    it("offers the other-account choice when a typed account has no access", async () => {
      const s = await noAccess();
      const at = await authorize(s.b, s.kit, { prompt: "login" });
      const typed = await s.b.post(at.next, login(at.next, s.other.email));
      expect(typed.status).toBe(403);
      const html = await typed.text();
      expect(html).toContain(MESSAGES_AUTH.noAppAccessSwitch);
      expect(html).toContain('value="previous-account"');
      const form = await s.b.post(at.next, step(at.next, "other-account"));
      expect(await form.text()).toContain('name="step" value="login"');
    });
  });

  it("logging out of one account keeps the other account's app and the central session", async () => {
    const s = await twoAccounts();
    await endSessionFrom(s.b, s.kit);
    expect((await refresh(s.kit, s.tokensA.refresh_token)).statusCode).toBe(401);
    expect((await refresh(s.kitB, s.otherTokensB.refresh_token)).statusCode).toBe(200);
    // B still has SSO.
    const at = await authorize(s.b, s.kitB);
    expect(at.next.startsWith(`${FE_CALLBACK}?code=`)).toBe(true);
  });

  it("logging out of the current account keeps the earlier account's app", async () => {
    const s = await twoAccounts();
    await endSessionFrom(s.b, s.kitB);
    expect((await refresh(s.kitB, s.otherTokensB.refresh_token)).statusCode).toBe(401);
    expect((await refresh(s.kit, s.tokensA.refresh_token)).statusCode).toBe(200);
  });

  it("an abandoned logout page does not sign the app out at a later account change", async () => {
    const s = await twoAccounts(async ({ b, kit }) => {
      const out = await kit.inject({ method: "POST", url: "/v1/auth/logout", payload: {} });
      expect((await b.get(out.json().data.end_session_url)).status).toBe(200);
    });
    expect((await refresh(s.kit, s.tokensA.refresh_token)).statusCode).toBe(200);
  });

  it("records the apps of a browser that signed in before the records existed", async () => {
    const s = await twoAccounts(async ({ b }) => b.forget("_monexa_app."));
    const at = await authorize(s.b, s.kit);
    expect(await (await s.b.get(at.next)).text()).toContain('value="continue-account"');
    await endSessionFrom(s.b, s.kit);
    expect((await refresh(s.kit, s.tokensA.refresh_token)).statusCode).toBe(401);
    expect((await refresh(s.kitB, s.otherTokensB.refresh_token)).statusCode).toBe(200);
  });

  it("logs an account out of the apps it used before a switch away and back", async () => {
    const s = await twoAccounts();
    // B returns to the user's account: a new central session that does not know app A.
    const back = await s.signIn(s.kitB, s.user.email);
    await endSessionFrom(s.b, s.kitB);
    expect((await refresh(s.kitB, back.refresh_token)).statusCode).toBe(401);
    expect((await refresh(s.kit, s.tokensA.refresh_token)).statusCode).toBe(401);
  });
});

describe("own-token verification with real issued tokens", () => {
  it("accepts the access token and refuses the ID token from the same code exchange", async () => {
    const s = await scenario();
    const b = new Browser();
    const one = await authorize(b, s.kit, { org_hint: s.orgA.id });
    const code = await codeFrom(
      b,
      await b.post(one.next, login(one.next, s.user.email)),
      one.state
    );
    const res = await fetch(`${issuer}/token`, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${s.app.clientId}:${s.secret}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: one.verifier,
        redirect_uri: FE_CALLBACK,
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, string>;
    expect(body.id_token).toBeTruthy();
    const me = (token: string) =>
      fetch(`${origin}/api/me/orgs`, { headers: { authorization: `Bearer ${token}` } });
    expect((await me(body.access_token as string)).status).toBe(200);
    expect((await me(body.id_token as string)).status).toBe(401);
  });
});
