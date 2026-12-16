import { AppError, envelopeSchema } from "@mono/server-kit";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Db } from "../db/client.js";
import type { Env } from "../env.js";
import { countAppMembers, getMemberLimit, setMemberLimit } from "../members/member-limits.js";
import { MESSAGES_AUTH } from "../messages.js";
import { registerServiceGuard, requireService, serviceOf } from "./guard.js";
import { findOrg } from "./provision.repository.js";
import { SERVICE_PREFIX } from "./provision.routes.js";
import { SERVICE_SCOPES } from "./scopes.js";

const params = z.object({ orgId: z.uuid() });
const view = envelopeSchema(z.object({ max_members: z.number().nullable(), used: z.number() }));

/**
 * The calling app's own member limit for an org. The app need not be enabled for the org yet:
 * an app may create its side of an org first.
 */
export async function memberLimitRoutes(app: FastifyInstance, { db, env }: { db: Db; env: Env }) {
  registerServiceGuard(app);
  app.addHook("onRequest", requireService({ db, env }, SERVICE_SCOPES.membersLimit));
  const r = app.withTypeProvider<ZodTypeProvider>();
  const url = `${SERVICE_PREFIX}/orgs/:orgId/member-limit`;
  const meta = { tags: ["service"], security: [{ bearerAuth: [] }], params };

  async function requireOrg(orgId: string): Promise<void> {
    if (!(await findOrg(db, orgId))) throw new AppError(404, MESSAGES_AUTH.orgNotFound);
  }
  async function viewOf(orgId: string, appId: string) {
    const limit = await getMemberLimit(db, orgId, appId);
    return {
      max_members: limit?.maxMembers ?? null,
      used: await countAppMembers(db, orgId, appId),
    };
  }

  r.get(
    url,
    {
      schema: {
        ...meta,
        summary: "The calling app's member limit for the org, and how many it uses",
        response: { 200: view },
      },
    },
    async (request, reply) => {
      await requireOrg(request.params.orgId);
      reply.ok(await viewOf(request.params.orgId, serviceOf(request).appId));
    }
  );

  r.put(
    url,
    {
      schema: {
        ...meta,
        summary: "Set the calling app's member limit for the org (null removes it)",
        body: z.object({
          max_members: z.number().int().min(0).max(100_000).nullable(),
          upgrade_hint: z.string().trim().min(1).max(200).nullable(),
        }),
        response: { 200: view },
      },
    },
    async (request, reply) => {
      const { orgId } = request.params;
      const { appId } = serviceOf(request);
      await requireOrg(orgId);
      await setMemberLimit(db, orgId, appId, {
        maxMembers: request.body.max_members,
        upgradeHint: request.body.upgrade_hint,
      });
      reply.ok(await viewOf(orgId, appId));
    }
  );
}
