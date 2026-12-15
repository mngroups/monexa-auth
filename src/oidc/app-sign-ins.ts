import { createHmac, timingSafeEqual } from "node:crypto";

/** The account and grant an app was last signed in with in this browser. */
export type AppSignIn = { accountId: string; grantId: string };

// One cookie per app, so parallel sign-ins to two apps never overwrite each other.
// Client ids are `[a-z0-9._-]`, all valid in a cookie name.
const PREFIX = "_monexa_app.";
const MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

/** The signature covers the app, so one app's cookie can't be renamed to another's. */
const sign = (clientId: string, payload: string, key: string) =>
  createHmac("sha256", key).update(`app-sign-in:${clientId}:${payload}`).digest("base64url");

function matches(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The `Set-Cookie` value that records an app's sign-in; holds ids only, signed with `keys[0]`. */
export function appSignInCookie(
  clientId: string,
  { accountId, grantId }: AppSignIn,
  { keys, secure }: { keys: string[]; secure: boolean }
): string {
  const payload = Buffer.from(JSON.stringify({ accountId, grantId })).toString("base64url");
  const value = `${payload}.${sign(clientId, payload, keys[0] as string)}`;
  const attributes = `Path=/; Max-Age=${MAX_AGE_SECONDS}; HttpOnly; SameSite=Lax`;
  return `${PREFIX}${clientId}=${value}; ${attributes}${secure ? "; Secure" : ""}`;
}

/** Each app's last sign-in by client id; cookies without a valid signature are ignored. */
export function readAppSignIns(
  cookieHeader: string | undefined,
  keys: string[]
): Map<string, AppSignIn> {
  const found = new Map<string, AppSignIn>();
  for (const part of (cookieHeader ?? "").split(";")) {
    const pair = part.trim();
    const eq = pair.indexOf("=");
    if (eq < 0 || !pair.startsWith(PREFIX)) continue;
    const clientId = pair.slice(PREFIX.length, eq);
    const [payload = "", signature = ""] = pair.slice(eq + 1).split(".");
    if (!keys.some((key) => matches(signature, sign(clientId, payload, key)))) continue;
    // Signed by us, so the payload is what `appSignInCookie` wrote.
    found.set(clientId, JSON.parse(Buffer.from(payload, "base64url").toString()) as AppSignIn);
  }
  return found;
}
