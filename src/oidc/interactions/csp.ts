import type { KoaContextWithOIDC } from "oidc-provider";

/**
 * Widens helmet's `form-action 'self'` by the one origin this page's form ends up at.
 * Browsers apply form-action to the redirects after a submit too (login → provider → the
 * app's callback; logout → the app's logged-out page), so that origin must be allowed, while
 * every other target stays blocked: the backstop against an injected form exfiltrating the
 * typed password. `target` must already be validated (a registered redirect URI).
 */
export function allowFormRedirect(
  csp: string | undefined,
  target: string | undefined
): string | undefined {
  const origin = target ? URL.parse(target)?.origin : undefined;
  if (!csp || !origin || origin === "null") return csp;
  return csp.replace(/form-action 'self'/, `form-action 'self' ${origin}`);
}

/**
 * Provider middleware for the provider's self-submitting forms that post to the logout confirm
 * endpoint, whose redirect chain leaves this origin:
 * - `/session/end` (our logout page with a session, the provider's form without one) ends at
 *   the post_logout_redirect_uri the provider has validated by then;
 * - `resume` when another account signs in over a session: the provider first logs the old
 *   account out with a form, then resumes the authorization, ending at the app's callback
 *   (the interaction's redirect_uri, validated at the authorize). Without its origin the
 *   browser blocks the last hop and the sign-in stops on a blank page.
 */
export async function allowPostLogoutRedirect(
  ctx: KoaContextWithOIDC,
  next: () => Promise<void>
): Promise<void> {
  await next();
  // `ctx.oidc` exists only on the provider's own routes.
  const route = ctx.oidc?.route;
  let target: string | undefined;
  if (route === "end_session") {
    target = ctx.oidc.params?.post_logout_redirect_uri as string | undefined;
  } else if (route === "resume" && ctx.response.is("html")) {
    target = ctx.oidc.entities.Interaction?.params?.redirect_uri as string | undefined;
  }
  if (!target) return;
  const csp = allowFormRedirect(ctx.response.get("content-security-policy"), target);
  if (csp) ctx.set("content-security-policy", csp);
}
