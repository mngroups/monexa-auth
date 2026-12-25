import { envelopeSchema } from "@mono/server-kit";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Db } from "../db/client.js";
import type { Env } from "../env.js";
import { registerServiceGuard, requireService, serviceOf } from "./guard.js";
import { listAppOrgs } from "./orgs.repository.js";
import { SERVICE_PREFIX } from "./provision.routes.js";
import { SERVICE_SCOPES } from "./scopes.js";

const view = envelopeSchema(
  z.object({ items: z.array(z.object({ id: z.string(), name: z.string(), slug: z.string() })) })
);

/** The active orgs that enabled the calling app, for an app's org picker. */
export async function orgsRoutes(app: FastifyInstance, { db, env }: { db: Db; env: Env }) {
  registerServiceGuard(app);
  app.addHook("onRequest", requireService({ db, env }, SERVICE_SCOPES.orgsRead));
  app.withTypeProvider<ZodTypeProvider>().get(
    `${SERVICE_PREFIX}/orgs`,
    {
      schema: {
        tags: ["service"],
        security: [{ bearerAuth: [] }],
        summary: "The active orgs that enabled the calling app, by name",
        response: { 200: view },
      },
    },
    async (request, reply) => {
      reply.ok({ items: await listAppOrgs(db, serviceOf(request).appId) });
    }
  );
}
