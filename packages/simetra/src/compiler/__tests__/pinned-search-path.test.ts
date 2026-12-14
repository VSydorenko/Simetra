import { beforeAll, describe, expect, it } from "vitest"
import { compile } from "../compile"
import { loadSqlParser, type SqlParser } from "../sql/parse"
import { assertPinnedSearchPath } from "../sql/pinned-search-path"
import { generatedUnit, type SqlUnit } from "../sql/units"
import { kitchenSink } from "./fixtures/kitchen-sink"
import { readReferenceDomain } from "./fixtures/reference-domain"
import {
  adminRoles,
  authorCarrier,
  policyDomain,
  singleTenantRights,
  writeRoles,
} from "./fixtures/rights"
import { snakeCaseTwin } from "./fixtures/snake-case"

let parse: SqlParser
beforeAll(async () => {
  parse = await loadSqlParser()
})

const fn = (options: string) =>
  `CREATE FUNCTION public.f() RETURNS int LANGUAGE sql STABLE ${options} AS $$ SELECT 1 $$;`

/** Одиниця з тексту; `generated: false` — SQL застосунку. */
function unit(sql: string, generated = true): SqlUnit {
  return {
    ...generatedUnit(sql, "public", parse),
    module: "app",
    ...(generated ? { generator: "rights" as const } : { file: "sql/f.sql" }),
  }
}

describe("assertPinnedSearchPath", () => {
  it("accepts a generated function with SET search_path = ''", () => {
    expect(() =>
      assertPinnedSearchPath([unit(fn("SET search_path = ''"))])
    ).not.toThrow()
  })

  it.each([
    ["no SET search_path", ""],
    ["a non-empty search_path", "SET search_path = public"],
    ["RESET ALL after the empty path", "SET search_path = '' RESET ALL"],
  ])("rejects a generated function with %s", (_, options) => {
    expect(() => assertPinnedSearchPath([unit(fn(options))])).toThrow(
      /^internal: generated function function:public\.f\(\) without SET search_path = ''$/
    )
  })

  it.each([
    "ALTER FUNCTION public.f() SET search_path = public",
    "ALTER FUNCTION public.f() RESET search_path",
    "ALTER FUNCTION public.f() RESET ALL",
  ])("rejects a generated %s", (alter) => {
    // Сам `ALTER`, без своєї функції серед одиниць: правило не залежить від
    // того, чию функцію він змінює.
    expect(() => assertPinnedSearchPath([unit(`${alter};`)])).toThrow(
      /^internal: generated .* changes search_path of a function$/
    )
    // Поруч зі своєю функцією — її ефективний шлях уже не порожній.
    expect(() =>
      assertPinnedSearchPath([
        unit(fn("SET search_path = ''")),
        unit(`${alter};`),
      ])
    ).toThrow(/^internal: /)
  })

  // Виняток функцій віртуальних таблиць (`docs/architecture/registers.md`
  // «Віртуальні таблиці»): за формою функції, а не за генератором.
  const virtualTable = (sql: string): SqlUnit => ({
    ...unit(sql),
    generator: "virtualTables",
  })
  const VIRTUAL_TABLE_FORM =
    /^internal: generated virtual table function function:public\.f\(\) is not LANGUAGE sql STABLE SECURITY INVOKER without SET$/
  const vt = (header: string) =>
    `CREATE FUNCTION public.f() RETURNS TABLE(n int) ${header} AS $$ SELECT 1 $$;`

  it.each([
    ["the default security", "LANGUAGE sql STABLE"],
    ["SECURITY INVOKER", "LANGUAGE sql STABLE SECURITY INVOKER"],
  ])(
    "accepts a virtual table function: sql, STABLE, %s, no SET",
    (_, header) => {
      expect(() =>
        assertPinnedSearchPath([virtualTable(vt(header))])
      ).not.toThrow()
    }
  )

  it.each([
    ["SECURITY DEFINER", "LANGUAGE sql STABLE SECURITY DEFINER"],
    [
      "SET row_security",
      "LANGUAGE sql STABLE SECURITY INVOKER SET row_security = off",
    ],
    [
      "a non-empty search_path",
      "LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public",
    ],
    ["VOLATILE", "LANGUAGE sql VOLATILE SECURITY INVOKER"],
    ["IMMUTABLE", "LANGUAGE sql IMMUTABLE SECURITY INVOKER"],
    ["plpgsql", "LANGUAGE plpgsql STABLE SECURITY INVOKER"],
    // Порожній шлях не рятує: форма — єдиний суддя функцій цього генератора.
    [
      "SECURITY DEFINER and the empty search_path",
      "LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''",
    ],
    [
      "the empty search_path",
      "LANGUAGE sql STABLE SECURITY INVOKER SET search_path = ''",
    ],
  ])("rejects a virtual table function with %s", (_, header) => {
    expect(() => assertPinnedSearchPath([virtualTable(vt(header))])).toThrow(
      VIRTUAL_TABLE_FORM
    )
  })

  it("rejects a virtual table function in form that an ALTER FUNCTION sets", () => {
    expect(() =>
      assertPinnedSearchPath([
        virtualTable(vt("LANGUAGE sql STABLE SECURITY INVOKER")),
        unit("ALTER FUNCTION public.f() SET work_mem = '64MB';"),
      ])
    ).toThrow(VIRTUAL_TABLE_FORM)
  })

  it("rejects the same form from another generator", () => {
    expect(() =>
      assertPinnedSearchPath([unit(vt("LANGUAGE sql STABLE SECURITY INVOKER"))])
    ).toThrow(
      /^internal: generated function function:public\.f\(\) without SET search_path = ''$/
    )
  })

  // Судження SQL застосунку — гейт закритих форм, з діагностикою.
  it("leaves application SQL to the closed-forms gate", () => {
    expect(() =>
      assertPinnedSearchPath([
        unit(fn(""), false),
        unit("ALTER FUNCTION public.f() RESET ALL;", false),
      ])
    ).not.toThrow()
  })
})

/**
 * Кожне наявне місце рендеру функції на цих проєктах проходить інваріант:
 * компіляція кидала б `internal:`, а не давала б модель.
 */
describe("generated functions of real projects keep search_path pinned", () => {
  const rights = () => policyDomain(writeRoles(), adminRoles())
  const authors = () =>
    singleTenantRights({ ...authorCarrier(), ...authorCarrier("long") })
  it.each([
    ["kitchen sink", kitchenSink],
    ["policy domain", rights],
    ["policy domain, snake_case", () => snakeCaseTwin(rights())],
    ["author carriers", authors],
    ["author carriers, snake_case", () => snakeCaseTwin(authors())],
    ["examples/reference", readReferenceDomain],
  ])("%s", async (_, files) => {
    const result = await compile(files())
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    expect(
      result.model!.sqlUnits.some(
        (u) => u.generator !== undefined && u.class === "function"
      )
    ).toBe(true)
  })
})
