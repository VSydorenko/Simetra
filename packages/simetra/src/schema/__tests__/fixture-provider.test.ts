import { describe, expect, it } from "vitest"
import { customTables, movementQuery } from "./fixtures/e1-fixtures"

/** Спільні фікстури з літералами таблиці ідентичності й claims сесії. */
describe("provider of the shared fixtures", () => {
  it("custom tables refer to the identity table of the profile", () => {
    const fk = (files: Map<string, string>) =>
      (
        JSON.parse(files.get("custom-tables/Audit/Audit.meta.json")!) as {
          foreignKeys: { name: string; references: unknown }[]
        }
      ).foreignKeys.find((k) => k.name === "audit_user_fk")?.references
    expect(fk(customTables())).toEqual({
      external: { schema: "better_auth", table: "user", columns: ["id"] },
    })
  })

  it("the scope function reads sub from the session claims", () => {
    const sql = (files: Map<string, string>) =>
      [...files.values()].find((text) => text.includes("app.user_ids()"))!
    expect(sql(movementQuery())).toContain("->> 'sub'")
  })
})
