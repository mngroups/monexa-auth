import { sql } from "drizzle-orm";
import { check, pgTable, text, timestamp, uuid, varchar } from "drizzle-orm/pg-core";
import { organizations } from "./organizations.js";
import { users } from "./users.js";

export const THEME_MODES = ["light", "dark"] as const;
export type ThemeMode = (typeof THEME_MODES)[number];

/**
 * How Monexa apps look for an org's members. No row means the default look (light, the app's
 * own colour). `hero_color` is validated `#rrggbb`: apps put it in a style attribute.
 */
export const orgThemes = pgTable(
  "org_themes",
  {
    orgId: uuid("org_id")
      .primaryKey()
      .references(() => organizations.id, { onDelete: "cascade" }),
    mode: text("mode").$type<ThemeMode>().notNull(),
    heroColor: varchar("hero_color", { length: 7 }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
  },
  (t) => [check("org_themes_mode_check", sql`${t.mode} in ('light', 'dark')`)]
);
