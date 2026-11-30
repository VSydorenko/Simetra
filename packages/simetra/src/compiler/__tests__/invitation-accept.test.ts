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

// Форма функції прийняття запрошення (спека запрошень §5): поведінку кроків
// доводять DB-тести `invitations-accept`; тут — оболонка, гранти й ліміт
// літералом, які DB-тест бачить лише непрямо.

async function compiled(...layers: Layer[]): Promise<CompiledModel> {
  const result = await compileRights(withRoles(...layers))
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

const ACCEPT = "function:simetra.invitation_accept(bytea)"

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

describe("invitation accept", () => {
  it("is a definer without search path and row security, executed by the command role only", async () => {
    const model = await compiled(INVITATIONS)
    expect(grantees(model, "simetra.invitation_accept")).toEqual([
      PLATFORM_ROLES.command,
    ])
    const accept = sqlOf(model, ACCEPT)!
    expect(accept).toMatch(
      /RETURNS jsonb\nLANGUAGE plpgsql VOLATILE SECURITY DEFINER\nSET search_path = ''\nSET row_security = off\n/
    )
    // Ліміт — стала платформи літералом, а не параметр виклику.
    expect(accept).toContain("AND j.at > now() - interval '1 hour') >= 10 THEN")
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
      expect(sqlOf(await compiled(...layers), ACCEPT)).toBeUndefined()
    }
  })
})
