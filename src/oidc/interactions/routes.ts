import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { errors } from "oidc-provider";
import { z } from "zod";
import { resolveShowcase } from "../../branding/app-branding.service.js";
import { resolveBrand } from "../../branding/resolve-brand.js";
import { appSignInCookie, readAppSignIns } from "../app-sign-ins.js";
import { appReturnOf, lastAppCookie, readLastApp } from "../last-app-cookie.js";
import { lastOrgCookie, readLastOrg } from "../last-org-cookie.js";
import { allowFormRedirect } from "./csp.js";
import { renderView } from "./render.js";
import {
  type Interaction,
  type InteractionDeps,
  type Outcome,
  showInteraction,
  submitInteraction,
} from "./service.js";

export const INTERACTION_PREFIX = "/interaction";

const params = z.object({ uid: z.string().min(1) });
const field = z.string().optional();
const form = z.object({
  uid: field,
  step: field,
  identifier: field,
  password: field,
  current_password: field,
  new_password: field,
  confirm_password: field,
  org_id: field,
});

class ForeignInteraction extends Error {}

/**
 * The interaction behind this request's cookie, which must be the one in the URL (and in the
 * form's `uid`): the provider binds the interaction to its cookie (SameSite=Lax, scoped to
 * `/interaction/<uid>`), so a form posted from elsewhere has no matching interaction.
 */
async function loadInteraction(
  deps: InteractionDeps,
  request: FastifyRequest,
  reply: FastifyReply,
  uid: string,
  formUid?: string
): Promise<Interaction> {
  const interaction = await deps.provider.interactionDetails(request.raw, reply.raw);
  if (interaction.uid !== uid || (formUid !== undefined && formUid !== uid)) {
    throw new ForeignInteraction();
  }
  return interaction;
}

function sendHtml(reply: FastifyReply, status: number, html: string, formTarget?: string) {
  const csp = allowFormRedirect(reply.getHeader("content-security-policy") as string, formTarget);
  if (csp) reply.header("content-security-policy", csp);
  return reply
    .code(status)
    .type("text/html; charset=utf-8")
    .header("cache-control", "no-store")
    .send(html);
}

async function respond(
  deps: InteractionDeps,
  request: FastifyRequest,
  reply: FastifyReply,
  interaction: Interaction,
  outcome: Outcome
) {
  if (outcome.kind === "render") {
    // The forms' redirect chain ends at the app's (validated) redirect_uri.
    const target = interaction.params.redirect_uri as string | undefined;
    const clientId = interaction.params.client_id as string;
    const admin = clientId === deps.env.ADMIN_CLIENT_ID;
    const brand = await resolveBrand(deps.db, {
      hint: interaction.params.org_hint,
      // A platform admin may enter any org: their last one says nothing about the console.
      remembered: admin ? undefined : { orgId: readLastOrg(request.headers.cookie), clientId },
    });
    const showcase = admin ? null : await resolveShowcase(deps.db, clientId);
    // Remembered so that this page, once expired, can still link back to its app.
    const secure = deps.env.OIDC_ISSUER.startsWith("https:");
    reply.raw.appendHeader("set-cookie", lastAppCookie(clientId, { secure }));
    return sendHtml(
      reply,
      outcome.status,
      renderView(outcome.view, {
        ...outcome.data,
        brand,
        showcase,
        admin,
      }),
      target
    );
  }
  reply.hijack();
  const secure = deps.env.OIDC_ISSUER.startsWith("https:");
  reply.raw.appendHeader("set-cookie", lastOrgCookie(outcome.orgId, { secure }));
  for (const [clientId, signIn] of outcome.signIns) {
    const cookie = appSignInCookie(clientId, signIn, {
      keys: deps.env.OIDC_COOKIE_KEYS,
      secure,
    });
    reply.raw.appendHeader("set-cookie", cookie);
  }
  await deps.provider.interactionFinished(request.raw, reply.raw, outcome.result, {
    mergeWithLastSubmission: false,
  });
}

/**
 * An expired or foreign interaction is a 400 page, never a provider stack trace. The interaction
 * is gone, so the page links back to the app whose sign-in page this browser showed last (which
 * starts a fresh sign-in), or else offers the browser's back button.
 */
async function guarded(
  deps: InteractionDeps,
  request: FastifyRequest,
  reply: FastifyReply,
  run: () => Promise<unknown>
) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ForeignInteraction || error instanceof errors.SessionNotFound) {
      const clientId = readLastApp(request.headers.cookie);
      const [retry, showcase] = await Promise.all([
        appReturnOf(deps.db, clientId).catch(() => null),
        clientId && clientId !== deps.env.ADMIN_CLIENT_ID
          ? resolveShowcase(deps.db, clientId).catch(() => null)
          : null,
      ]);
      return sendHtml(
        reply,
        400,
        renderView("expired", {
          retry,
          showcase,
          admin: clientId === deps.env.ADMIN_CLIENT_ID,
        })
      );
    }
    throw error;
  }
}

/**
 * `/interaction/:uid`: the login, change-password and org-picker pages the provider sends the
 * browser to. Normal Fastify routes (global per-IP rate limit), HTML instead of the envelope.
 */
export async function interactionRoutes(app: FastifyInstance, deps: InteractionDeps) {
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_request, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string)))
  );
  const r = app.withTypeProvider<ZodTypeProvider>();
  const audit = (request: FastifyRequest) => ({
    ip: request.ip,
    userAgent: request.headers["user-agent"] || undefined,
  });
  const signInsOf = (request: FastifyRequest) =>
    readAppSignIns(request.headers.cookie, deps.env.OIDC_COOKIE_KEYS);

  // Not JSON API routes: browser pages, so no response schemas and no envelope.
  r.get(`${INTERACTION_PREFIX}/:uid`, { schema: { hide: true, params } }, (request, reply) =>
    guarded(deps, request, reply, async () => {
      const interaction = await loadInteraction(deps, request, reply, request.params.uid);
      const outcome = await showInteraction(deps, interaction, audit(request), signInsOf(request));
      await respond(deps, request, reply, interaction, outcome);
    })
  );

  r.post(
    `${INTERACTION_PREFIX}/:uid`,
    { schema: { hide: true, params, body: form } },
    (request, reply) =>
      guarded(deps, request, reply, async () => {
        const interaction = await loadInteraction(
          deps,
          request,
          reply,
          request.params.uid,
          request.body.uid ?? ""
        );
        const outcome = await submitInteraction(
          deps,
          interaction,
          request.body,
          audit(request),
          signInsOf(request)
        );
        await respond(deps, request, reply, interaction, outcome);
      })
  );
}
