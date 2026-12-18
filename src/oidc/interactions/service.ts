import { MESSAGES } from "@mono/server-kit";
import { eq } from "drizzle-orm";
import type Provider from "oidc-provider";
import type { Client, InteractionResults } from "oidc-provider";
import { eligibleOrgs } from "../../access/eligibility.js";
import { matchesOrgHint } from "../../access/org-hint.js";
import { resolveAccess } from "../../access/permissions.js";
import { logActivity } from "../../activity/log.js";
import type { Db } from "../../db/client.js";
import { users } from "../../db/schema/index.js";
import type { Env } from "../../env.js";
import { MESSAGES_AUTH } from "../../messages.js";
import { findUserByIdentifier } from "../../users/lookup.js";
import { newPasswordError } from "../../users/password-policy.js";
import { checkPasswordLogin, hashPassword } from "../../users/passwords.js";
import type { AppSignIn } from "../app-sign-ins.js";
import {
  appClient,
  type GrantRefusal,
  grantTtl,
  type OrgGrant,
  revokeGrant,
} from "../grant-access.js";
import { revokeGrants } from "../revoke.js";
import type { ViewName } from "./render.js";

export type Interaction = Awaited<ReturnType<Provider["interactionDetails"]>>;

type Session = NonNullable<Awaited<ReturnType<Provider["Session"]["findByUid"]>>>;

export type InteractionDeps = { db: Db; env: Env; provider: Provider };
export type Audit = { ip?: string; userAgent?: string };

/** What the route does next: render a page, or finish the interaction (back to the provider). */
export type Outcome =
  | { kind: "render"; view: ViewName; status: number; data: Record<string, unknown> }
  | { kind: "finish"; result: InteractionResults; signIns: SignIns; orgId: string };

/** Form fields of the interaction pages (all optional: a form can be tampered with). */
export type InteractionForm = {
  step?: string;
  identifier?: string;
  password?: string;
  current_password?: string;
  new_password?: string;
  confirm_password?: string;
  org_id?: string;
};

/**
 * Progress kept on the Interaction itself (in the store, never in memory): who signed in,
 * whether by password in this interaction, whether the app's change of account must still be
 * confirmed, and whether a password change is still owed.
 */
type FlowState = {
  accountId: string;
  passwordLogin: boolean;
  confirmAccount?: boolean;
  changePassword?: boolean;
};

/** Each app's last sign-in in this browser, by client id (see `app-sign-ins.ts`). */
type SignIns = ReadonlyMap<string, AppSignIn>;

type Ctx = InteractionDeps & {
  interaction: Interaction;
  client: Client;
  audit: Audit;
  signIns: SignIns;
  /** This app's entry in `signIns`. */
  previous: AppSignIn | undefined;
};

function render(ctx: Ctx, view: ViewName, data: Record<string, unknown> = {}, status = 200) {
  return { kind: "render", view, status, data: { uid: ctx.interaction.uid, ...data } } as const;
}

function stateOf(interaction: Interaction): FlowState | undefined {
  return interaction.result?.monexa as FlowState | undefined;
}

async function saveState(interaction: Interaction, state: FlowState): Promise<void> {
  interaction.result = { monexa: state };
  await interaction.save(interaction.exp - Math.floor(Date.now() / 1000));
}

async function logFailure(ctx: Ctx, reason: GrantRefusal, userId: string | null) {
  await logActivity(ctx.db, {
    actorUserId: userId,
    orgId: null,
    action: "auth.login.failed",
    targetType: "user",
    // Never the submitted identifier: users sometimes type their password into it.
    targetId: userId ?? "unknown",
    ...ctx.audit,
    metadata: { client_id: ctx.client.clientId, reason },
  });
}

async function activeUser(db: Db, userId: string) {
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  return user?.isActive ? user : undefined;
}

/** The interaction's client; `undefined` once the app is deactivated. */
async function loadClient(deps: InteractionDeps, interaction: Interaction) {
  return deps.provider.Client.find(interaction.params.client_id as string);
}

/** The app was deactivated since the authorize: nowhere to send the browser back to. */
function clientGone(interaction: Interaction): Outcome {
  return {
    kind: "render",
    view: "error",
    status: 400,
    data: { uid: interaction.uid, message: MESSAGES.badRequest },
  };
}

