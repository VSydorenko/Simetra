import { beforeAll, describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import type { CatalogCommandContract } from "../catalog-command/contracts"
import { buildRuntimeCatalog } from "../runtime-catalog"
import {
  CHECKLIST_TABLE,
  TASK_FILE,
  commandCoreLayer,
  compileRights,
  policyDomain,
  refAttribute,
  writeRoles,
} from "./fixtures/rights"
import { uuid } from "./helpers"

/**
 * ТЧ `checklist` документа `Task` з `Ref` на `Region`: у типовому домені ТЧ
 * документа посилань не має, а перевірку видимості `Ref` рядка ТЧ доводить
 * лише вона. Не `region_id`: це ім'я займає копія носія `region` шапки.
 */
const checklistWithRef = () => ({
  [TASK_FILE]: {
    tabularSections: [
      {
        id: uuid(6511),
        name: "checklist",
        physicalName: CHECKLIST_TABLE,
        attributes: [
          {
            id: uuid(6512),
            name: "note",
            physicalName: "note",
            type: "Text",
            maxBytes: 300,
          },
          refAttribute(6513, "line", "line_region_id", {
            kind: "Catalog",
            name: "Region",
          }),
        ],
      },
    ],
  },
})

// Документ — вид з `commandWrites` (Р-К2-2): ядро команд, гранти й запис
// каталогу рантайму той самі, що в довідника, але без `<doc>_delete` (Р-К2-4).
let model: CompiledModel
let contract: CatalogCommandContract
beforeAll(async () => {
  const { model: m, diagnostics } = await compileRights(
    policyDomain(writeRoles(), commandCoreLayer(), checklistWithRef())
  )
  expect(diagnostics).toEqual([])
  model = m!
  const found = model.catalogCommands.find((c) => c.table.name === "task")
  expect(found).toBeDefined()
  contract = found!
})

const unitIdentities = () => model.sqlUnits.map((u) => u.identity)

describe("document command core", () => {
  it("generates save and mark_deletion, and no delete", () => {
    const ids = unitIdentities()
    expect(ids).toContain("function:public.task_save(jsonb,int8,jsonb)")
    expect(
      ids.some((i) => i.startsWith("function:public.task_mark_deletion("))
    ).toBe(true)
    expect(
      ids.filter((i) => i.startsWith("function:public.task_delete("))
    ).toEqual([])
    expect(contract.functions.delete).toBeUndefined()
    expect(contract.actions.delete).toBeUndefined()
  })

  it("keeps the transition column out of the p_item keys of both paths", () => {
    expect(contract.createKeys).not.toContain("posted")
    expect(contract.updateKeys).not.toContain("posted")
    expect(contract.createKeys).toContain("assignee_id")
    expect(contract.updateKeys).toContain("assignee_id")
  })

  it("checks the visibility of the header and section Ref columns", () => {
    expect(
      contract.references.flatMap((r) =>
        r.form === "single" ? [r.column] : []
      )
    ).toEqual(
      expect.arrayContaining(["assignee_id", "project_id", "region_id"])
    )
    const [section] = contract.tabularSections
    expect(section!.table.name).toBe(CHECKLIST_TABLE)
    expect(
      section!.references.flatMap((r) =>
        r.form === "single" ? [r.column] : []
      )
    ).toEqual(["line_region_id"])
    // Те саме в згенерованому тілі: умова видимості цілі для шапки й для рядка ТЧ.
    const body = model.sqlUnits.find(
      (u) => u.identity === "function:public.task_save(jsonb,int8,jsonb)"
    )!.sql
    expect(body).toMatch(
      /EXISTS \(SELECT 1 FROM public\.project g WHERE g\.id = v_new\.project_id\)/
    )
    expect(body).toMatch(
      /EXISTS \(SELECT 1 FROM public\.region g WHERE g\.id = [^)]*line_region_id\)/
    )
  })

  it("grants the command role the functions of the core only", () => {
    const grants = model.sqlUnits
      .filter(
        (u) => u.class === "grant" && u.sql.includes("TO simetra_command")
      )
      .map((u) => u.sql)
    expect(grants).toContain(
      "GRANT EXECUTE ON FUNCTION public.task_save(jsonb, bigint, jsonb) TO simetra_command;"
    )
    expect(grants).toContain(
      "GRANT EXECUTE ON FUNCTION public.task_mark_deletion(uuid, bigint, boolean) TO simetra_command;"
    )
    expect(grants.filter((g) => g.includes("task_delete("))).toEqual([])
  })

  it("has no DEFAULT on the key of the header and of the section rows", () => {
    for (const name of ["task", CHECKLIST_TABLE]) {
      const table = model.physical.tables.find((t) => t.name === name)!
      const id = table.columns.find((c) => c.name === "id")!
      expect(id.default, name).toBeUndefined()
      expect(id.notNull, name).toBe(true)
    }
  })
})

describe("document entry of the runtime catalog", () => {
  it("carries operations without delete, constraints, signal and key names", () => {
    const entry = buildRuntimeCatalog(model).objects.find(
      (o) => o.name === "Task"
    )!
    expect(Object.keys(entry.operations ?? {}).sort()).toEqual([
      "create",
      "markDeletion",
      "update",
    ])
    expect(entry.operations?.update?.function).toEqual({
      schema: "public",
      name: "task_save",
    })
    expect(entry.key).toBe("id")
    expect(entry.tabularSections.map((s) => s.name)).toEqual(["checklist"])
    expect(entry.signal).toBe(true)
    expect(entry.numbering).toEqual({ attribute: "number" })
    // Запис унікальності номера — синтетичний: його тримає реєстр номерів.
    expect(entry.constraints).toContainEqual({
      name: "task_number_unique",
      kind: "unique",
      columns: ["number"],
    })
    expect(entry.attributes.map((a) => a.name)).toContain("assignee")
    expect(entry.kernelHash).toEqual(expect.any(String))
    expect(entry.kernelHash).not.toBe("")
    // `maxBytes` реквізиту ТЧ з фікстури доходить до каталогу.
    const section = entry.tabularSections.find((x) => x.name === "checklist")!
    expect(section.attributes.find((a) => a.name === "note")?.maxBytes).toBe(
      300
    )
  })
})
