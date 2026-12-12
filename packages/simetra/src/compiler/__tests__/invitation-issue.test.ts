import { describe, expect, it } from "vitest"
import { PLATFORM_ROLES } from "simetra/model"
import type { CompiledModel } from "simetra/compiler"
import {
  GRANT_FILE,
  INVITATIONS,
  PROJECT_FILE,
  compileRights,
  grantTable,
  grantsSource,
  withRoles,
  type Layer,
} from "./fixtures/rights"

// Видача запрошення (спека запрошень §4): ядро довідника членства, функція
// запису й ключ `invitation` черги перевірок — лише з видом із запрошеннями.

async function compiled(...layers: Layer[]): Promise<CompiledModel> {
  const result = await compileRights(withRoles(...layers))
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

const ISSUE = "function:public.org_member_invitation_issue(uuid,bytea)"
const PUT = "function:simetra.invitation_put(uuid,bytea)"
const CHECK = "function:simetra.rights_tx_check()"

const sqlOf = (model: CompiledModel, identity: string) =>
  model.sqlUnits.find((u) => u.identity === identity)?.sql

const grantees = (model: CompiledModel, fn: string) =>
  model.sqlUnits
    .filter(
      (u) =>
        u.class === "grant" &&
        u.sql.startsWith("GRANT ") &&
        u.sql.includes(` ${fn}(`)
    )
    .map((u) => u.sql.replace(/^.* TO "?([^";]+)"?;$/, "$1"))

describe("invitation issue", () => {
  it("gives the issue core and the put function to the command role only", async () => {
    const model = await compiled(INVITATIONS)
    expect(grantees(model, "public.org_member_invitation_issue")).toEqual([
      PLATFORM_ROLES.command,
    ])
    expect(grantees(model, "simetra.invitation_put")).toEqual([
      PLATFORM_ROLES.command,
    ])
    const issue = sqlOf(model, ISSUE)!
    expect(issue).toContain("SECURITY INVOKER")
    expect(issue).toContain("FOR NO KEY UPDATE")
    expect(issue).toContain("simetra.invitation_put(p_member, p_hash)")
    const put = sqlOf(model, PUT)!
    expect(put).toMatch(/SECURITY DEFINER\nSET search_path = ''\n/)
    // Строк — літерал проєкту, а не параметр виклику.
    expect(put).toContain("now() + interval '72 hours'")
  })

  it("judges the invitation key against an empty before state", async () => {
    const model = await compiled(INVITATIONS)
    const check = sqlOf(model, CHECK)!
    expect(check).toContain(
      "IN ('actor', 'role', 'assignment', 'invitation') AND NOT v_pending.maintenance"
    )
    expect(check).toContain("IF v_pending.kind = 'invitation'")
    expect(check).toContain(
      "EXCEPT (SELECT NULL::text, NULL::text, NULL::text, NULL::uuid, NULL::text, NULL::uuid, NULL::uuid, NULL::uuid WHERE false)"
    )
  })

  it("adds nothing without the key or on a kind with an adopted source", async () => {
    for (const layers of [
      [],
      [
        {
          [PROJECT_FILE]: {
            invitations: { expiresInHours: 72 },
            assignmentSources: [grantsSource()],
          },
          [GRANT_FILE]: grantTable(),
        },
      ],
    ]) {
      const model = await compiled(...layers)
      expect(sqlOf(model, ISSUE)).toBeUndefined()
      expect(sqlOf(model, PUT)).toBeUndefined()
      const check = sqlOf(model, CHECK)
      expect(check?.includes("'invitation'") ?? false).toBe(false)
    }
  })
})
