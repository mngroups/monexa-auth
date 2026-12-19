import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { apps } from "../db/schema/index.js";

const NAME = "_monexa_app";
const MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const CLIENT_ID = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * The `Set-Cookie` value that remembers the app whose sign-in page was shown last. Unsigned: it
 * only picks which app an expired sign-in page links back to, and that link comes from the app's
 * own registered redirect URI, never from the cookie.
 */
export function lastAppCookie(clientId: string, { secure }: { secure: boolean }): string {
  const attributes = `Path=/; Max-Age=${MAX_AGE_SECONDS}; HttpOnly; SameSite=Lax`;
  return `${NAME}=${clientId}; ${attributes}${secure ? "; Secure" : ""}`;
}

/** The remembered client id; anything that is not a plausible client id is ignored. */
export function readLastApp(cookieHeader: string | undefined): string | undefined {
  for (const part of (cookieHeader ?? "").split(";")) {
    const [name, value = ""] = part.trim().split("=");
    if (name === NAME && CLIENT_ID.test(value)) return value;
  }
  return undefined;
}

export type AppReturn = { name: string; url: string };

/** Where to send a browser back to an active app: the origin of its first redirect URI. */
export async function appReturnOf(db: Db, clientId: string | undefined): Promise<AppReturn | null> {
  if (!clientId) return null;
  const [app] = await db
    .select({ name: apps.name, redirectUris: apps.redirectUris })
    .from(apps)
    .where(and(eq(apps.clientId, clientId), eq(apps.isActive, true)));
  const first = app?.redirectUris[0];
  if (!app || !first) return null;
  try {
    const { origin, protocol } = new URL(first);
    if (protocol !== "https:" && protocol !== "http:") return null;
    return { name: app.name, url: `${origin}/` };
  } catch {
    return null;
  }
}
