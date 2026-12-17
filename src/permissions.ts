/**
 * Permissions of the `monexa-admin` app, used with `app.requirePermission(...)` on
 * `/api/admin/*`. `platform:*` permissions come only from `is_platform_admin`, never from a role.
 */
export const PERMISSIONS = {
  platformAll: "platform:all",
  memberManage: "org.member:manage",
  roleAssign: "org.role:assign",
  activityView: "org.activity:view",
  brandingManage: "org.branding:manage",
} as const;

/** `platform:*` and `platform.x:*` come only from `is_platform_admin`, never from a role. */
export const isPlatformPermission = (permission: string): boolean =>
  /^platform[.:]/.test(permission);

/**
 * `platform.x:*`: an app's own operator permission. Any app may catalogue it, unlike `platform:*`,
 * which covers every operator permission and belongs only to the admin app.
 */
export const isAppOperatorPermission = (permission: string): boolean =>
  permission.startsWith("platform.");
