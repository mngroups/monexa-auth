CREATE TABLE "org_themes" (
	"org_id" uuid PRIMARY KEY NOT NULL,
	"mode" text NOT NULL,
	"hero_color" varchar(7),
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "org_themes_mode_check" CHECK ("org_themes"."mode" in ('light', 'dark'))
);
--> statement-breakpoint
ALTER TABLE "org_themes" ADD CONSTRAINT "org_themes_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_themes" ADD CONSTRAINT "org_themes_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;