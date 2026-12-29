import { beforeAll, describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import { MODEL_READERS } from "../rights/reader-table"
import {
  modelReaders,
  readerProblems,
  type RightsReader,
} from "../rights/readers"
import { loadSqlParser, type SqlParser } from "../sql/parse"
import { loadPlpgsqlParser, type PlpgsqlParser } from "../sql/plpgsql"
import { generatedUnit } from "../sql/units"
import { RIGHTS_READER_FIXTURES, compileRights } from "./fixtures/rights"

let parse: SqlParser
let plpgsql: PlpgsqlParser
const models = new Map<string, CompiledModel>()
const readers: RightsReader[] = []
beforeAll(async () => {
  ;[parse, plpgsql] = await Promise.all([loadSqlParser(), loadPlpgsqlParser()])
  for (const [name, build] of RIGHTS_READER_FIXTURES) {
    const result = await compileRights(build())
    expect(result.model, name).toBeDefined()
    models.set(name, result.model!)
    readers.push(...modelReaders(result.model!, parse, plpgsql))
  }
}, 300_000)

/** Модель `policy` з доданою функцією прав: рядки стража про неї. */
function withFunction(name: string, tail: string): string[] {
  const model = models.get("policy")!
  const unit = generatedUnit(
    `CREATE FUNCTION simetra.${name}() ${tail}`,
    "simetra",
    parse
  )
  return readerProblems(
    modelReaders(
      {
        ...model,
        sqlUnits: [
          ...model.sqlUnits,
          { ...unit, module: "", generator: "rights" },
        ],
      },
      parse,
      plpgsql
    ),
    MODEL_READERS
  ).filter((p) => p.includes(name))
}

describe("rights readers", () => {
  it("lists every reader of the fixture union", () => {
    expect(readerProblems(readers, MODEL_READERS)).toEqual([])
  })

  // Об'єднання вмикає кожен умовний генератор, що читає членство,
  // призначення чи межу: без його одиниць страж мовчки не бачив би читачів.
  it.each(["signal", "rightsSignal", "rightsClientSnapshot", "invitations"])(
    "the union carries units of the %s generator",
    (generator) => {
      expect(
        [...models.values()].some((m) =>
          m.sqlUnits.some((u) => u.generator === generator)
        )
      ).toBe(true)
    }
  )

  it("names a new reader without a row", () => {
    expect(
      withFunction(
        "rights_probe",
        "RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT m.id FROM public.org_member m $$"
      )
    ).toEqual([
      "unlisted reader rights:function:rights_probe(): function:simetra.rights_probe() [public.org_member]",
    ])
  })

  // Неповний розбір — читач (fail-closed): одиниця з нелітеральним `EXECUTE`
  // нічого не читає видимо, але не пропускається.
  it("treats a unit with an incomplete parse as a reader", () => {
    expect(
      withFunction(
        "rights_dynamic",
        "RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$ DECLARE q text; BEGIN EXECUTE q; END $$"
      )
    ).toEqual([
      "unlisted reader rights:function:rights_dynamic(): function:simetra.rights_dynamic() []",
    ])
  })

  it("names a row without a reader and a duplicate row", () => {
    const seen = [{ reader: "a", identity: "a", relations: [] }]
    expect(readerProblems(seen, ["a", "a", "b"])).toEqual([
      "duplicate row a",
      "stale row b: no reader in any model",
    ])
  })
})
