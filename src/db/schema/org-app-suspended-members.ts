import { foreignKey, pgTable, primaryKey, timestamp, uuid } from "drizzle-orm/pg-core";
import { apps } from "./apps.js";
import { memberships } from "./memberships.js";

/**
 * People an app's own managers suspended from that app. Their roles of the app are taken away and
 * kept here, so they lose only this app (`memberships.is_active` would cut every app of the org)
 * and get the same roles back later. Goes with the membership.
 */
export const orgAppSuspendedMembers = pgTable(
  "org_app_suspended_members",
  {
    orgId: uuid("org_id").notNull(),
    appId: uuid("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull(),
    /** May name roles deleted since. */
    roleIds: uuid("role_ids").array().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.appId, t.userId] }),
    foreignKey({
      name: "org_app_suspended_members_membership_fk",
      columns: [t.userId, t.orgId],
      foreignColumns: [memberships.userId, memberships.orgId],
    }).onDelete("cascade"),
  ]
);
