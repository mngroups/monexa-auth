import { AppError, MESSAGES } from "@mono/server-kit";
import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest, onRequestAsyncHookHandler } from "fastify";
import { verifyOwnPayload } from "../auth/verify-own-token.js";
import type { Db } from "../db/client.js";
import { apps } from "../db/schema/index.js";
import type { Env } from "../env.js";
import { MESSAGES_AUTH } from "../messages.js";

/** The app calling `/api/service/*`, from its verified client_credentials access token. */
export type ServiceContext = { appId: string; clientId: string; scopes: string[] };

declare module "fastify" {
  interface FastifyRequest {
    service?: ServiceContext;
  }
}

function bearerToken(request: FastifyRequest): string {
  const match = /^Bearer (\S+)$/i.exec(request.headers.authorization ?? "");
  if (!match?.[1]) throw new AppError(401, MESSAGES.invalidToken);
  return match[1];
}

/** Call once on the instance (or encapsulated scope) that holds the guarded routes. */
export function registerServiceGuard(app: FastifyInstance): void {
  if (!app.hasRequestDecorator("service")) app.decorateRequest("service", undefined);
}

export function serviceOf(request: FastifyRequest): ServiceContext {
  if (!request.service) throw new AppError(401, MESSAGES.invalidToken);
  return request.service;
}

/**
 * `onRequest` hook for service routes: the bearer token must be an access token this
 * provider issued through `client_credentials` (`sub` is the client id, `aud` the client id,
 * no `org_id`) carrying `scope`. Missing/invalid token → 401; a user token, a missing scope,
 * or an app that is gone, inactive, or no longer allowed `client_credentials` → 403 (the
 * database is re-read on every request, so deactivating an app cuts a live token). Sets
 * `request.service`.
 */
export function requireService(
  { env, db }: { env: Env; db: Db },
  scope: string
): onRequestAsyncHookHandler {
  return async (request) => {
    const claims = await verifyOwnPayload(env, bearerToken(request));
    const clientId = claims.client_id;
    if (
      typeof clientId !== "string" ||
      claims.sub !== clientId ||
      claims.aud !== clientId ||
      claims.org_id !== undefined
    ) {
      throw new AppError(403, MESSAGES_AUTH.serviceTokenRequired);
    }
    const scopes = typeof claims.scope === "string" ? claims.scope.split(" ") : [];
    if (!scopes.includes(scope)) throw new AppError(403, MESSAGES.forbidden);
    const [app] = await db
      .select({ id: apps.id, isActive: apps.isActive, allowedGrants: apps.allowedGrants })
      .from(apps)
      .where(eq(apps.clientId, clientId));
    if (!app?.isActive || !app.allowedGrants.includes("client_credentials")) {
      throw new AppError(403, MESSAGES.forbidden);
    }
    request.service = { appId: app.id, clientId, scopes };
  };
}
