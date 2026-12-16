CREATE TABLE "org_app_suspended_members" (
	"org_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role_ids" uuid[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "org_app_suspended_members_org_id_app_id_user_id_pk" PRIMARY KEY("org_id","app_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "org_app_suspended_members" ADD CONSTRAINT "org_app_suspended_members_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_app_suspended_members" ADD CONSTRAINT "org_app_suspended_members_membership_fk" FOREIGN KEY ("user_id","org_id") REFERENCES "public"."memberships"("user_id","org_id") ON DELETE cascade ON UPDATE no action;