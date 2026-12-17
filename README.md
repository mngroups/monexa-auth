# Monexa Auth

The central OIDC provider for Monexa apps: [`oidc-provider`](https://github.com/panva/node-oidc-provider) on Fastify 5 and [`@mono/server-kit`](../mono-server-kit), with PostgreSQL + Drizzle, Zod schemas and Vitest (coverage threshold **80%**). Copied from `monexa-api-template`.

It issues RS256 JWT access tokens (`aud` = client id, plus `client_id`, `name`, `preferred_username` when the user has one, `org_id`, `org_name`, `permissions`) and refresh tokens, serves the admin API under `/api/admin/*` and `/api/me/orgs`, and the sign-in and `/account/password` pages. Google login is deferred and not implemented.

## Local stack

Registry access is the same as in the FE template:
- Set `export GITLAB_PACKAGE_GROUP_ID="123456"` in your shell profile.
- Create a personal GitLab token with `read_package_registry`.
  - On macOS, save it in Keychain Access as a password item named `monexa-gitlab-npm`, with the username from `id -un` as the account.
  - Elsewhere, provide it as `GITLAB_NPM_TOKEN`.
- `pnpm registry:run <args>` runs pnpm with a temporary npm config that is deleted when pnpm exits. Never commit a token or a generated `.npmrc`.

Update every `@mono/*` package to its latest release in one go with `pnpm deps:mono` (runs `pnpm update "@mono/*" --latest` through `registry:run`), then run the full check before committing.

```bash
pnpm registry:run install
docker compose up -d        # Postgres only, :5432
cp .env.example .env        # dev values; set BOOTSTRAP_ADMIN_EMAIL / BOOTSTRAP_ADMIN_PASSWORD
pnpm db:migrate
pnpm auth:bootstrap         # prints the admin app's client secret once
pnpm dev                    # http://localhost:9000, OIDC under /oidc
```

`pnpm auth:bootstrap` is idempotent. It creates the platform admin, the sso-only admin app (`ADMIN_CLIENT_ID`, redirect URIs from `BOOTSTRAP_ADMIN_REDIRECT_URIS`, default `http://localhost:3001/auth/callback`), its permission catalog (`platform:all`, `org.member:manage`, `org.role:assign`, `org.activity:view`), the role "Org Admin" (the three `org.*`) and the org "Monexa" (slug `monexa`) with the admin app enabled and the admin as a member. The password goes through the shared password policy and is never logged. A repeat run keeps existing rows (the admin user is made an active platform admin again) and prints no secret, so save it the first time. The bootstrap admin gets no org role: `platform:all` satisfies every admin permission, so they can manage members and assign the "Org Admin" role in any org, without switching into it.

**Admin UI backend:** this service is also the admin UI's backend. Put the bootstrap secret in **this service's** `ADMIN_CLIENT_SECRET` (plus `ADMIN_REDIRECT_URIS`, `ADMIN_POST_LOGOUT_REDIRECT_URI`) and restart. It then serves the kit's `/v1/auth/*` for the admin app; without the secret those routes are simply absent. The admin UI's own `.env` needs only `API_BASE_URL=<this service's origin>`, `AUTH_MODE=sso` and `AUTH_PORTAL_URL=<the same origin>`.

**Lost admin app secret:** the admin UI cannot rotate it once it no longer has it (signing in to the admin UI needs that secret). Either re-run bootstrap with `BOOTSTRAP_ROTATE_ADMIN_SECRET=true`, which issues and prints a new secret, or have another platform admin who still holds a valid admin-app access token call `POST /api/admin/platform/apps/{id}/rotate-secret`. Then update this service's `ADMIN_CLIENT_SECRET`.

## Pointing an app template at it

In the app's `.env` (API and FE templates):

```
AUTH_MODE=sso            # or credentials
AUTH_ISSUER=http://localhost:9000/oidc
AUTH_CLIENT_ID=<client id>
AUTH_CLIENT_SECRET=<client secret>
AUTH_REDIRECT_URIS=<the FE callback URL, registered on the app>
```

The client id and secret come from the admin UI (shown once when you create the app or rotate its secret) or, for the admin app itself, from `pnpm auth:bootstrap`. `credentials` apps need the `password` grant on the app, `sso` apps the `authorization_code` grant. The refresh grant is implied.

## Creating apps and roles

As a platform admin, in the admin UI (or the API, see `openapi/openapi.json`):
1. **Create the app:** client id, redirect URIs, grants, access TTL and refresh TTL. The client secret is returned once.
2. **Fill its permission catalog:** strings like `invoice:read` or `org.member:manage`. Roles can only use catalog permissions, and `platform:*` / `platform.x:*` are never granted through roles.
   An app's **operator permissions** are catalog entries named `platform.<resource>:<action>` (Omza: `platform.shop:manage`, `platform.billing:manage`). Every platform admin who is an active member of an org with the app enabled gets all of them when signing in there; nobody else can. Revoking platform admin removes them at the next token refresh, so an access token already issued keeps them until it expires (the app's access TTL). `platform:*` itself stays on the admin app.
