import { envelopeSchema } from "@mono/server-kit";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Db } from "../db/client.js";
import type { Env } from "../env.js";
import { registerServiceGuard, requireService, serviceOf } from "./guard.js";
import { provisionMember } from "./provision.service.js";
import { SERVICE_SCOPES } from "./scopes.js";

export const SERVICE_PREFIX = "/api/service";

export async function serviceRoutes(app: FastifyInstance, { db, env }: { db: Db; env: Env }) {
  registerServiceGuard(app);
  app.addHook("onRequest", requireService({ db, env }, SERVICE_SCOPES.membersProvision));
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post(
    `${SERVICE_PREFIX}/orgs/:orgId/members/provision`,
    {
      schema: {
        tags: ["service"],
        security: [{ bearerAuth: [] }],
        summary:
          "Create (or find) a member of the org for the calling app and give them one of the app's roles",
        params: z.object({ orgId: z.uuid() }),
        body: z.object({
          email: z
            .email()
            .max(254)
            .transform((v) => v.toLowerCase()),
          name: z.string().trim().min(1).max(100),
          roleName: z.string().trim().min(1).max(100),
        }),
        response: {
          200: envelopeSchema(
            z.object({
              user_id: z.string(),
              email: z.string(),
              name: z.string(),
              created: z.boolean(),
              temporary_password: z.string().optional(),
            })
          ),
        },
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store").header("pragma", "no-cache");
      reply.ok(await provisionMember(db, serviceOf(request), request.params.orgId, request.body));
    }
  );
}
