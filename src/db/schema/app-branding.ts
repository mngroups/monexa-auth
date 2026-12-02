import { sql } from "drizzle-orm";
import {
  check,
  customType,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { apps } from "./apps.js";
import { users } from "./users.js";

const bytea = customType<{ data: Buffer; driverData: Buffer | Uint8Array }>({
  dataType: () => "bytea",
  fromDriver: (value) => Buffer.from(value),
});

export const APP_IMAGE_KINDS = ["logo", "preview"] as const;
export type AppImageKind = (typeof APP_IMAGE_KINDS)[number];

/**
 * Per-app look of the sign-in page's showcase panel. Every field is nullable: null means "use
 * the generic Monexa default". Colours are validated `#rrggbb` (they end up in a style attribute).
 */
export const appBranding = pgTable("app_branding", {
  appId: uuid("app_id")
    .primaryKey()
    .references(() => apps.id, { onDelete: "cascade" }),
  headline: varchar("headline", { length: 80 }),
  body: varchar("body", { length: 240 }),
  colorFrom: varchar("color_from", { length: 7 }),
  colorTo: varchar("color_to", { length: 7 }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
});

/** An app's logo or showcase preview image; bytes live here (≤ 1.5 MB), like `org_logos`. */
export const appImages = pgTable(
  "app_images",
  {
    appId: uuid("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
    kind: text("kind").$type<AppImageKind>().notNull(),
    content: bytea("content").notNull(),
    /** Detected from the bytes, never taken from the upload's claim. */
    mime: text("mime").notNull(),
    size: integer("size").notNull(),
    /** sha-256 hex of `content`. */
    etag: text("etag").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
  },
  (t) => [
    primaryKey({ columns: [t.appId, t.kind] }),
    check("app_images_kind_check", sql`${t.kind} in ('logo', 'preview')`),
  ]
);
