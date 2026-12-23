import { envelopeSchema } from "@mono/server-kit";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Db } from "../db/client.js";
import type { Env } from "../env.js";
import * as service from "./app-members.service.js";
import { registerServiceGuard, requireService, serviceOf } from "./guard.js";
import { SERVICE_PREFIX } from "./provision.routes.js";
import { SERVICE_SCOPES } from "./scopes.js";

const orgParams = z.object({ orgId: z.uuid() });
const memberParams = orgParams.extend({ userId: z.uuid() });
const acting = z.object({ actor_user_id: z.uuid() });
const roleIds = z.array(z.uuid()).min(1).max(100);

const memberSchema = z.object({
  user_id: z.string(),
  name: z.string(),
  email: z.string(),
  /** Only the calling app's roles; the kept ones while suspended. */
  roles: z.array(z.object({ id: z.string(), name: z.string() })),
  active: z.boolean(),
  can_reset_password: z.boolean(),
});
/** The list also says what each person's roles allow (empty when they are not active). */
const listedMemberSchema = memberSchema.extend({ permissions: z.array(z.string()) });
const roleSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  /** Sorted ascending. */
  permissions: z.array(z.string()),
});

/** For answers that carry a password. */
const noStore = (reply: FastifyReply) =>
  reply.header("cache-control", "no-store").header("pragma", "no-cache");

/**
 * An app's managers run its members from inside the app. The app names who is acting
 * (`actor_user_id`) and is responsible for checking that they may; only the calling app's own
 * roles are ever shown or changed.
 */
export async function appMemberRoutes(app: FastifyInstance, { db, env }: { db: Db; env: Env }) {
  registerServiceGuard(app);
  app.addHook("onRequest", requireService({ db, env }, SERVICE_SCOPES.membersManage));
  const r = app.withTypeProvider<ZodTypeProvider>();
  const base = `${SERVICE_PREFIX}/orgs/:orgId`;
  const meta = { tags: ["service"], security: [{ bearerAuth: [] }] };
  const scopeOf = (request: FastifyRequest, orgId: string): service.AppScope => {
    const { appId, clientId } = serviceOf(request);
    return { appId, clientId, orgId };
  };

  r.get(
    `${base}/members`,
    {
      schema: {
        ...meta,
        summary: "People who use the calling app in the org, or are suspended from it",
        params: orgParams,
        response: { 200: envelopeSchema(z.object({ items: z.array(listedMemberSchema) })) },
      },
    },
    async (request, reply) => {
      const scope = scopeOf(request, request.params.orgId);
      reply.ok({ items: await service.listAppMembers(db, scope) });
    }
  );

  r.get(
    `${base}/roles`,
    {
      schema: {
        ...meta,
        summary: "The calling app's roles",
        params: orgParams,
        response: { 200: envelopeSchema(z.object({ items: z.array(roleSchema) })) },
      },
    },
    async (request, reply) => {
      const scope = scopeOf(request, request.params.orgId);
      reply.ok({ items: await service.listAppRoles(db, scope) });
    }
  );

  r.post(
    `${base}/members`,
    {
      schema: {
        ...meta,
        summary: "Give a person the calling app by email, creating the account when there is none",
        params: orgParams,
        body: acting.extend({
          email: z
            .string()
            .trim()
            .pipe(z.email().max(254))
            .transform((v) => v.toLowerCase()),
          name: z.string().trim().min(1).max(120),
          role_ids: roleIds,
        }),
        response: {
          200: envelopeSchema(
            z.object({
              member: memberSchema,
              created: z.boolean(),
              temporary_password: z.string().optional(),
            })
          ),
        },
      },
    },
    async (request, reply) => {
      const { actor_user_id: actorUserId, email, name, role_ids } = request.body;
      const scope = { ...scopeOf(request, request.params.orgId), actorUserId };
      noStore(reply);
      reply.ok(await service.addAppMember(db, scope, { email, name, roleIds: role_ids }));
    }
  );

  r.put(
    `${base}/members/:userId/roles`,
    {
      schema: {
        ...meta,
        summary: "Replace a person's roles of the calling app",
        params: memberParams,
        body: acting.extend({ role_ids: roleIds }),
        response: { 200: envelopeSchema(memberSchema) },
      },
    },
    async (request, reply) => {
      const { orgId, userId } = request.params;
      const scope = { ...scopeOf(request, orgId), actorUserId: request.body.actor_user_id };
      reply.ok(await service.setAppMemberRoles(db, scope, userId, request.body.role_ids));
    }
  );

  for (const [verb, summary, run] of [
    [
      "deactivate",
      "Suspend a person from the calling app, keeping their roles",
      service.suspendAppMember,
    ],
    ["activate", "Give a suspended person the calling app back", service.restoreAppMember],
  ] as const) {
    r.post(
      `${base}/members/:userId/${verb}`,
      {
        schema: {
          ...meta,
          summary,
          params: memberParams,
          body: acting,
          response: { 200: envelopeSchema(memberSchema) },
        },
      },
      async (request, reply) => {
        const { orgId, userId } = request.params;
        const scope = { ...scopeOf(request, orgId), actorUserId: request.body.actor_user_id };
        reply.ok(await run(db, scope, userId));
      }
    );
  }

  r.post(
    `${base}/members/:userId/remove`,
    {
      schema: {
        ...meta,
        summary: "Take the calling app away; the membership too when no other app uses it",
        params: memberParams,
        body: acting,
        response: { 200: envelopeSchema(z.object({ user_id: z.string() })) },
      },
    },
    async (request, reply) => {
      const { orgId, userId } = request.params;
      const scope = { ...scopeOf(request, orgId), actorUserId: request.body.actor_user_id };
      reply.ok(await service.removeAppMember(db, scope, userId));
    }
  );

  r.post(
    `${base}/members/:userId/reset-password`,
    {
      schema: {
        ...meta,
        summary: "Set a temporary password, for an account only this org and this app use",
        params: memberParams,
        body: acting,
        response: { 200: envelopeSchema(z.object({ temporary_password: z.string() })) },
      },
    },
    async (request, reply) => {
      const { orgId, userId } = request.params;
      const scope = { ...scopeOf(request, orgId), actorUserId: request.body.actor_user_id };
      noStore(reply);
      reply.ok(await service.resetAppMemberPassword(db, scope, userId));
    }
  );
}
