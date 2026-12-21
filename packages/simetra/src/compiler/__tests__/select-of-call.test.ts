import { loadModule, parseSync } from "libpg-query"
import { beforeAll, describe, expect, it } from "vitest"
import { selectOfCall } from "../sql/select-of-call"

const select = (sql: string): unknown =>
  (
    parseSync(sql).stmts[0]?.stmt as {
      SelectStmt?: unknown
    }
  ).SelectStmt

describe("selectOfCall: ідентичність функції", () => {
  beforeAll(async () => {
    await loadModule()
  })

  it("повертає qualifiedName; псевдонім не змінює значення", () => {
    expect(selectOfCall(select("SELECT public.f()"))).toBe("public.f")
    expect(selectOfCall(select("SELECT public.f() AS f"))).toBe("public.f")
  })

  it('`public."x.f"` і `"public.x".f` — різні функції', () => {
    const a = selectOfCall(select('SELECT public."x.f"()'))
    const b = selectOfCall(select('SELECT "public.x".f()'))
    expect(a).toBe('public."x.f"')
    expect(b).toBe('"public.x".f')
    expect(a).not.toBe(b)
  })

  it("інша форма — undefined", () => {
    expect(selectOfCall(select("SELECT public.f(1)"))).toBeUndefined()
    expect(selectOfCall(select("SELECT public.f() WHERE true"))).toBeUndefined()
  })
})
