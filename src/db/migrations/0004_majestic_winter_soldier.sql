CREATE TABLE "app_branding" (
	"app_id" uuid PRIMARY KEY NOT NULL,
	"headline" varchar(80),
	"body" varchar(240),
	"color_from" varchar(7),
	"color_to" varchar(7),
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid
);
--> statement-breakpoint
CREATE TABLE "app_images" (
	"app_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"content" "bytea" NOT NULL,
	"mime" text NOT NULL,
	"size" integer NOT NULL,
	"etag" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "app_images_app_id_kind_pk" PRIMARY KEY("app_id","kind"),
	CONSTRAINT "app_images_kind_check" CHECK ("app_images"."kind" in ('logo', 'preview'))
);
--> statement-breakpoint
ALTER TABLE "app_branding" ADD CONSTRAINT "app_branding_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_branding" ADD CONSTRAINT "app_branding_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_images" ADD CONSTRAINT "app_images_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_images" ADD CONSTRAINT "app_images_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;