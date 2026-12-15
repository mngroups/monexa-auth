import { appSignInCookie, readAppSignIns } from "../app-sign-ins.js";

const signIn = { accountId: "account-1", grantId: "grant-1" };
const pair = (clientId: string, keys = ["k1"]) =>
  appSignInCookie(clientId, signIn, { keys, secure: false }).split(";")[0] as string;

describe("app sign-in cookies", () => {
  it("reads back every app's last sign-in, next to unrelated cookies", () => {
    const header = `other=1; ${pair("project-tracker")}; ${pair("omza.admin")}`;
    expect([...readAppSignIns(header, ["k1"])]).toEqual([
      ["project-tracker", signIn],
      ["omza.admin", signIn],
    ]);
  });

  it("is HttpOnly, Lax and long-lived, and Secure only on https", () => {
    const cookie = appSignInCookie("app", signIn, { keys: ["k1"], secure: true });
    expect(cookie).toMatch(/; Path=\/; Max-Age=31536000; HttpOnly; SameSite=Lax; Secure$/);
    expect(appSignInCookie("app", signIn, { keys: ["k1"], secure: false })).not.toContain("Secure");
  });

  it("accepts a rotated-out key, and refuses an unknown one", () => {
    expect(readAppSignIns(pair("app", ["old"]), ["new", "old"]).size).toBe(1);
    expect(readAppSignIns(pair("app", ["old"]), ["new"]).size).toBe(0);
  });

  it("ignores tampered, renamed and malformed cookies", () => {
    const good = pair("app");
    const [name, value = ""] = good.split("=");
    const forged = Buffer.from(JSON.stringify({ accountId: "x", grantId: "y" })).toString(
      "base64url"
    );
    for (const bad of [
      `${name}=${forged}.${value.split(".")[1]}`,
      good.replace("app=", "app2="),
      `${name}=junk`,
      `${name}=`,
      "novalue",
    ]) {
      expect(readAppSignIns(bad, ["k1"]).size).toBe(0);
    }
    expect(readAppSignIns(undefined, ["k1"]).size).toBe(0);
  });
});
