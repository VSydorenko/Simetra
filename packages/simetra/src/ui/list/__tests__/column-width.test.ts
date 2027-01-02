// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { catalogEntryAttribute } from "../../../model/runtime/__tests__/entries"
import { fitColumnWidths, textMeasure } from "../column-fit"
import {
  columnVariable,
  columnVariables,
  columnWidth,
  rowWidth,
} from "../column-width"

const column = (name: string, id: string | undefined, over: object = {}) => ({
  name,
  attribute: catalogEntryAttribute({
    ...{ id, name, column: name, type: "String" },
    ...over,
  }),
})
const title = column("title", "a1")
const sum = column("sum", "a2", { type: "Numeric" })
const stage = column("stage", "a3", {
  type: "Ref",
  enumValues: [{ name: "Won", label: "won", tone: "success" }],
})
const note = column("note", undefined)
const good = column("good", "a4", { type: "Ref" })
const day = column("day", "a5", { type: "Date" })
const record = column("record", "a6", {
  type: "Ref",
  pair: { typeColumn: "t", targets: [] },
})

describe("ширина колонки", () => {
  it("носій змінних несе ширину людини, інакше токен типу", () => {
    expect(columnVariables([title, sum, note], { a2: 90 }, title)).toEqual({
      "--column-width-title": "var(--spacing-column-lead)",
      "--column-width-sum": "90px",
      "--column-width-note": "var(--spacing-column-text)",
    })
  })

  it.each([
    ["посилання", good, "lead"],
    ["число", sum, "number"],
    ["дата", day, "date"],
    ["пара «тип і ключ»", record, "record"],
  ])("головна колонка: %s", (_, lead, token) => {
    expect(Object.values(columnVariables([lead], {}, lead))).toEqual([
      `var(--spacing-column-${token})`,
    ])
  })

  // Кнопка календаря стоїть у самому полі й забирає місце в значення.
  it("редактор дати ширший за її показ; числа — ні, а вибрану ширину не міняє", () => {
    const moment = column("moment", "a7", { type: "DateTime" })
    const edited = new Set(["day", "moment", "sum"])
    expect(
      columnVariables([day, moment, sum], {}, undefined, { edited })
    ).toEqual({
      "--column-width-day":
        "calc(var(--spacing-column-date) + var(--spacing-column-editor))",
      "--column-width-moment":
        "calc(var(--spacing-column-moment) + var(--spacing-column-editor))",
      "--column-width-sum": "var(--spacing-column-number)",
    })
    expect(columnVariables([day], { a5: 90 }, undefined, { edited })).toEqual({
      "--column-width-day": "90px",
    })
  })

  it("ширину головної колонки може дати таблиця, але не числу", () => {
    const variables = (lead: typeof title) =>
      Object.values(
        columnVariables([lead], {}, lead, { leadWidth: "var(--own)" })
      )
    expect(variables(title)).toEqual(["var(--own)"])
    expect(variables(sum)).toEqual(["var(--spacing-column-number)"])
  })

  it("ширину чисел теж може дати таблиця, решти вона не міняє", () => {
    const own = { numberWidth: "var(--own)" }
    expect(Object.values(columnVariables([sum], {}, undefined, own))).toEqual([
      "var(--own)",
    ])
    expect(Object.values(columnVariables([title], {}, undefined, own))).toEqual(
      ["var(--spacing-column-text)"]
    )
  })

  it("посилання не в головній колонці лишається звичайним", () => {
    expect(columnWidth(good)).toBe(
      "var(--column-width-good, var(--spacing-column-text))"
    )
  })

  it("клітинка читає змінну, а без носія — токен", () => {
    expect(columnWidth(sum)).toBe(
      "var(--column-width-sum, var(--spacing-column-number))"
    )
    expect(columnWidth(title, true)).toBe(
      "var(--column-width-title, var(--spacing-column-lead))"
    )
  })

  it.each([
    ["dueDate-2", "--column-width-dueDate-2"],
    ["due_date", "--column-width-due_5f_date"],
    ["client/name", "--column-width-client_2f_name"],
    ["line#sum", "--column-width-line_23_sum"],
    ["client.name", "--column-width-client_2e_name"],
    ["Сума", "--column-width-_421__443__43c__430_"],
  ])("ім'я змінної для «%s»: знак поза латиницею стоїть кодом", (name, css) => {
    expect(columnVariable(name)).toBe(css)
  })

  // Без коду для «_» чи без межі після нього дві колонки мали б одну ширину.
  it("різні імена не дають однієї змінної", () => {
    const names = [
      "a/b",
      "a#b",
      "a.b",
      "a_b",
      "ab",
      "a_2f_b",
      "a_2fb",
      "a\u02fab",
    ]
    expect(new Set([...names, "a/"].map(columnVariable)).size).toBe(9)
    expect(columnVariable("/a")).not.toBe(columnVariable("\u02fa"))
  })

  it("рядок — сума тих самих ширин: перша має межу й тут", () => {
    expect(rowWidth([title, sum], false, title)).toBe(
      "calc(min(var(--column-width-title, var(--spacing-column-lead)), var(--spacing-table-cap) - var(--spacing-page-x)) + var(--column-width-sum, var(--spacing-column-number)) + 1 * var(--spacing-column-gap) + 2 * var(--spacing-page-x))"
    )
  })
})

