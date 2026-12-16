CREATE TABLE "org_app_member_limits" (
	"org_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"max_members" integer NOT NULL,
	"upgrade_hint" varchar(200),
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "org_app_member_limits_org_id_app_id_pk" PRIMARY KEY("org_id","app_id"),
	CONSTRAINT "org_app_member_limits_max_check" CHECK ("org_app_member_limits"."max_members" >= 0)
);
--> statement-breakpoint
ALTER TABLE "org_app_member_limits" ADD CONSTRAINT "org_app_member_limits_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_app_member_limits" ADD CONSTRAINT "org_app_member_limits_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action;