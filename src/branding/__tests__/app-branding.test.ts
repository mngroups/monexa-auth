import { createHash } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedApp } from "../../__tests__/fixtures.js";
import {
  type Admin,
  activityOf,
  bootAdmin,
  MISSING_ID,
  mintToken,
} from "../../admin/__tests__/harness.js";
import { apps } from "../../db/schema/index.js";
import { renderView } from "../../oidc/interactions/render.js";
import {
  APP_PREVIEW_MAX_BYTES,
  contrastWithWhite,
  resolveShowcase,
  validColor,
} from "../app-branding.service.js";
import { LOGO_MAX_BYTES } from "../logo-file.js";
import { JPEG, multipart, PNG, SVG, WEBP } from "./files.js";

let h: Admin;
beforeAll(async () => {
  h = await bootAdmin();
});
afterAll(async () => h.close());

const put = (appId: string, kind: string, content: Buffer, token = h.token) => {
  const body = multipart(content);
  return h.app.inject({
    method: "PUT",
    url: `/api/admin/platform/apps/${appId}/images/${kind}`,
    payload: body.payload,
    headers: { ...body.headers, authorization: `Bearer ${token}` },
  });
};
const padded = (size: number) => Buffer.concat([PNG, Buffer.alloc(size - PNG.length, 7)]);

describe("colour validation", () => {
  it("accepts and lower-cases #rrggbb, rejects anything else", () => {
    expect(validColor("#007A91")).toBe("#007a91");
    for (const bad of ["red", "#fff", "#00gg00", "#0097b2;x", '#0097b2"onload=', "url(x)", ""]) {
      expect(() => validColor(bad), bad).toThrow("Format warna harus #rrggbb");
    }
  });

  it("rejects colours with under 4.5:1 contrast against white", () => {
    expect(contrastWithWhite("#ffffff")).toBeCloseTo(1, 5);
    expect(contrastWithWhite("#000000")).toBeCloseTo(21, 5);
    expect(() => validColor("#ffffff")).toThrow("Warna terlalu terang untuk teks putih");
    expect(() => validColor("#ffff00")).toThrow("Warna terlalu terang untuk teks putih");
    expect(validColor("#007a91")).toBe("#007a91");
    expect(validColor("#0f172a")).toBe("#0f172a");
  });
});