// Літера — 10 px.
const measure = (text: string) => text.length * 10
type Row = Readonly<Record<string, string>>
const fit = (
  rows: readonly Row[],
  columns = [title],
  over: Partial<Parameters<typeof fitColumnWidths<Row>>[0]> = {}
) =>
  fitColumnWidths<Row>({
    rows,
    columns,
    textOf: (row, one) => row[one.name] ?? "",
    titleOf: () => "Назва",
    measureCell: measure,
    measureTitle: measure,
    ...over,
  })

describe("підбір ширини", () => {
  it("бере найширший текст з усіх рядків", () => {
    const rows = [
      ...Array.from({ length: 500 }, () => ({ title: "short" })),
      { title: "x".repeat(20) },
    ]
    expect(fit(rows)).toEqual({ a1: 200 })
  })

  it("заголовок і доповнення теж рахуються", () => {
    expect(
      fit([{ title: "a" }], [title], {
        extraOf: () => ({ cell: 5, title: 30 }),
      })
    ).toEqual({ a1: 80 })
    expect(
      fit([{ title: "x".repeat(10) }], [title], {
        extraOf: () => ({ cell: 7 }),
      })
    ).toEqual({ a1: 107 })
  })

  it("тримає найменшу ширину й 640", () => {
    expect(fit([], [title], { titleOf: () => "" })).toEqual({ a1: 60 })
    expect(fit([{ title: "x".repeat(100) }])).toEqual({ a1: 640 })
  })

  it("переліку з тонами додає крапку", () => {
    expect(fit([{ stage: "x".repeat(10) }], [stage])).toEqual({ a3: 114 })
  })

  it("переноси рядка міряє як один пробіл, нерозривні лишає", () => {
    expect(fit([{ title: "abcde\n\n  fghij" }])).toEqual({ a1: 110 })
    expect(fit([{ title: "1\u00a0\u00a0000000" }])).toEqual({ a1: 90 })
  })

  it("колонку без id пропускає", () => {
    expect(fit([{ title: "abcdefgh" }], [title, note])).toEqual({ a1: 80 })
  })

  it("без полотна нічого не міняє", () => {
    expect(fit([{ title: "a" }], [title], { measureCell: undefined })).toBe(
      undefined
    )
    expect(fit([{ title: "a" }], [title], { measureTitle: undefined })).toBe(
      undefined
    )
  })
})

describe("вимір тексту", () => {
  afterEach(() => vi.restoreAllMocks())

  it("міряє шрифтом елемента", () => {
    const context = {
      font: "",
      measureText: (text: string) => ({ width: text.length }),
    }
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      context as unknown as CanvasRenderingContext2D
    )
    const cell = document.createElement("span")
    cell.style.cssText =
      "font-style: italic; font-weight: 500; font-size: 13px; font-family: serif"
    document.body.append(cell)
    expect(textMeasure(cell)?.("abc")).toBe(3)
    expect(context.font).toBe("italic 500 13px serif")
    cell.remove()
  })

  it("без контексту — немає виміру", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
    expect(textMeasure(document.body)).toBeUndefined()
  })
})
