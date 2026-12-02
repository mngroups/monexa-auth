import { envelopeSchema } from "@mono/server-kit";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import * as service from "../../branding/app-branding.service.js";
import { readLogoUpload } from "../../branding/upload.js";
import type { Db } from "../../db/client.js";
import { APP_IMAGE_KINDS } from "../../db/schema/index.js";
import { actorOf, idParams, isoDate, PLATFORM_PREFIX, routeMeta } from "./common.js";

const imageMeta = z.object({ etag: z.string(), size: z.number().int(), updatedAt: isoDate });

export const brandingSchema = z.object({
  headline: z.string().nullable(),
  body: z.string().nullable(),
  colorFrom: z.string().nullable(),
  colorTo: z.string().nullable(),
  logo: imageMeta.nullable(),
  preview: imageMeta.nullable(),
});

// Colours are checked in the service (exact 422 copy); the cap only bounds the input.
const colour = z.string().max(32).nullable().optional();

/** `/api/admin/platform/apps/:id/{branding,images/:kind}`: the app's sign-in showcase. */
export async function appBrandingRoutes(app: FastifyInstance, { db }: { db: Db }) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const base = `${PLATFORM_PREFIX}/apps/:id`;
  const imageParams = idParams.extend({ kind: z.enum(APP_IMAGE_KINDS) });

  r.get(
    `${base}/branding`,
    {
      schema: {
        ...routeMeta,
        summary: "The app's sign-in showcase: text, colours and image state",
        params: idParams,
        response: { 200: envelopeSchema(brandingSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.getBranding(db, request.params.id));
    }
  );

  r.put(
    `${base}/branding`,
    {
      schema: {
        ...routeMeta,
        summary:
          "Set the showcase text and gradient colours (`null` clears a field; colours `#rrggbb`, readable under white text)",
        params: idParams,
        body: z.object({
          headline: z.string().max(80).nullable().optional(),
          body: z.string().max(240).nullable().optional(),
          colorFrom: colour,
          colorTo: colour,
        }),
        response: { 200: envelopeSchema(brandingSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.updateBranding(db, actorOf(request), request.params.id, request.body));
    }
  );

  r.put(
    `${base}/images/:kind`,
    {
      schema: {
        ...routeMeta,
        summary:
          "Upload or replace the app's `logo` (max 512 KB) or `preview` (max 1.5 MB) image: PNG, JPEG or WebP, multipart field `file`",
        consumes: ["multipart/form-data"],
        params: imageParams,
        response: { 200: envelopeSchema(brandingSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(
        await service.setImage(
          db,
          actorOf(request),
          request.params.id,
          request.params.kind,
          await readLogoUpload(request)
        )
      );
    }
  );

  r.delete(
    `${base}/images/:kind`,
    {
      schema: {
        ...routeMeta,
        summary: "Remove the app's `logo` or `preview` image",
        params: imageParams,
        response: { 200: envelopeSchema(brandingSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(
        await service.removeImage(db, actorOf(request), request.params.id, request.params.kind)
      );
    }
  );
}
