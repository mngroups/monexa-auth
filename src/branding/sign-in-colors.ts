import { contrastWithWhite, MIN_CONTRAST } from "./app-branding.service.js";

export type SignInColors = { brand: string; brandDark: string };

const scale = (hex: string, factor: number): string =>
  `#${[1, 3, 5]
    .map((i) => Math.floor(Number.parseInt(hex.slice(i, i + 2), 16) * factor))
    .map((channel) => channel.toString(16).padStart(2, "0"))
    .join("")}`;

/**
 * An org's main colour (lower-case `#rrggbb`) as the light sign-in pages can use it: darkened
 * until white text on it, and it on white, are readable. `brandDark` is for links and gradients.
 * The admin UI's preview mirrors this (monexa-auth-admin, `sign-in-colors.ts`).
 */
export function signInColors(hero: string): SignInColors {
  let brand = hero;
  while (contrastWithWhite(brand) < MIN_CONTRAST) brand = scale(brand, 0.95);
  return { brand, brandDark: scale(brand, 0.82) };
}
