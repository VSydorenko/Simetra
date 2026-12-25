import { describe, expect, it } from "vitest"
import type { CatalogEntryAttribute, CatalogEntrySection } from "simetra/model"
import { compareLines, type Line } from "../lines"

const attr = (
  name: string,
  type: CatalogEntryAttribute["type"],
  extra: Partial<CatalogEntryAttribute> = {}
): CatalogEntryAttribute => ({
  name,
  column: name,
  type,
  required: false,
  insert: true,
  update: true,
  ...extra,
})

const SECTION: CatalogEntrySection = {
  id: "00000000-0000-4000-8000-000000000301",
  name: "Goods",
  table: { schema: "app", name: "goods" },
  key: "id",
  keyName: "rowId",
  parent: "parent_id",
  parentName: "parent",
  lineNumber: "line_number",
  lineNumberName: "lineNumber",
  parentConstraint: "goods_parent_fk",
  attributes: [
    attr("item", "Ref"),
    attr("quantity", "Numeric", { precision: 15, scale: 4 }),
    attr("note", "Text"),
    // Серверне поле рядка: клієнт його не пише.
    attr("total", "Numeric", { precision: 15, scale: 2, insert: false }),
    // Ім'я, яке є і в прототипі кожного об'єкта.
    attr("constructor", "Text"),
  ],
}

const A = "aaaaaaaa-0000-4000-8000-000000000001"
const B = "bbbbbbbb-0000-4000-8000-000000000002"
const C = "cccccccc-0000-4000-8000-000000000003"
const ITEM = "dddddddd-0000-4000-8000-000000000004"
const OTHER = "eeeeeeee-0000-4000-8000-000000000005"

const line = (rowId: string, values: Line = {}): Line => ({
  rowId,
  item: ITEM,
  quantity: "10",
  note: "n",
  ...values,
})

const compare = (
  entered: readonly Line[] | undefined,
  server: readonly Line[] | undefined
) => compareLines(SECTION, entered, server)

const SAME = {
  equal: true,
  enteredOnly: [],
  serverOnly: [],
  changed: [],
  reordered: false,
}

describe("compareLines: рівні", () => {
  it.each<[string, readonly Line[] | undefined, readonly Line[] | undefined]>([
    ["ті самі рядки", [line(A), line(B)], [line(A), line(B)]],
    ["обидві порожні", [], []],
    ["порожня проти відсутньої", [], undefined],
    ["обидві відсутні", undefined, undefined],
    ["відсутнє поле й null", [{ rowId: A }], [{ rowId: A, note: null }]],
    [
      "undefined і null",
      [line(A, { note: undefined })],
      [line(A, { note: null })],
    ],
    ["значення після кодека", [line(A)], [line(A, { quantity: "10.0000" })]],
    ["ключ без регістру", [line(A)], [line(A.toUpperCase())]],
    [
      "серверні поля не порівнюються",
      [line(A)],
      [line(A, { lineNumber: 7, parent: B, total: "5.00" })],
    ],
  ])("%s", (_, a, b) => {
    expect(compare(a, b)).toEqual(SAME)
    expect(compare(b, a)).toEqual(SAME)
  })
})

describe("compareLines: різні", () => {
  it("рядок лише введений і лише серверний", () => {
    expect(compare([line(A), line(B)], [line(A), line(C)])).toEqual({
      ...SAME,
      equal: false,
      enteredOnly: [line(B)],
      serverOnly: [line(C)],
    })
  })

  it("усі рядки проти відсутньої ТЧ", () => {
    expect(compare([line(A)], undefined)).toEqual({
      ...SAME,
      equal: false,
      enteredOnly: [line(A)],
    })
    expect(compare(undefined, [line(A)])).toEqual({
      ...SAME,
      equal: false,
      serverOnly: [line(A)],
    })
  })

  it.each<[string, unknown, unknown]>([
    ["item", ITEM, OTHER],
    ["quantity", "10", "10.0001"],
    ["note", "n", "N"],
    ["constructor", "x", null],
  ])("змінений реквізит %s — ім'я й обидва значення", (name, mine, theirs) => {
    const entered = line(A, { [name]: mine })
    const server = line(A, { [name]: theirs })
    expect(compare([entered, line(B)], [server, line(B)])).toEqual({
      ...SAME,
      equal: false,
      changed: [
        { entered, server, fields: [{ name, entered: mine, server: theirs }] },
      ],
    })
  })

  it("відсутнє поле проти значення показано як null", () => {
    const entered = { rowId: A, item: ITEM, quantity: "10" }
    expect(compare([entered], [line(A)]).changed).toEqual([
      {
        entered,
        server: line(A),
        fields: [{ name: "note", entered: null, server: "n" }],
      },
    ])
  })

  it("значення, яке кодек не приймає, — різне, навіть однакове", () => {
    const broken = line(A, { quantity: "x" })
    expect(compare([broken], [broken])).toMatchObject({
      equal: false,
      changed: [{ fields: [{ name: "quantity" }] }],
    })
  })

  it("інший порядок тих самих рядків", () => {
    expect(compare([line(A), line(B)], [line(B), line(A)])).toEqual({
      ...SAME,
      equal: false,
      reordered: true,
    })
  })

  it("вставлений посередині рядок порядку спільних не змінює", () => {
    const got = compare([line(A), line(C), line(B)], [line(A), line(B)])
    expect(got).toEqual({ ...SAME, equal: false, enteredOnly: [line(C)] })
  })

  it("порядок спільних рядків поряд із доданим", () => {
    const got = compare([line(B), line(C), line(A)], [line(A), line(B)])
    expect(got).toMatchObject({ reordered: true, enteredOnly: [line(C)] })
  })
})

// Рядок, якого не можна назвати ключем, не зіставлено: його видно з обох боків.
describe("compareLines: сумнів щодо ключа — різні", () => {
  const twice = [line(A), line(A), line(B)]
  const keyless: Line = { item: ITEM }
  const badKey = line("a")

  it.each<
    [string, readonly Line[], readonly Line[], readonly Line[], readonly Line[]]
  >([
    [
      "повтор з обох боків",
      twice,
      twice,
      [line(A), line(A)],
      [line(A), line(A)],
    ],
    [
      "повтор у введених",
      twice,
      [line(A), line(B)],
      [line(A), line(A)],
      [line(A)],
    ],
    [
      "повтор у серверних",
      [line(A), line(B)],
      twice,
      [line(A)],
      [line(A), line(A)],
    ],
    [
      "повтор іншим регістром",
      [line(A), line(A.toUpperCase())],
      [line(A)],
      [line(A), line(A.toUpperCase())],
      [line(A)],
    ],
    ["без ключа", [keyless], [keyless], [keyless], [keyless]],
    ["ключ не UUID", [badKey], [badKey], [badKey], [badKey]],
  ])("%s", (_, a, b, enteredOnly, serverOnly) => {
    expect(compare(a, b)).toEqual({
      ...SAME,
      equal: false,
      enteredOnly,
      serverOnly,
    })
  })
})