/** GET: the page for where the interaction stands. */
export async function showInteraction(
  deps: InteractionDeps,
  interaction: Interaction,
  audit: Audit,
  signIns: SignIns
): Promise<Outcome> {
  const client = await loadClient(deps, interaction);
  if (!client) return clientGone(interaction);
  const previous = signIns.get(client.clientId);
  const ctx: Ctx = { ...deps, interaction, client, audit, signIns, previous };

  const state = stateOf(interaction);
  if (state) return continueFrom(ctx, state);

  // A central session already exists (another app, or a remembered grant that no longer
  // fits): no password again, but the user must still be active and pick the org.
  const sessionAccount = interaction.prompt.name === "consent" && interaction.session?.accountId;
  if (sessionAccount) {
    const user = await activeUser(deps.db, sessionAccount);
    if (!user) return render(ctx, "login");
    // Not a dead end: the app's previous account, or another one, can sign in instead.
    if ((await orgsOf(ctx, user.id)).length === 0) {
      return noAccessPage(
        ctx,
        user.id,
        MESSAGES_AUTH.noAppAccessCurrent(user.email, appName(client))
      );
    }
    const next: FlowState = {
      accountId: user.id,
      passwordLogin: false,
      // The app was on another account: never move it to the session's one silently.
      ...(ctx.previous && ctx.previous.accountId !== user.id ? { confirmAccount: true } : {}),
      ...(user.mustChangePassword ? { changePassword: true } : {}),
    };
    await saveState(interaction, next);
    return continueFrom(ctx, next);
  }
  return render(ctx, "login");
}

const appName = (client: Client) => client.clientName ?? client.clientId;

/**
 * The account this app was last signed in with in this browser, when it is not `currentId`
 * and may still use the app. Only offered by name: signing it in still takes its password.
 */
async function previousAccount(ctx: Ctx, currentId: string | undefined) {
  const id = ctx.previous?.accountId;
  if (!id || id === currentId) return undefined;
  const user = await activeUser(ctx.db, id);
  if (!user || (await orgsOf(ctx, user.id)).length === 0) return undefined;
  return user;
}

/** The account can't use the app: offer the app's previous account and any other one. */
async function noAccessPage(ctx: Ctx, accountId: string, message: string): Promise<Outcome> {
  const user = await previousAccount(ctx, accountId);
  const previous = user ? { name: user.name, identifier: user.username ?? user.email } : undefined;
  return render(ctx, "no-access", { message, previous, appName: appName(ctx.client) }, 403);
}

/** The page for the first thing the signed-in user still has to do. */
async function continueFrom(ctx: Ctx, state: FlowState): Promise<Outcome> {
  if (state.confirmAccount) {
    const user = await activeUser(ctx.db, state.accountId);
    if (!user) return render(ctx, "login");
    const account = { name: user.name, email: user.email };
    return render(ctx, "confirm-account", { account, appName: appName(ctx.client) });
  }
  return state.changePassword ? render(ctx, "change-password") : orgStep(ctx, state);
}

/** POST: applies one form step and returns the next page (or the finished result). */
export async function submitInteraction(
  deps: InteractionDeps,
  interaction: Interaction,
  form: InteractionForm,
  audit: Audit,
  signIns: SignIns
): Promise<Outcome> {
  const client = await loadClient(deps, interaction);
  if (!client) return clientGone(interaction);
  const previous = signIns.get(client.clientId);
  const ctx: Ctx = { ...deps, interaction, client, audit, signIns, previous };
  const state = stateOf(interaction);

  if (form.step === "login") return loginStep(ctx, form);
  if (form.step === "other-account") return render(ctx, "login");
  if (form.step === "previous-account") {
    const user = await previousAccount(ctx, state?.accountId);
    return render(ctx, "login", user ? { identifier: user.username ?? user.email } : {});
  }
  if (form.step === "continue-account" && state?.confirmAccount) {
    const confirmed: FlowState = { ...state, confirmAccount: false };
    await saveState(interaction, confirmed);
    return continueFrom(ctx, confirmed);
  }
  if (form.step === "change-password" && state?.changePassword && !state.confirmAccount) {
    return changePasswordStep(ctx, state, form);
  }
  if (form.step === "select-org" && state && !state.changePassword && !state.confirmAccount) {
    return finish(ctx, state, form.org_id ?? "");
  }
  // A step out of order (back button, tampering): show where the interaction stands.
  return showInteraction(deps, interaction, audit, signIns);
}

