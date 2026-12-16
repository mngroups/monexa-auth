import { readFile } from "node:fs/promises";
import { eq, sql } from "drizzle-orm";
import { createTestDb } from "../../__tests__/db.js";
import { seedOrg, seedUser } from "../../__tests__/fixtures.js";
import { activityLog, users } from "../schema/index.js";

it("fills the creating org of existing accounts from the activity log, and only from a creation", async () => {
  const { db, close } = await createTestDb();
  const org = await seedOrg(db);
  const log = async (action: string, orgId: string, metadata = {}) => {
    const user = await seedUser(db);
    await db
      .insert(activityLog)
      .values({ action, orgId, targetType: "user", targetId: user.id, metadata });
    return user.id;
  };
  const created = await log("admin.member.created", org.id);
  const provisioned = await log("service.member.provisioned", org.id, { created: true });
  const others = [
    await log("admin.member.added", org.id),
    await log("service.member.provisioned", org.id, { created: false }),
    await log("admin.member.created", "00000000-0000-4000-8000-000000000000"),
  ];

  const file = new URL("../migrations/0006_user_created_in_org.sql", import.meta.url);
  const backfill = (await readFile(file, "utf8")).split("--> statement-breakpoint").at(-1);
  await db.execute(sql.raw(backfill as string));

  const origin = async (id: string) =>
    (await db.select().from(users).where(eq(users.id, id)))[0]?.createdInOrgId;
  expect(await origin(created)).toBe(org.id);
  expect(await origin(provisioned)).toBe(org.id);
  for (const id of others) expect(await origin(id)).toBeNull();
  await close();
});
