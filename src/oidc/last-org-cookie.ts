const NAME = "_monexa_org";
const MAX_AGE_SECONDS = 365 * 24 * 60 * 60;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The `Set-Cookie` value that remembers the org last signed in to in this browser. Unsigned: it
 * only picks whose public logo and colour the sign-in pages show, never the org to sign in to.
 */
export function lastOrgCookie(orgId: string, { secure }: { secure: boolean }): string {
  const attributes = `Path=/; Max-Age=${MAX_AGE_SECONDS}; HttpOnly; SameSite=Lax`;
  return `${NAME}=${orgId}; ${attributes}${secure ? "; Secure" : ""}`;
}

/** The remembered org id; anything but a UUID is ignored. */
export function readLastOrg(cookieHeader: string | undefined): string | undefined {
  for (const part of (cookieHeader ?? "").split(";")) {
    const [name, value = ""] = part.trim().split("=");
    if (name === NAME && UUID.test(value)) return value;
  }
  return undefined;
}