3. **Create roles** for the app from catalog permissions.
4. **Brand the org (optional):** upload its login logo (PNG, JPEG or WebP, ≤ 512 KB) on the Organizations page, or let its org admins do it (`org.branding:manage`, part of "Org Admin"). Each org has two logo variants: `default` (for light backgrounds, required for branding to show) and an optional `dark` (white or light, for dark backgrounds). Upload or remove one with `PUT`/`DELETE /api/admin/org/logo?variant=default|dark` (or `/api/admin/platform/orgs/:id/logo?variant=...` for platform admins); a missing variant means `default`, any other value is a 422, and removing one variant leaves the other. The admin responses carry `logo` and `logoDark` (`{ etag, updatedAt }` or `null`). The public `GET /branding/orgs/:slug/logo?variant=dark` answers 404 when the org has no dark logo; the sign-in pages render a `<picture>` whose `prefers-color-scheme: dark` source is present only when a dark logo exists. Apps that set `AUTH_ORG_HINT` to the org's slug show it on the login page; `GET /branding/org-logos/:orgId` serves the same logo by org id, for an app's shell. After upgrading, re-run `pnpm auth:bootstrap` once so existing installs get the new permission.
   The same page sets the org's **app theme**: light or dark and an optional hero colour (`PUT /api/admin/org/theme`, or `/api/admin/platform/orgs/:id/theme`). Apps read it by org id from the public `GET /branding/org-themes/:orgId` (`{ mode, heroColor }`, cached 5 minutes; 404 for an unknown or inactive org).
5. **Enable the app for an org**, add members to the org and assign them roles. Org admins (a role holding the `org.*` permissions) manage members, role assignments and the activity log of their own org only. Platform admins can do the same in any org, by id (`platform:all` satisfies every admin permission); unlike org admins they may also act on other platform admins and reset any user's password. An org admin resets a password only for an account created in their org (`users.created_in_org_id`) that is in no other org: adding an existing account by email gives no control over it. Nobody can change their own roles, membership or password through the admin API. The admin app itself cannot be deactivated.

### Members, for one org or any org

The member and role routes exist twice, with the same handlers:

| Prefix                         | Org                                       | Who                                                 |
| ------------------------------ | ----------------------------------------- | --------------------------------------------------- |
| `/api/admin/org`               | the token's `org_id`, never request input | org admins (`org.member:manage`, `org.role:assign`) |
| `/api/admin/platform/orgs/:id` | the path, 404 if unknown                  | platform admins only, without switching org         |
- **`POST …/members/lookup`** `{ email }` answers `{ status }`: `new`, `existing`, `member`, or `self` (a platform admin who is not a member yet). It never says whose account it is. Limited to 30 a minute per caller.
- **`POST …/members/add`** `{ email, name?, username?, temporaryPassword?, roleIds }` adds a person with their roles in one transaction and answers `{ member, created }`. An existing account keeps its name and password (`created: false`); a new one needs `name` and `temporaryPassword` (422). A 409 carries `data.reason`: `member_exists` (also for an inactive membership, which is never reactivated) or `username_taken`.
- Roles of an app that is switched off for the org are hidden from member responses and left alone when roles are saved. They come back with the app.

## Service provisioning

An app's backend can create client accounts without a human admin token, using the `client_credentials` grant.

1. **Enable it:** add `client_credentials` to the app's `allowedGrants` (admin UI or `PATCH /api/admin/platform/apps/:id`). Without it the token endpoint answers `unauthorized_client`. After upgrading, run the migration (`0003_service_client_credentials`) first: it widens `apps_allowed_grants_check`.
2. **Get a token** (the only scope today is `members:provision`; an app without the grant never gets it):

   ```bash
   curl -s -u "$CLIENT_ID:$CLIENT_SECRET" -X POST "$ISSUER/oidc/token" \
     -d grant_type=client_credentials -d scope=members:provision
   # {"access_token":"<jwt>","expires_in":600,"token_type":"Bearer","scope":"members:provision"}
   ```

   The JWT has `client_id` = `sub` = `aud` = the app's client id, the scope, and no `org_id`, `permissions` or user. There is no refresh token: request a new one when it expires (the app's access TTL).
