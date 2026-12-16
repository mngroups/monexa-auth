import { AppError } from "@mono/server-kit";
import * as logos from "../../branding/logo.repository.js";
import { type LogoUpload, removeLogo, setLogo, toLogo } from "../../branding/logo.service.js";
import { type OrgTheme, themesByOrgIds } from "../../branding/org-theme.repository.js";
import { setTheme, toTheme } from "../../branding/org-theme.service.js";
import type { Db } from "../../db/client.js";
import type { OrganizationRow } from "../../db/schema/index.js";
import { MESSAGES_AUTH } from "../../messages.js";
import { revokeGrants } from "../../oidc/revoke.js";
import { type Actor, audit, iso, orConflict, type PageQuery } from "./common.js";
import * as repo from "./orgs.repository.js";

export const toOrg = (
  o: OrganizationRow,
  logo: logos.LogoMetas | undefined,
  theme: OrgTheme | undefined,
  counts: repo.OrgCounts | undefined
) => ({
  id: o.id,
  slug: o.slug,
  name: o.name,
  isActive: o.isActive,
  createdAt: iso(o.createdAt),
  updatedAt: iso(o.updatedAt),
  logo: toLogo(logo?.logo),
  logoDark: toLogo(logo?.logoDark),
  theme: toTheme(theme),
  memberCount: counts?.memberCount ?? 0,
  enabledAppCount: counts?.enabledAppCount ?? 0,
});

/** `toOrg` for several orgs, with their current logo state, theme and counts. */
async function orgViews(db: Db, adminClientId: string, orgs: OrganizationRow[]) {
  const ids = orgs.map((o) => o.id);
  const metas = await logos.logoMetaByOrgIds(db, ids);
  const themes = await themesByOrgIds(db, ids);
  const counts = await repo.orgCounts(db, ids, adminClientId);
  return orgs.map((o) => toOrg(o, metas.get(o.id), themes.get(o.id), counts.get(o.id)));
}

async function orgView(db: Db, adminClientId: string, o: OrganizationRow) {
  return (await orgViews(db, adminClientId, [o]))[0] as ReturnType<typeof toOrg>;
}

export async function requireOrg(db: Db, id: string) {
  const org = await repo.findOrg(db, id);
  if (!org) throw new AppError(404, MESSAGES_AUTH.orgNotFound);
  return org;
}

export async function getOrg(db: Db, adminClientId: string, id: string) {
  return orgView(db, adminClientId, await requireOrg(db, id));
}

export async function listOrgs(db: Db, adminClientId: string, q: PageQuery & { q?: string }) {
  const { items, total } = await repo.listOrgs(db, q);
  return {
    items: await orgViews(db, adminClientId, items),
    page: q.page,
    pageSize: q.pageSize,
    total,
  };
}

export function createOrg(db: Db, actor: Actor, input: { slug: string; name: string }) {
  return orConflict(MESSAGES_AUTH.orgSlugTaken, () =>
    db.transaction(async (tx) => {
      const org = await repo.insertOrg(tx, input);
      await audit(tx, actor, {
        action: "admin.org.created",
        targetType: "org",
        targetId: org.id,
        orgId: org.id,
        metadata: { slug: org.slug, name: org.name },
      });
      return toOrg(org, undefined, undefined, undefined);
    })
  );
}

export function updateOrg(
  db: Db,
  adminClientId: string,
  actor: Actor,
  id: string,
  input: Partial<{ slug: string; name: string }>
) {
  return orConflict(MESSAGES_AUTH.orgSlugTaken, () =>
    db.transaction(async (tx) => {
      const org = await repo.updateOrg(tx, id, input);
      if (!org) throw new AppError(404, MESSAGES_AUTH.orgNotFound);
      await audit(tx, actor, {
        action: "admin.org.updated",
        targetType: "org",
        targetId: id,
        orgId: id,
        metadata: { fields: Object.keys(input) },
      });
      return orgView(tx, adminClientId, org);
    })
  );
}

export function setOrgActive(
  db: Db,
  adminClientId: string,
  actor: Actor,
  id: string,
  isActive: boolean
) {
  return db.transaction(async (tx) => {
    const org = await repo.updateOrg(tx, id, { isActive });
    if (!org) throw new AppError(404, MESSAGES_AUTH.orgNotFound);
    await audit(tx, actor, {
      action: isActive ? "admin.org.activated" : "admin.org.deactivated",
      targetType: "org",
      targetId: id,
      orgId: id,
    });
    return orgView(tx, adminClientId, org);
  });
}

export async function listOrgApps(db: Db, orgId: string) {
  await requireOrg(db, orgId);
  return repo.appsWithEnablement(db, orgId);
}

export function enableOrgApp(db: Db, actor: Actor, orgId: string, appId: string) {
  return db.transaction(async (tx) => {
    await requireOrg(tx, orgId);
    if (!(await repo.appExists(tx, appId))) throw new AppError(404, MESSAGES_AUTH.appNotFound);
    await repo.enableOrgApp(tx, orgId, appId);
    await audit(tx, actor, {
      action: "admin.org_app.enabled",
      targetType: "org_app",
      targetId: `${orgId}:${appId}`,
      orgId,
      metadata: { appId },
    });
    return { orgId, appId, enabled: true, revokedGrants: 0 };
  });
}

/** Disabling ends every grant of that org for that app, in the same transaction. */
export function disableOrgApp(db: Db, actor: Actor, orgId: string, appId: string) {
  return db.transaction(async (tx) => {
    await requireOrg(tx, orgId);
    if (!(await repo.disableOrgApp(tx, orgId, appId))) {
      throw new AppError(404, MESSAGES_AUTH.appNotFound);
    }
    const revokedGrants = await revokeGrants(tx, { orgId, appId });
    await audit(tx, actor, {
      action: "admin.org_app.disabled",
      targetType: "org_app",
      targetId: `${orgId}:${appId}`,
      orgId,
      metadata: { appId, revokedGrants },
    });
    return { orgId, appId, enabled: false, revokedGrants };
  });
}

/** Any org's app theme, for platform admins (the Organizations page). */
export async function setOrgTheme(db: Db, actor: Actor, id: string, theme: OrgTheme) {
  await requireOrg(db, id);
  return setTheme(db, actor, id, theme);
}

/** Any org's login logo, for platform admins (the Organizations page). */
export async function setOrgLogo(
  db: Db,
  actor: Actor,
  id: string,
  file: LogoUpload | undefined,
  variant: logos.LogoVariant = "default"
) {
  await requireOrg(db, id);
  return setLogo(db, actor, id, file, variant);
}

export async function removeOrgLogo(
  db: Db,
  actor: Actor,
  id: string,
  variant: logos.LogoVariant = "default"
) {
  await requireOrg(db, id);
  return removeLogo(db, actor, id, variant);
}
