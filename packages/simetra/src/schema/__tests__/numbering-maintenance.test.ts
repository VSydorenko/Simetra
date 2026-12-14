import { beforeAll, describe, expect, it } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import {
  renderNumbersRebuild,
  renderNumbersVerify,
} from "../numbering-maintenance"
import {
  catalog,
  document,
  expectClean,
  metaFiles,
  numerator,
  project,
} from "../../compiler/__tests__/helpers"

const INVOICE = "00000000-0000-4000-8000-0000000a0001"
const ITEM = "00000000-0000-4000-8000-0000000a0002"
const SHARED = "00000000-0000-4000-8000-0000000a0003"
const LABEL = "00000000-0000-4000-8000-0000000a0004"

let plain: CompiledModel
let shared: CompiledModel
beforeAll(async () => {
  const compiled = await compile(
    metaFiles({
      "project.meta.json": project({ database: { provider: "postgres" } }),
      "documents/Invoice/Invoice.meta.json": document("Invoice", {
        id: INVOICE,
      }),
      "catalogs/Item/Item.meta.json": catalog("Item", { id: ITEM }),
      "catalogs/Label/Label.meta.json": catalog("Label", {
        id: LABEL,
        numbering: { autonumber: false },
      }),
    })
  )
  expectClean(compiled)
  plain = compiled.model!
  const sharedResult = await compile(
    metaFiles({
      "project.meta.json": project({ database: { provider: "postgres" } }),
      "numerators/Common/Common.meta.json": numerator("Common", {
        id: SHARED,
        numberType: "Number",
        numberLength: 12,
        numberPeriodicity: "None",
        unique: false,
      }),
      "catalogs/Item/Item.meta.json": catalog("Item", {
        id: ITEM,
        numerator: { kind: "Numerator", name: "Common" },
      }),
    })
  )
  expectClean(sharedResult)
  shared = sharedResult.model!
})

// Вибірка реєстру — літерал, незалежний від фрагмента генератора
const INVOICE_SELECT = `SELECT '${INVOICE}'::uuid, t.id, '${INVOICE}'::uuid, NULL::uuid, date_trunc('year', (t.date::timestamp with time zone AT TIME ZONE 'UTC'))::date, t.number::text, true FROM public.invoice AS t WHERE t.number IS NOT NULL AND t.number::text <> ''`
const NUMERIC_SELECT = `SELECT '${ITEM}'::uuid, t.id, '${SHARED}'::uuid, NULL::uuid, NULL::date, t.code::text, false FROM public.item AS t WHERE t.code IS NOT NULL`
const INSERT =
  "INSERT INTO simetra.numbers (object, row_id, numerator, scope, period, number, uniq)"

describe("renderNumbersRebuild (нумерація «Обслуговування»)", () => {
  it("takes the table of the object, then the registry, deletes the rows of the object and selects them again with the shared select", () => {
    expect(renderNumbersRebuild(plain, INVOICE)).toBe(
      [
        "LOCK TABLE public.invoice IN SHARE MODE;",
        "LOCK TABLE simetra.numbers IN SHARE ROW EXCLUSIVE MODE;",
        `DELETE FROM simetra.numbers AS n WHERE n.object = '${INVOICE}'::uuid;`,
        `${INSERT} ${INVOICE_SELECT};`,
      ].join("\n")
    )
  })

  it("a Number numerator registers the canonical text and has no empty-string filter", () => {
    expect(renderNumbersRebuild(shared, ITEM)).toContain(
      `${INSERT} ${NUMERIC_SELECT};`
    )
  })

  it("refuses an object without numbering at render time, with no SQL", () => {
    expect(() =>
      renderNumbersRebuild(plain, "00000000-0000-4000-8000-0000000a00ff")
    ).toThrow(/no numbering/)
  })
})

describe("renderNumbersVerify", () => {
  it("compares the registry of the object with the shared select in one statement", () => {
    const sql = renderNumbersVerify(plain, INVOICE)
    expect(sql).toContain(`FROM (${INVOICE_SELECT}) AS e (`)
    expect(sql).toContain(
      "IS DISTINCT FROM (r.numerator, r.scope, r.period, r.number, r.uniq)"
    )
    expect(sql).not.toContain("UNION ALL")
  })

  it("without an object covers every numbered object and the registry rows of objects not in the model", () => {
    const sql = renderNumbersVerify(plain)
    expect(sql.match(/UNION ALL/g)).toHaveLength(3)
    for (const id of [INVOICE, ITEM, LABEL])
      expect(sql).toContain(`'${id}'::uuid`)
    expect(sql).toContain("r.object <> ALL (ARRAY[")
  })

  it("refuses an unknown object at render time", () => {
    expect(() =>
      renderNumbersVerify(plain, "00000000-0000-4000-8000-0000000a00ff")
    ).toThrow(/no numbering/)
  })

  it("is read-only and has no stored function", () => {
    const sql = renderNumbersVerify(plain)
    expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|LOCK|CREATE)\b/)
  })
})