describe("branding admin API", () => {
  it("is empty by default, sets text and colours, and clears a field with null", async () => {
    const app = await seedApp(h.db);
    const empty = {
      headline: null,
      body: null,
      colorFrom: null,
      colorTo: null,
      logo: null,
      preview: null,
    };
    expect((await h.call("GET", `/apps/${app.id}/branding`)).json().data).toEqual(empty);

    const set = await h.call("PUT", `/apps/${app.id}/branding`, {
      headline: "  Halo  ",
      body: "Isi",
      colorFrom: "#005A6B",
      colorTo: "#007A91",
    });
    expect(set.statusCode).toBe(200);
    expect(set.json().data).toMatchObject({
      headline: "Halo",
      body: "Isi",
      colorFrom: "#005a6b",
      colorTo: "#007a91",
    });

    const partial = await h.call("PUT", `/apps/${app.id}/branding`, { headline: null });
    expect(partial.json().data).toMatchObject({
      headline: null,
      body: "Isi",
      colorFrom: "#005a6b",
    });
    expect((await activityOf(h.db, "app.branding.updated")).length).toBeGreaterThanOrEqual(2);
  });

  it("answers 422 with the exact copy for bad colours, and for over-long text", async () => {
    const app = await seedApp(h.db);
    const bad = await h.call("PUT", `/apps/${app.id}/branding`, { colorFrom: "teal" });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().message).toBe("Format warna harus #rrggbb");
    const light = await h.call("PUT", `/apps/${app.id}/branding`, { colorTo: "#eeeeee" });
    expect(light.statusCode).toBe(422);
    expect(light.json().message).toBe("Warna terlalu terang untuk teks putih");
    const long = await h.call("PUT", `/apps/${app.id}/branding`, { headline: "x".repeat(81) });
    expect(long.statusCode).toBe(422);
    const stored = (await h.call("GET", `/apps/${app.id}/branding`)).json().data;
    expect(stored.colorFrom).toBeNull();
  });

  it("answers 404 for an unknown app", async () => {
    expect((await h.call("GET", `/apps/${MISSING_ID}/branding`)).statusCode).toBe(404);
    expect((await h.call("PUT", `/apps/${MISSING_ID}/branding`, {})).statusCode).toBe(404);
    expect((await put(MISSING_ID, "logo", PNG)).statusCode).toBe(404);
    expect((await h.call("DELETE", `/apps/${MISSING_ID}/images/logo`)).statusCode).toBe(404);
  });

  it("is platform-admin only: an org admin and a non-admin get 403", async () => {
    const app = await seedApp(h.db);
    const orgAdmin = await mintToken(h.env, {
      sub: h.user.id,
      permissions: ["org.branding:manage", "org.member:manage"],
    });
    const get = (token: string) =>
      h.app.inject({
        url: `/api/admin/platform/apps/${app.id}/branding`,
        headers: { authorization: `Bearer ${token}` },
      });
    expect((await get(orgAdmin)).statusCode).toBe(403);
    expect((await put(app.id, "logo", PNG, orgAdmin)).statusCode).toBe(403);
    expect(
      (await h.app.inject({ url: `/api/admin/platform/apps/${app.id}/branding` })).statusCode
    ).toBe(401);
  });

  it("stores a logo and a preview by their bytes, with etag, size and an audit row each", async () => {
    const app = await seedApp(h.db);
    const logo = await put(app.id, "logo", PNG);
    expect(logo.statusCode).toBe(200);
    expect(logo.json().data.logo).toEqual({
      etag: createHash("sha256").update(PNG).digest("hex"),
      size: PNG.length,
      updatedAt: expect.any(String),
    });
    const preview = await put(app.id, "preview", WEBP);
    expect(preview.json().data).toMatchObject({
      logo: { size: PNG.length },
      preview: { size: WEBP.length },
    });
    const rows = await activityOf(h.db, "app.image.updated");
    expect(rows.filter((r) => r.targetId === app.id)).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toContain("AQEB");
  });

  it("refuses SVG, spoofed types, empty bodies, a bad kind, and oversize files per kind", async () => {
    const app = await seedApp(h.db);
    expect((await put(app.id, "logo", SVG)).statusCode).toBe(422);
    const text = await put(app.id, "preview", Buffer.from("just text"));
    expect(text.statusCode).toBe(422);
    expect(text.json().message).toBe("Gambar harus berupa PNG, JPG, atau WebP.");
    expect((await put(app.id, "banner", PNG)).statusCode).toBe(422);
    expect(
      (
        await h.app.inject({
          method: "PUT",
          url: `/api/admin/platform/apps/${app.id}/images/logo`,
          headers: { authorization: `Bearer ${h.token}` },
        })
      ).statusCode
    ).toBe(422);

    const bigLogo = await put(app.id, "logo", padded(LOGO_MAX_BYTES + 1));
    expect(bigLogo.statusCode).toBe(422);
    expect(bigLogo.json().message).toBe("Ukuran logo maksimal 512 KB.");
    expect((await put(app.id, "logo", padded(LOGO_MAX_BYTES))).statusCode).toBe(200);
    // Between the two limits: fine as a preview.
    expect((await put(app.id, "preview", padded(LOGO_MAX_BYTES + 1))).statusCode).toBe(200);
    expect((await put(app.id, "preview", padded(APP_PREVIEW_MAX_BYTES))).statusCode).toBe(200);
    const bigPreview = await put(app.id, "preview", padded(APP_PREVIEW_MAX_BYTES + 5));
    expect(bigPreview.statusCode).toBe(422);
    expect(bigPreview.json().message).toBe("Ukuran gambar pratinjau maksimal 1,5 MB.");
  });

  it("removes an image and logs it only when one was there", async () => {
    const app = await seedApp(h.db);
    await put(app.id, "preview", JPEG);
    const gone = await h.call("DELETE", `/apps/${app.id}/images/preview`);
    expect(gone.json().data.preview).toBeNull();
    await h.call("DELETE", `/apps/${app.id}/images/preview`);
    const rows = await activityOf(h.db, "app.image.removed");
    expect(rows.filter((r) => r.targetId === app.id)).toHaveLength(1);
  });
});

describe("GET /branding/apps/:clientId/:kind", () => {
  it("serves with safe headers, immutable when v matches, 304 on etag, 404 otherwise", async () => {
    const app = await seedApp(h.db);
    await put(app.id, "preview", JPEG);
    const etag = createHash("sha256").update(JPEG).digest("hex");
    const url = `/branding/apps/${app.clientId}/preview`;
    const res = await h.app.inject({ url: `${url}?v=${etag}` });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(JPEG)).toBe(true);
    expect(res.headers["content-type"]).toBe("image/jpeg");
    expect(res.headers.etag).toBe(`"${etag}"`);
    expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["content-security-policy"]).toBe("default-src 'none'");
    expect(res.headers["cross-origin-resource-policy"]).toBe("cross-origin");

    expect((await h.app.inject({ url })).headers["cache-control"]).toBe("public, max-age=300");
    expect((await h.app.inject({ url: `${url}?v=stale` })).headers["cache-control"]).toBe(
      "public, max-age=300"
    );
    const cached = await h.app.inject({ url, headers: { "if-none-match": `"${etag}"` } });
    expect(cached.statusCode).toBe(304);

    expect((await h.app.inject({ url: `/branding/apps/${app.clientId}/logo` })).statusCode).toBe(
      404
    );
    expect((await h.app.inject({ url: `/branding/apps/no-such-app/preview` })).statusCode).toBe(
      404
    );
    expect((await h.app.inject({ url: `/branding/apps/${app.clientId}/banner` })).statusCode).toBe(
      422
    );

    await h.db.update(apps).set({ isActive: false }).where(eq(apps.id, app.id));
    expect((await h.app.inject({ url })).statusCode).toBe(404);
  });
});