async function loginStep(ctx: Ctx, form: InteractionForm): Promise<Outcome> {
  const identifier = form.identifier ?? "";
  const login = await checkPasswordLogin(ctx.db, identifier, form.password ?? "", {
    maxFailures: ctx.env.LOCKOUT_MAX_FAILURES,
    lockMinutes: ctx.env.LOCKOUT_MINUTES,
  });
  if (login.ok) {
    const state: FlowState = { accountId: login.user.id, passwordLogin: true };
    await saveState(ctx.interaction, state);
    return orgStep(ctx, state);
  }

  const known = await findUserByIdentifier(ctx.db, identifier);
  if (login.reason === "password_change_required" && known) {
    await saveState(ctx.interaction, {
      accountId: known.id,
      passwordLogin: true,
      changePassword: true,
    });
    return render(ctx, "change-password");
  }
  await logFailure(ctx, "invalid_credentials", known?.id ?? null);
  return render(ctx, "login", { identifier, error: MESSAGES.invalidCredentials }, 401);
}

async function changePasswordStep(
  ctx: Ctx,
  state: FlowState,
  form: InteractionForm
): Promise<Outcome> {
  const next = form.new_password ?? "";
  const invalid = (error: string) => render(ctx, "change-password", { error }, 400);
  const policyError = newPasswordError(next, form.confirm_password);
  if (policyError) return invalid(policyError);

  const user = await activeUser(ctx.db, state.accountId);
  if (!user) return render(ctx, "login", { error: MESSAGES.invalidCredentials }, 401);
  // Same check as a login (lockout included): only the right password owes a change.
  const check = await checkPasswordLogin(ctx.db, user.email, form.current_password ?? "", {
    maxFailures: ctx.env.LOCKOUT_MAX_FAILURES,
    lockMinutes: ctx.env.LOCKOUT_MINUTES,
  });
  const verified = check.ok || check.reason === "password_change_required";
  if (!verified) {
    await logFailure(ctx, "invalid_credentials", user.id);
    return invalid(MESSAGES_AUTH.currentPasswordWrong);
  }

  const passwordHash = await hashPassword(next);
  await ctx.db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({ passwordHash, mustChangePassword: false, updatedAt: new Date() })
      .where(eq(users.id, user.id));
    // Every other sign-in ends. This browser's session stays so the interaction can finish;
    // the grant it is about to get is created after this.
    await revokeGrants(tx, { userId: user.id }, { keepSessionUid: ctx.interaction.session?.uid });
    await logActivity(tx, {
      actorUserId: user.id,
      orgId: null,
      action: "auth.password.changed",
      targetType: "user",
      targetId: user.id,
      ...ctx.audit,
      metadata: { client_id: ctx.client.clientId },
    });
  });
  const done: FlowState = { accountId: user.id, passwordLogin: state.passwordLogin };
  await saveState(ctx.interaction, done);
  return orgStep(ctx, done);
}

const orgsOf = (ctx: Ctx, userId: string) =>
  eligibleOrgs(ctx.db, userId, appClient(ctx.client).app_id, {
    adminClientId: ctx.env.ADMIN_CLIENT_ID,
  });

/** An eligible `org_hint` or a single eligible org is used directly; otherwise the picker. */
async function orgStep(ctx: Ctx, state: FlowState): Promise<Outcome> {
  const orgs = await orgsOf(ctx, state.accountId);
  const hint = ctx.interaction.params.org_hint;
  const direct =
    orgs.find((o) => matchesOrgHint(o, hint)) ?? (orgs.length === 1 ? orgs[0] : undefined);
  if (orgs.length === 0 || direct) return finish(ctx, state, direct?.id ?? "");
  return pickerPage(ctx, state, orgs);
}

async function pickerPage(
  ctx: Ctx,
  state: FlowState,
  orgs: { id: string; name: string }[],
  error?: string
) {
  const user = await activeUser(ctx.db, state.accountId);
  const checked = orgs.find((o) => o.id === user?.lastOrgId)?.id ?? orgs[0]?.id;
  return render(
    ctx,
    "select-org",
    { orgs, checked, lastOrgId: user?.lastOrgId, error },
    error ? 400 : 200
  );
}

