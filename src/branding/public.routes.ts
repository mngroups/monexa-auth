import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { APP_IMAGE_KINDS } from "../db/schema/index.js";
import { findImageByClientId } from "./app-branding.repository.js";
import { findLogoByOrgId, findLogoBySlug, type LogoVariant } from "./logo.repository.js";
import { activeOrgTheme } from "./org-theme.repository.js";
import { orgThemeSchema, toTheme } from "./org-theme.service.js";

export const LOGO_PATH = (slug: string) => `/branding/orgs/${encodeURIComponent(slug)}/logo`;

type Logo = NonNullable<Awaited<ReturnType<typeof findLogoBySlug>>>;

async function sendLogo(
  request: FastifyRequest,
  reply: FastifyReply,
  variant: string | undefined,
  find: (variant: LogoVariant) => Promise<Logo | null>
) {
  const logo =
    variant === undefined || variant === "default" || variant === "dark"
      ? await find(variant ?? "default")
      : null;
  if (!logo) return reply.code(404).type("text/plain").send("Not found");
  const etag = `"${logo.etag}"`;
  reply
    .header("etag", etag)
    .header("cache-control", "public, max-age=300")
    .header("x-content-type-options", "nosniff")
    .header("content-security-policy", "default-src 'none'")
    .header("cross-origin-resource-policy", "cross-origin");
  if (request.headers["if-none-match"] === etag) return reply.code(304).send();
  return reply.type(logo.mime).send(logo.content);
}

/**
 * `GET /branding/orgs/:slug/logo`: an org's login logo, public and cached. Shown cross-origin
 * by every app's login page, so it overrides helmet's same-origin CORP; it never runs script
 * (raster only, nosniff, a deny-all CSP).
 */
export async function brandingPublicRoutes(app: FastifyInstance, { db }: { db: Db }) {
  app.withTypeProvider<ZodTypeProvider>().get(
    "/branding/orgs/:slug/logo",
    {
      schema: {
        hide: true,
        params: z.object({ slug: z.string().min(1).max(100) }),
        querystring: z.object({ variant: z.string().optional() }),
      },
    },
    (request, reply) =>
      sendLogo(request, reply, request.query.variant, (variant) =>
        findLogoBySlug(db, request.params.slug, variant)
      )
  );

  // The same logo by org id, for apps that show the active org's logo in their shell.
  app.withTypeProvider<ZodTypeProvider>().get(
    "/branding/org-logos/:orgId",
    {
      schema: {
        hide: true,
        params: z.object({ orgId: z.string().max(100) }),
        querystring: z.object({ variant: z.string().optional() }),
      },
    },
    (request, reply) => {
      const id = z.uuid().safeParse(request.params.orgId);
      return sendLogo(request, reply, request.query.variant, async (variant) =>
        id.success ? findLogoByOrgId(db, id.data, variant) : null
      );
    }
  );

  // An org's app theme, read by the apps' servers. By id: apps know the active org's id, and a
  // slug can be renamed. Plain JSON, no envelope: a public asset like the logos.
  app.withTypeProvider<ZodTypeProvider>().get(
    "/branding/org-themes/:orgId",
    {
      schema: {
        hide: true,
        params: z.object({ orgId: z.string().max(100) }),
        response: { 200: orgThemeSchema },
      },
    },
    async (request, reply) => {
      const id = z.uuid().safeParse(request.params.orgId);
      const theme = id.success ? await activeOrgTheme(db, id.data) : undefined;
      if (theme === undefined) return reply.callNotFound();
      return reply.header("cache-control", "public, max-age=300").send(toTheme(theme));
    }
  );

  // An app's sign-in logo/preview, by client id. The `v` etag makes the URL immutable.
  app.withTypeProvider<ZodTypeProvider>().get(
    "/branding/apps/:clientId/:kind",
    {
      schema: {
        hide: true,
        params: z.object({ clientId: z.string().min(1).max(100), kind: z.enum(APP_IMAGE_KINDS) }),
        querystring: z.object({ v: z.string().max(100).optional() }),
      },
    },
    async (request, reply) => {
      const image = await findImageByClientId(db, request.params.clientId, request.params.kind);
      if (!image) return reply.code(404).type("text/plain").send("Not found");
      const etag = `"${image.etag}"`;
      reply
        .header("etag", etag)
        .header(
          "cache-control",
          request.query.v === image.etag
            ? "public, max-age=31536000, immutable"
            : "public, max-age=300"
        )
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "default-src 'none'")
        .header("cross-origin-resource-policy", "cross-origin");
      if (request.headers["if-none-match"] === etag) return reply.code(304).send();
      return reply.type(image.mime).send(image.content);
    }
  );
}
