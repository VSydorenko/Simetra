import { beforeAll, describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import type { SqlUnit } from "../sql/units"
import { expectClean } from "./helpers"
import {
  adminRoles,
  commandCoreLayer,
  compileRights,
  policyDomain,
  writeRoles,
} from "./fixtures/rights"

/**
 * Оболонка `<t>_admit`: чого не видно з відповіді функції на базі. Саму
 * відповідь судить `admit.db.test.ts`.
 */
describe("<t>_admit: the shell", () => {
  let model: CompiledModel
  let functions: SqlUnit[]

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(writeRoles(), adminRoles(), commandCoreLayer())
    )
    expectClean(result)
    model = result.model!
    functions = model.sqlUnits.filter(
      (u) =>
        u.class === "function" && u.identity.endsWith("_admit(text,uuid,uuid)")
    )
  })

  it("exists for every object with a command kernel", () => {
    expect(functions.map((u) => u.name).sort()).toEqual(
      model.catalogCommands.map((c) => `${c.table.name}_admit`).sort()
    )
    const kinds = new Set(
      model.objects
        .filter((o) => functions.some((u) => u.ownerObjectId === o.id))
        .map((o) => o.kind)
    )
    expect([...kinds].sort()).toEqual(["Catalog", "Document"])
  })

  it("runs as the caller, with an empty search_path, and cannot write", () => {
    for (const { name, sql } of functions)
      expect(sql.slice(sql.indexOf("(") + 1, sql.indexOf("\nAS ")), name).toBe(
        "p_action text, p_id uuid, p_scope uuid)\nRETURNS void\nLANGUAGE plpgsql STABLE SECURITY INVOKER\nSET search_path = ''"
      )
  })

  it("refuses in one form and reads no command context", () => {
    for (const { name, sql } of functions) {
      const refusals = sql.match(/RAISE [^;]*;/g) ?? []
      expect([...new Set(refusals)], name).toEqual([
        "RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'no-right';",
      ])
      expect(sql, name).not.toMatch(/command_action|command_root/)
    }
  })
})
