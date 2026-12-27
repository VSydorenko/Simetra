import type { FormAnswer, FormEdit } from "simetra/ui/model"
import { describe, expect, it } from "vitest"
import type { Documents } from "../../../generated/entities"
import form from "./GoodsIssue.form.ts"

type Issue = Documents.GoodsIssue
type Values = Record<string, unknown>

// Числа документа мають щонайбільше три знаки після коми: `Number` їх рівняє точно
const isSame = (a: unknown, b: unknown) =>
  a == null || b == null ? a === b : Number(a) === Number(b)

const line = (
  id: string,
  quantity: unknown,
  price: unknown,
  amount: unknown
) => ({ id, quantity, price, amount })

/**
 * Запускає `change` над підробкою чернетки. Повертає записи за порядком:
 * `<рядок>.<реквізит> = <значення>`, шапка — без рядка. Рівне показаному, як у
 * справжній чернетці, — не запис: `6` і `6.00` — та сама сума.
 */
function run(
  change: FormEdit<Issue>,
  header: Values,
  lines: readonly (Values & { id: string })[]
): string[] {
  const written: string[] = []
  const fields = (values: Values, prefix: string) => ({
    get: (name: string) => values[name],
    set: (name: string, value: unknown): FormAnswer => {
      if (isSame(values[name], value)) return "ok"
      values[name] = value
      written.push(`${prefix}${name} = ${String(value)}`)
      return "ok"
    },
  })
  const draft = {
    ...fields(header, ""),
    lines: () =>
      lines.map((row) => ({ id: row.id, ...fields(row, `${row.id}.`) })),
  }
  // Фабрика стирає тип сутності, тож підробка береться за стертим
  form.change({ change, draft } as unknown as Parameters<
    typeof form.change
  >[0])
  return written
}

const cell = (rowId: string, attribute: "quantity" | "price" | "amount") =>
  ({ type: "cell", section: "lines", rowId, attribute }) as const

describe("change of a goods issue", () => {
  // Другий рядок із застарілою сумою: правка першого його не чіпає
  it.each(["quantity", "price", "amount"] as const)(
    "%s of a line recounts only this line and the document",
    (attribute) => {
      expect(
        run(cell("a", attribute), { amount: "1.00" }, [
          line("a", "3", "10.50", "99.00"),
          line("b", "2", "5.00", "7.00"),
        ])
      ).toEqual(["a.amount = 31.50", "amount = 38.50"])
    }
  )

  it("an emptied price empties the amount of the line", () => {
    expect(
      run(cell("a", "price"), { amount: "13.00" }, [
        line("a", "3", null, "6.00"),
        line("b", "1", "7.00", "7.00"),
      ])
    ).toEqual(["a.amount = null", "amount = 7.00"])
  })

  it.each<[string, FormEdit<Issue>]>([
    ["comment", { type: "field", field: "comment" }],
    [
      "product",
      { type: "cell", section: "lines", rowId: "a", attribute: "product" },
    ],
  ])("%s writes nothing, even over stale amounts", (_name, change) => {
    expect(
      run(change, { amount: "1.00" }, [line("a", "3", "10.50", "2.00")])
    ).toEqual([])
  })

  it("an amount of the document typed by hand goes back to the sum", () => {
    expect(
      run({ type: "field", field: "amount" }, { amount: "500.00" }, [
        line("a", "3", "10.50", "31.50"),
      ])
    ).toEqual(["amount = 31.50"])
  })

  it("a removed line leaves the sum", () => {
    expect(
      run(
        { type: "remove", section: "lines", rowId: "gone" },
        { amount: "38.50" },
        [line("a", "3", "10.50", "31.50")]
      )
    ).toEqual(["amount = 31.50"])
  })

  it("an added line brings its own amount", () => {
    expect(
      run({ type: "add", section: "lines", rowId: "b" }, { amount: "31.50" }, [
        line("a", "3", "10.50", "31.50"),
        line("b", "2", "5.00", null),
      ])
    ).toEqual(["b.amount = 10.00", "amount = 41.50"])
  })

  it("a newer server row recounts every line", () => {
    expect(
      run({ type: "rebase" }, { amount: "1.00" }, [
        line("a", "3", "10.50", "2.00"),
        line("b", "2", "5.00", "7.00"),
      ])
    ).toEqual(["a.amount = 31.50", "b.amount = 10.00", "amount = 41.50"])
  })

  it("writes nothing when the amounts are already right", () => {
    expect(
      run({ type: "rebase" }, { amount: "31.5" }, [
        line("a", "3", "10.50", "31.50"),
      ])
    ).toEqual([])
    expect(run({ type: "rebase" }, { amount: "0" }, [])).toEqual([])
  })

  it.each([
    ["quantity", undefined, "10.50"],
    ["price", "3", undefined],
  ] as const)(
    "a half-typed %s leaves the amounts as they are",
    (attribute, quantity, price) => {
      expect(
        run(cell("a", attribute), { amount: "1.00" }, [
          line("a", quantity, price, "6.00"),
        ])
      ).toEqual([])
    }
  )
})
