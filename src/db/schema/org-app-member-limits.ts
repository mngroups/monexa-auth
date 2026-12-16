import { sql } from "drizzle-orm";
import { check, integer, pgTable, primaryKey, timestamp, uuid, varchar } from "drizzle-orm/pg-core";
import { apps } from "./apps.js";
import { organizations } from "./organizations.js";

/**
 * How many active members of an org may hold a role of an app, as that app set it through the
 * service API. No row means no limit. `upgrade_hint` is the app's own sentence on how to get
 * more, shown after the refusal.
 */
export const orgAppMemberLimits = pgTable(
  "org_app_member_limits",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    appId: uuid("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
    maxMembers: integer("max_members").notNull(),
    upgradeHint: varchar("upgrade_hint", { length: 200 }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.appId] }),
    check("org_app_member_limits_max_check", sql`${t.maxMembers} >= 0`),
  ]
);