describe("resolveShowcase and the sign-in layout", () => {
  it("returns null for unknown, inactive, missing and absurd client ids", async () => {
    const app = await seedApp(h.db, { isActive: false });
    expect(await resolveShowcase(h.db, app.clientId)).toBeNull();
    expect(await resolveShowcase(h.db, "nope")).toBeNull();
    expect(await resolveShowcase(h.db, undefined)).toBeNull();
    expect(await resolveShowcase(h.db, "")).toBeNull();
    expect(await resolveShowcase(h.db, "x".repeat(101))).toBeNull();
  });

  it("an app without branding resolves to its name only, and renders the generic copy", async () => {
    const app = await seedApp(h.db, { name: "Plain App" });
    const showcase = await resolveShowcase(h.db, app.clientId);
    expect(showcase).toEqual({
      clientId: app.clientId,
      appName: "Plain App",
      headline: null,
      body: null,
      colorFrom: null,
      colorTo: null,
    });
    const html = renderView("login", { showcase });
    expect(html).toContain("Satu akun untuk semua layanan Monexa.");
    expect(html).toContain("Masuk sekali, buka semua aplikasi yang Anda gunakan.");
    expect(html).toContain("Plain App");
    expect(html).not.toContain("--sc-from");
    expect(html).toContain("Satu akun, semua aplikasi");
    expect(html).toContain("Masuk aman (SSO)");
    // The secure sign-in claim appears once, as the chip, not again in the footers.
    expect(html.match(/Masuk aman/g)).toHaveLength(1);
  });

  it("renders a branded showcase: copy, colours as hex, logo and preview URLs", async () => {
    const app = await seedApp(h.db, { name: "Branded <App>" });
    await h.call("PUT", `/apps/${app.id}/branding`, {
      headline: "Kelola <b>proyek</b>",
      body: "Teks isi",
      colorFrom: "#005A6B",
      colorTo: "#007a91",
    });
    await put(app.id, "logo", PNG);
    await put(app.id, "preview", JPEG);
    const showcase = await resolveShowcase(h.db, app.clientId);
    const html = renderView("login", { showcase });
    expect(html).toContain('style="--sc-from:#005a6b;--sc-to:#007a91"');
    expect(html).toContain("Kelola &lt;b&gt;proyek&lt;/b&gt;");
    expect(html).toContain("Branded &lt;App&gt;");
    expect(html).toContain("Teks isi");
    const logoEtag = createHash("sha256").update(PNG).digest("hex");
    const previewEtag = createHash("sha256").update(JPEG).digest("hex");
    expect(html).toContain(`src="/branding/apps/${app.clientId}/logo?v=${logoEtag}"`);
    expect(html).toContain(
      `<figure class="glass shot"><img src="/branding/apps/${app.clientId}/preview?v=${previewEtag}"`
    );
    expect(html).not.toContain("Satu akun, semua aplikasi");
    expect(html).not.toContain("Portal Klien");
    expect(html).not.toContain("Satu akun untuk semua layanan Monexa.");
  });

  it("never renders a colour that is not #rrggbb, whatever is in the database", async () => {
    const app = await seedApp(h.db);
    await h.call("PUT", `/apps/${app.id}/branding`, { colorFrom: "#005a6b" });
    await h.db.execute(
      sql`update app_branding set color_to = '#ff0;x', color_from = '#12345g' where app_id = ${app.id}`
    );
    const showcase = await resolveShowcase(h.db, app.clientId);
    expect(showcase).toMatchObject({ colorFrom: null, colorTo: null });
    // And the template refuses on its own if a caller hands it something else.
    const html = renderView("login", {
      showcase: { clientId: "x", appName: "X", colorFrom: "#fff;x", colorTo: 'red" onload="y' },
    });
    expect(html).not.toContain("--sc-from");
    expect(html).not.toContain("--sc-to");
    expect(html).not.toContain("onload");
  });

  it("renders the default Monexa showcase with no app", () => {
    const html = renderView("logged-out");
    expect(html).toContain("<span>Monexa</span>");
    expect(html).toContain("Satu akun untuk semua layanan Monexa.");
    expect(html).not.toContain("showcase-logo");
    expect(html).not.toContain("Portal Klien");
  });
});
