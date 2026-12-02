import { randomInt } from "node:crypto";

const GROUPS = ["abcdefghjkmnpqrstuvwxyz", "ABCDEFGHJKMNPQRSTUVWXYZ", "23456789", "!@#$%&*?"];
const LENGTH = 16;

const pick = (chars: string) => chars.charAt(randomInt(chars.length));

/** 16 random characters with at least one lower, upper, digit and symbol (no look-alikes). */
export function generateTemporaryPassword(): string {
  const all = GROUPS.join("");
  const chars = [
    ...GROUPS.map(pick),
    ...Array.from({ length: LENGTH - GROUPS.length }, () => pick(all)),
  ];
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j] as string, chars[i] as string];
  }
  return chars.join("");
}
