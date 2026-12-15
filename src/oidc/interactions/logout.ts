import type Provider from "oidc-provider";
import type { KoaContextWithOIDC } from "oidc-provider";
import type { Env } from "../../env.js";
import { readAppSignIns } from "../app-sign-ins.js";
import { revokeGrant } from "../grant-access.js";

type LogoutEnv = Pick<Env, "OIDC_COOKIE_KEYS" | "OIDC_ISSUER">;

/** The account the app asking for the logout uses, when this browser has a record of it. */
function accountOfApp(ctx: KoaContextWithOIDC, env: LogoutEnv) {
  const signIns = readAppSignIns(ctx.get("cookie"), env.OIDC_COOKIE_KEYS);
  const clientId = ctx.oidc.entities.Client?.clientId;
  return { signIns, accountId: clientId ? signIns.get(clientId)?.accountId : undefined };
}

/**
 * Whether a logout ends the central session: only when the app that asks uses the session's
 * account. An app still on an earlier account must not sign the current one out.
 */
export function endsCentralSession(ctx: KoaContextWithOIDC, env: LogoutEnv): boolean {
  const { accountId } = accountOfApp(ctx, env);
  return !accountId || accountId === ctx.oidc.session?.accountId;
}

/**
 * Provider middleware: after a confirmed logout, ends the account's grants in every app of
 * this browser. The central session only knows the apps signed in since the last account
 * change, so the rest come from the browser's own record.
 */
export function endAccountSignIns(provider: Provider, env: LogoutEnv) {
  const resumePrefix = `${env.OIDC_ISSUER}/oidc/auth/`;
  return async (ctx: KoaContextWithOIDC, next: () => Promise<void>): Promise<void> => {
    await next();
    // 303 = the provider accepted the form (its xsrf check included).
    if (ctx.oidc?.route !== "end_session_confirm" || ctx.status !== 303) return;
    // An account change goes through the same endpoint, then resumes the authorization. It is
    // not a logout: the record already holds the grant that was just created.
    const state = ctx.oidc.session?.state as { postLogoutRedirectUri?: string } | undefined;
    if (state?.postLogoutRedirectUri?.startsWith(resumePrefix)) return;

    const { signIns, accountId } = accountOfApp(ctx, env);
    if (!accountId) return;
    for (const [clientId, signIn] of signIns) {
      if (signIn.accountId !== accountId) continue;
      const grant = await provider.Grant.find(signIn.grantId);
      if (grant?.accountId !== accountId || grant.clientId !== clientId) continue;
      await revokeGrant(provider, signIn.grantId);
    }
  };
}