3. **Provision a member:**

   ```bash
   curl -s -X POST "$BASE/api/service/orgs/$ORG_ID/members/provision" \
     -H "authorization: Bearer $ACCESS_TOKEN" -H 'content-type: application/json' \
     -d '{"email":"klien@example.com","name":"Pak Klien","roleName":"Client"}'
   # {"data":{"user_id":"...","email":"klien@example.com","name":"Pak Klien","created":true,"temporary_password":"..."}, ...}
   ```

   In one transaction: the user is found by email or created (16-character temporary password, `must_change_password` set, shown **only** in this response, never stored in clear or logged); added to the org; given the named role. Repeating the call is safe: `created` is `false`, there is no password, the role is merged and the user's other roles stay.

Rules and errors (the envelope's `data.reason` carries the machine-readable reason):

| Status | When                                                                                                                                                               |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 401    | missing/invalid/expired token                                                                                                                                      |
| 403    | a user token, token without `members:provision`, app inactive or no longer allowed `client_credentials`; `app_not_enabled` when the app is not enabled for the org |
| 404    | org does not exist or is inactive                                                                                                                                  |
| 409    | `member_inactive` (suspended membership; never silently reactivated), `user_inactive`                                                                              |
| 422    | `unknown_role` (role must belong to the calling app; other apps' roles are refused), invalid body                                                                  |

Existing users are attached by email: their name and password are never changed, and for an existing user the response echoes the request's `name`, not the stored one. Concurrent calls for the same email are safe (the loser takes the existing-user path). Each call writes a `service.member.provisioned` activity row (no actor user; `metadata.clientId` names the app).

### Member limits

An app may cap how many people of an org use it, with a token of scope `members:limit`:

- `PUT /api/service/orgs/:orgId/member-limit` with `{ "max_members": 5, "upgrade_hint": "Naik ke paket X untuk menambah staf." }`. `max_members: null` removes the limit; `upgrade_hint` (or null) is shown after the refusal.
- `GET` on the same path. Both answer `{ max_members, used }`.

It counts active members holding at least one role of that app. Whatever would raise the count past the limit (adding a person, giving a first role, reactivating, provisioning) answers 403 with reason `member_limit`, for platform admins too. Lowering a limit takes nobody's access away.

### Members managed from inside an app

With a token of scope `members:manage`, an app's own managers run its members without opening the admin UI. Under `/api/service/orgs/:orgId`: `GET /members`, `GET /roles`, `POST /members` (add by email), `PUT /members/:userId/roles`, and `POST /members/:userId/{deactivate,activate,remove,reset-password}`.

- Only the calling app's roles are shown or changed. Suspending or removing someone leaves their other apps alone; the membership goes only when no app of the org uses it any more.
- Every change names `actor_user_id`. They must use the app in that org themselves (or be a platform admin) and cannot change their own access. **The calling app must check that they may manage members**, and must take the id from its own verified session, never from user input.
- A password can be reset only for an account created in the org that no other org and no other app uses.
- Temporary passwords are returned once. Each change writes a `service.member.*` activity row with the actor.

### Registering permissions for an intake workflow

Permissions are free-form catalog strings. An app that needs a "Marketing" role registers `project.intake:manage` and `project.intake:approve` in its permission catalog (admin UI, or `POST /api/admin/platform/apps/:id/permissions`), then creates a role holding them, and a `Client` role (the one provisioning assigns) with whatever clients may do.

## Org selection and switching

A user may belong to several orgs; a token is always for one org.
- **At sign-in:** the org is the `org_hint` authorize parameter if eligible, else the last one used, else the first eligible (by name). A hint the user can't use is ignored: the user picks from the org picker, or goes straight in when only one org is eligible.
- **Sign-in look:** the pages show the logo and main colour of the active org named by `org_hint`, else of the org last signed in to in this browser (cookie `_monexa_org`), if it has the app enabled. The cookie only changes the look, never the org to sign in to, and the admin console ignores it. The colour is darkened until it is readable with white. An org with a colour but no logo shows its name.
- **Listing:** `GET /api/me/orgs` (bearer token) returns the orgs the user may enter for the calling app.
- **Switching:** POST to `/oidc/token` with `grant_type=urn:monexa:params:oauth:grant-type:org-switch`, the current `refresh_token` and `org_id`. The response carries a new access and refresh token for that org; every earlier token of the grant is revoked and the grant itself moves to the new org (so a central logout still ends it). The request authenticates as the same client. An org the user can't enter fails with `org_not_eligible`.

## Error reasons

Token endpoint failures carry exactly one of these in `error_description`:

| Reason                     | Meaning                                                                          |
| -------------------------- | -------------------------------------------------------------------------------- |
| `invalid_credentials`      | Bad credentials. Unknown, inactive and locked users look the same on purpose     |
| `no_app_access`            | Valid user, but no org with this app enabled                                     |
| `password_change_required` | The password is temporary; send the user to `/account/password`                  |
| `google_required`          | Reserved for Google-only apps. Google login is deferred, so it is not issued yet |
| `org_not_eligible`         | The requested org is not available to this user for this app                     |

`/account/password` is a standalone page (no app session needed) where a user replaces a temporary password; it enforces the shared policy and clears `must_change_password`. Changing a password there, or at the forced change during sign-in, ends every other grant and session of the user (the sign-in in progress still completes).

## Sessions, revocation and keys

- **Session cap:** a rotated refresh token gets a full app refresh TTL again. The absolute cap is the grant TTL, `max(14 days, refresh TTL)`.
- **Refresh and org-switch** recompute permissions from the database.
- **Deactivating a user, resetting a password (org or platform API) or changing your own password** revokes all of the user's grants. **Removing or deactivating a membership** revokes the grants of that org. **Role changes do not revoke:** they apply at the next refresh, which recomputes permissions. Access tokens are not revocable and live out their TTL (default 10 minutes).
- **Account changes:** the browser has one current account, but each app keeps the account it signed in with. When a different account signs in to one app, only that app's previous grant is revoked; the other apps keep theirs. When an app's session ends and the current account is not the one it used, the user is asked before continuing. A signed cookie per app (`_monexa_app.<client_id>`, ids only, see `src/oidc/app-sign-ins.ts`) records its last account and grant in this browser.
- **Central logout:** RP-initiated logout ends the asking app's account: its grants in every app of this browser, and the central session when that is the current account. Apps on another account stay signed in, so on a shared computer each account has to be logged out.
- **Admin and `/api/me` tokens** must be access tokens (`typ` `at+jwt`); ID tokens are refused.
- **The admin API** re-checks the user, platform-admin flag and membership on every request, so it reacts immediately.
- **Secrets:** `OIDC_SIGNING_KEY` (RSA PEM, single line with `\n`), `CLIENT_SECRET_KEY` (base64 of 32 bytes; encrypts client secrets at rest) and `OIDC_COOKIE_KEYS` are secrets. The committed `.env.example` values are throwaway dev keys. There is **no key rotation yet**: changing `CLIENT_SECRET_KEY` makes every stored client secret unreadable, and changing `OIDC_SIGNING_KEY` invalidates issued tokens.
- Never log passwords, hashes, tokens, client secrets or codes.

## Environment

| Variable                                    | Default                               | Notes                                                                                                                                                                 |
| ------------------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                                      | `8080` (`.env.example`: `9000`)       |                                                                                                                                                                       |
| `LOG_LEVEL`                                 | `info`                                |                                                                                                                                                                       |
| `DATABASE_URL`                              | required                              | On Vercel, use a pooler (PgBouncer transaction mode)                                                                                                                  |
| `DB_POOL_MAX`                               | `10`                                  | Use 1-3 on Vercel                                                                                                                                                     |
| `OIDC_ISSUER`                               | required                              | Public base URL; clients use `<OIDC_ISSUER>/oidc` as their issuer                                                                                                     |
| `OIDC_SIGNING_KEY`                          | required                              | RSA private key PEM                                                                                                                                                   |
| `OIDC_COOKIE_KEYS`                          | required                              | Comma-separated; the first signs, all verify                                                                                                                          |
| `CLIENT_SECRET_KEY`                         | required                              | base64 of 32 bytes                                                                                                                                                    |
| `ADMIN_CLIENT_ID`                           | `monexa-admin`                        | The admin app; its platform admins get `platform:all`                                                                                                                 |
| `ADMIN_POST_LOGOUT_REDIRECT_URI`            | `http://localhost:3001/login`         | Where central logout returns the admin UI; must be registered on the admin app                                                                                        |
| `ADMIN_ORG_HINT`                            | -                                     | Org slug or id: the admin UI's login shows that org's logo and the admin lands in it                                                                                  |
| `REFRESH_REUSE_GRACE_SECONDS`               | `30`                                  | A rotated refresh token presented again within this window gets a new token set instead of revoking the grant (parallel refreshes); later reuse revokes it. `0` = off |
| `LOCKOUT_MAX_FAILURES` / `LOCKOUT_MINUTES`  | `5` / `15`                            | Password lockout                                                                                                                                                      |
| `CORS_ORIGINS`                              | -                                     | Comma-separated. Empty means no CORS                                                                                                                                  |
| `RATE_LIMIT_MAX` / `LOGIN_RATE_LIMIT_MAX`   | `300` / `10`                          | Per minute and IP; service routes also per organization. `/health` and `/ready` are never limited                                                                     |
| `TRUST_PROXY`                               | `false`                               | `true` behind a proxy that sets `X-Forwarded-For`                                                                                                                     |
| `CRON_SECRET`                               | -                                     | At least 16 chars. Mounts `GET /api/cron/cleanup` for Vercel Cron (bearer auth)                                                                                       |
| `BOOTSTRAP_ADMIN_EMAIL` / `_PASSWORD`       | -                                     | Only for `pnpm auth:bootstrap`                                                                                                                                        |
| `BOOTSTRAP_ADMIN_REDIRECT_URIS`             | `http://localhost:3001/auth/callback` | Comma-separated; only for `pnpm auth:bootstrap`                                                                                                                       |
| `BOOTSTRAP_ADMIN_POST_LOGOUT_REDIRECT_URIS` | `http://localhost:3001/login`         | Comma-separated; added to the admin app (never removed); only for `pnpm auth:bootstrap`                                                                               |
| `BOOTSTRAP_ROTATE_ADMIN_SECRET`             | `false`                               | `true` issues a new admin app secret; only for `pnpm auth:bootstrap`                                                                                                  |

An empty value counts as unset. A bad env fails at boot, and the error names the keys but never their values.

## Deployment

**Docker is recommended** (long-lived process, steady traffic):

```bash
docker build --secret id=gitlab_npm_token,env=GITLAB_NPM_TOKEN --build-arg GITLAB_PACKAGE_GROUP_ID=... -t monexa-auth .
```

Run migrations as a release step before rollout: `node dist/db/migrate.js` in the image, or the **Migrate** GitHub workflow. Run `node dist/cli/bootstrap.js` in the image once against the new database (with the `BOOTSTRAP_*` env set; `pnpm auth:bootstrap` is the dev equivalent). Migrations never run at boot.

A Vercel entry (`api/index.ts`, `vercel.json`) is kept from the template and works, but it is not the recommended home for an identity provider. If you use it, set `GITLAB_NPM_TOKEN` and `GITLAB_PACKAGE_GROUP_ID`, a pooled `DATABASE_URL` and `DB_POOL_MAX` of 1-3. Production builds migrate through `scripts/vercel-build.sh`; previews skip migrations unless `MIGRATE_ON_PREVIEW=true`, and migrations use a direct connection: `MIGRATION_DATABASE_URL`, else Neon's `DATABASE_URL_UNPOOLED`. Expired-row cleanup runs through Vercel Cron (`vercel.json`, daily) once `CRON_SECRET` is set. Step-by-step for this service and the admin UI: [docs/deploy-vercel.md](docs/deploy-vercel.md).

### Expired-row cleanup

`oidc_store` rows (sessions, interactions, codes, tokens) are not deleted when they expire. Run the cleanup CLI from cron, for example hourly (`node dist/cli/cleanup.js` in the Docker image; `pnpm auth:cleanup` in a dev checkout):

```
0 * * * * docker run --rm --env-file /etc/monexa-auth.env monexa-auth node dist/cli/cleanup.js
```

It deletes rows with `expires_at < now()` and prints the count. It never runs inside request handling. The plain SQL `DELETE FROM oidc_store WHERE expires_at < now();` is equivalent.

## Adding an admin feature

Follow `src/admin/platform/*` (`routes.ts`, `service.ts`, `repository.ts`; org-scoped ones are under `src/admin/org/*`): routes validate and call the service with `reply.ok(...)`, services hold logic and write one `activity_log` row in the same transaction, repositories hold queries. Then run `pnpm openapi`; a test fails while `openapi/openapi.json` is stale.

## Scripts

`registry:run`, `dev`, `build`, `start`, `db:generate`, `db:migrate`, `db:studio`, `auth:bootstrap`, `auth:cleanup`, `openapi`, `lint`, `typecheck`, `test:coverage`.
