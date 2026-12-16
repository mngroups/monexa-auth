ALTER TABLE "users" ADD COLUMN "created_in_org_id" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_created_in_org_id_organizations_id_fk" FOREIGN KEY ("created_in_org_id") REFERENCES "public"."organizations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- Existing accounts: the activity log, never pruned, says which org's admin or app created each.
UPDATE "users" SET "created_in_org_id" = "a"."org_id"
FROM "activity_log" "a"
JOIN "organizations" "o" ON "o"."id" = "a"."org_id"
WHERE "a"."target_type" = 'user'
	AND "a"."target_id" = "users"."id"::text
	AND (
		"a"."action" = 'admin.member.created'
		OR ("a"."action" = 'service.member.provisioned' AND "a"."metadata"->>'created' = 'true')
	);
