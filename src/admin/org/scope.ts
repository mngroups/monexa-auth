import { isGranted } from "@mono/auth";
import { AppError } from "@mono/server-kit";
import type { FastifyInstance, FastifyRequest, onRequestAsyncHookHandler } from "fastify";
import { z } from "zod";
import type { Db } from "../../db/client.js";
import type { Env } from "../../env.js";
import { PERMISSIONS } from "../../permissions.js";
import { requireAdmin } from "../guard.js";
import { idParams, PLATFORM_PREFIX } from "../platform/common.js";
import { requireOrg } from "../platform/orgs.service.js";
import { ORG_PREFIX, orgOf } from "./common.js";

/** Which org the member and role routes act on, and who may call them. */
export type MemberScope = {
  /** What comes before `/members` and `/roles`. */
  prefix: string;
  tag: "admin-org" | "admin-platform";
  /** Path params of the prefix itself. */
  params: z.ZodObject<Record<never, never>>;
  /** The route group's own guard; null when the parent scope already guards. */
  guard(permission: string): onRequestAsyncHookHandler | null;
  orgOf(request: FastifyRequest): string;
  /** Whether the caller may give roles. */
  canAssign(request: FastifyRequest): boolean;
};

type Deps = { db: Db; env: Env };

/** `/api/admin/org`: the token's own org, for org admins. Never an org from request input. */
export const ownOrgScope = (deps: Deps): MemberScope => ({
  prefix: ORG_PREFIX,
  tag: "admin-org",
  params: z.object({}),
  guard: (permission) => requireAdmin(deps, permission),
  orgOf,
  canAssign: ({ admin }) =>
    admin?.isPlatformAdmin === true ||
    isGranted(new Set(admin?.permissions), PERMISSIONS.roleAssign),
});

/** `/api/admin/platform/orgs/:id`: any org, behind the platform guard (`platform:all`). */
export const platformOrgScope = (): MemberScope => ({
  prefix: `${PLATFORM_PREFIX}/orgs/:id`,
  tag: "admin-platform",
  params: idParams,
  guard: () => null,
  orgOf: (request) => (request.params as z.infer<typeof idParams>).id,
  canAssign: () => true,
});

/** Shared route metadata: documented as bearer-protected. */
export const scopeMeta = (scope: MemberScope) => ({
  tags: [scope.tag],
  security: [{ bearerAuth: [] }],
});

/** Guards a route group and answers 404 when the org in the path does not exist. */
export function applyScope(app: FastifyInstance, db: Db, scope: MemberScope, permission: string) {
  const guard = scope.guard(permission);
  if (guard) app.addHook("onRequest", guard);
  app.addHook("preHandler", async (request) => {
    if (!request.admin) throw new AppError(401, "unauthenticated");
    await requireOrg(db, scope.orgOf(request));
  });
}