/**
 * This app's grants in this browser, which the sign-in being finished replaces: the one the
 * central session remembers, and the recorded one (the session forgets it when another app
 * changes account). Other apps keep their grants, even when the account changes: signing in
 * to one app must not sign another one out.
 */
async function replacedGrantIds(ctx: Ctx, session: Session | undefined): Promise<Set<string>> {
  const { clientId } = ctx.client;
  const ids = new Set<string>();
  const current = session?.grantIdFor(clientId);
  if (current) ids.add(current);
  if (ctx.previous) {
    const grant = await ctx.provider.Grant.find(ctx.previous.grantId);
    if (grant?.accountId === ctx.previous.accountId && grant.clientId === clientId) {
      ids.add(ctx.previous.grantId);
    }
  }
  return ids;
}

/**
 * Another account is signing in: the provider now drops the central session. Keeps its other
 * apps signed in and remembered. Returns the records this browser lacks (it signed in before
 * they existed), so those apps still confirm a change of account and log out the right one.
 */
async function leaveSession(ctx: Ctx, session: Session): Promise<Map<string, AppSignIn>> {
  const missing = new Map<string, AppSignIn>();
  for (const [clientId, authorization] of Object.entries(session.authorizations ?? {})) {
    // A logout page that was opened but never confirmed cleared this; the provider would
    // then revoke the grant along with the session.
    authorization.persistsLogout = true;
    const { grantId } = authorization;
    if (session.accountId && grantId && !ctx.signIns.has(clientId)) {
      missing.set(clientId, { accountId: session.accountId, grantId });
    }
  }
  await session.persist();
  return missing;
}

/** Resolves access for the org, creates the Grant (with `orgId`, `openid`) and finishes. */
async function finish(ctx: Ctx, state: FlowState, orgId: string): Promise<Outcome> {
  const user = await activeUser(ctx.db, state.accountId);
  if (!user) return render(ctx, "login", { error: MESSAGES.invalidCredentials }, 401);
  const appId = appClient(ctx.client).app_id;
  const adminClientId = ctx.env.ADMIN_CLIENT_ID;
  const access = await resolveAccess(ctx.db, {
    userId: user.id,
    appId,
    orgId: orgId || undefined,
    adminClientId,
  });
  if (!access.ok) {
    if (state.passwordLogin) await logFailure(ctx, access.reason, user.id);
    // Not a dead end: the browser may carry another app's session (e.g. an admin account),
    // and signing in with the app's previous account, or any other, replaces it.
    if (access.reason === "no_app_access") {
      return noAccessPage(ctx, user.id, MESSAGES_AUTH.noAppAccessSwitch);
    }
    const orgs = await orgsOf(ctx, user.id);
    return pickerPage(ctx, state, orgs, MESSAGES_AUTH.orgNotEligible);
  }

  const uid = ctx.interaction.session?.uid;
  const session = uid ? await ctx.provider.Session.findByUid(uid) : undefined;
  for (const grantId of await replacedGrantIds(ctx, session)) {
    await revokeGrant(ctx.provider, grantId);
  }

  const grant = new ctx.provider.Grant({
    accountId: user.id,
    clientId: ctx.client.clientId,
  }) as OrgGrant & { expiresIn: number };
  // Saved outside a provider request, where `ttl.Grant` has no context to read the client from.
  grant.expiresIn = grantTtl(ctx.client);
  grant.orgId = access.org.id;
  grant.addOIDCScope("openid");
  const grantId = await grant.save();

  const changesAccount = session?.accountId && session.accountId !== user.id;
  const signIns = changesAccount ? await leaveSession(ctx, session) : new Map<string, AppSignIn>();
  signIns.set(ctx.client.clientId, { accountId: user.id, grantId });

  await ctx.db.update(users).set({ lastOrgId: access.org.id }).where(eq(users.id, user.id));
  if (state.passwordLogin) {
    await logActivity(ctx.db, {
      actorUserId: user.id,
      orgId: access.org.id,
      action: "auth.login.succeeded",
      targetType: "user",
      targetId: user.id,
      ...ctx.audit,
      metadata: { client_id: ctx.client.clientId },
    });
  }
  return {
    kind: "finish",
    result: { login: { accountId: user.id }, consent: { grantId } },
    signIns,
    orgId: access.org.id,
  };
}
