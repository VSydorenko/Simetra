import { describe, expect, it } from "vitest"
import {
  decodeRow,
  type CatalogEntry,
  type CatalogEntryAttribute,
  type CatalogEntrySection,
} from "simetra/model"
import { isUnknownValue } from "simetra/data"
import { compareLines, linesUntouched, losesUnknown, type Line } from "../lines"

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

const STATES = [
  { name: "open", label: "o" },
  { name: "closed", label: "c" },
]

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
    attr("status", "Ref", { enumValues: STATES }),
    attr("states", "Ref", { enumValues: STATES, array: true }),
    attr("subject", "Ref", {
      pair: {
        typeColumn: "subject_type",
        targets: [
          { object: { kind: "Catalog", name: "Project" }, label: "project" },
        ],
      },
    }),
  ],
}

const A = "aaaaaaaa-0000-4000-8000-000000000001"
const B = "bbbbbbbb-0000-4000-8000-000000000002"
const C = "cccccccc-0000-4000-8000-000000000003"
const ITEM = "dddddddd-0000-4000-8000-000000000004"
const OTHER = "eeeeeeee-0000-4000-8000-000000000005"

/** Рядок з усіма полями запису: таким його дає читання ТЧ. */
const line = (rowId: string, values: Line = {}): Line => ({
  rowId,
  item: ITEM,
  quantity: "10",
  note: "n",
  constructor: null,
  status: null,
  states: null,
  subject: null,
  ...values,
})

const without = (from: Line, name: string): Line =>
  Object.fromEntries(Object.entries(from).filter(([key]) => key !== name))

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

  it.each<[string, Line]>([
    ["відсутні в уведеному", { rowId: A }],
    ["undefined в уведеному", { rowId: A, note: undefined, status: undefined }],
  ])("%s проти null сервера", (_, entered) => {
    const server = line(A, { item: null, quantity: null, note: null })
    expect(compare([entered], [server])).toEqual(SAME)
  })
})

/** Рядок ТЧ, як його віддає справжній декодер рядка картки. */
const decoded = (wire: Record<string, unknown>): Line => {
  const entry = {
    key: "id",
    keyName: "ref",
    versionColumn: "version",
    versionName: "version",
    attributes: [],
    tabularSections: [SECTION],
  } as unknown as CatalogEntry
  const raw = {
    id: A,
    item: ITEM,
    quantity: "10.0000",
    note: "n",
    constructor: null,
    status: null,
    states: null,
    subject_type: null,
    subject: null,
    ...wire,
  }
  const row = decodeRow(entry, { tabularSections: { [SECTION.id]: [raw] } })
  return (row.tabularSections as Record<string, Line[]>)[SECTION.name]![0]!
}

// Декодер дає `undefined` значенню, якого каталог клієнта не знає: видати його за
// `null` — мовчки затерти чужу зміну.
describe("compareLines: невідоме значення серверного рядка", () => {
  const unknown = (name: string, entered: unknown) => ({
    fields: [{ name, entered, serverUnknown: true }],
  })

  it("справжній NULL — не невідоме", () => {
    expect(compare([line(A)], [decoded({})])).toEqual(SAME)
    expect(compare([{ ...line(A), status: undefined }], [decoded({})])).toEqual(
      SAME
    )
  })

  it.each<[string, string, Record<string, unknown>, unknown]>([
    ["нова мітка перерахування", "status", { status: "archived" }, "open"],
    [
      "масив із новою міткою",
      "states",
      { states: ["o", "archived"] },
      ["open"],
    ],
    [
      "новий тип пари",
      "subject",
      { subject_type: "region", subject: ITEM },
      { type: "Catalog.Project", id: ITEM },
    ],
  ])("%s — різне за будь-якого введеного", (_, name, wire, value) => {
    const server = decoded(wire)
    expect(isUnknownValue(server, name)).toBe(true)
    const cases: [Line, unknown][] = [
      [line(A), null],
      [without(line(A), name), null],
      [line(A, { [name]: value }), value],
    ]
    for (const [entered, shown] of cases) {
      const got = compare([entered], [server])
      expect(got).toMatchObject({ equal: false, reordered: false })
      expect(got.changed).toStrictEqual([
        { entered, server, ...unknown(name, shown) },
      ])
    }
  })

  it("undefined власним полем серверного рядка — теж невідоме", () => {
    const server = line(A, { note: undefined })
    const entered = line(A, { note: null })
    expect(compare([entered], [server]).changed).toStrictEqual([
      { entered, server, ...unknown("note", null) },
    ])
  })

  it("поле з іменем із прототипу без власного значення — невідоме", () => {
    const server = without(line(A), "constructor")
    expect(compare([line(A)], [server]).changed).toStrictEqual([
      { entered: line(A), server, ...unknown("constructor", null) },
    ])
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
    ["status", "open", "closed"],
    ["states", ["open"], ["closed"]],
    ["subject", { type: "Catalog.Project", id: ITEM }, null],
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

  it("відсутнє введене поле проти значення показано як null", () => {
    const entered = without(line(A), "note")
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

describe("чи змінив рядки хтось інший: база правки проти сервера", () => {
  const unknown = without(line(A), "status")

  it.each<[string, readonly Line[], readonly Line[], boolean]>([
    ["ті самі рядки", [line(A), line(B)], [line(A), line(B)], true],
    ["порожня ТЧ", [], [], true],
    ["змінено клітинку", [line(A)], [line(A, { note: "x" })], false],
    ["додано рядок", [line(A)], [line(A), line(B)], false],
    ["видалено рядок", [line(A), line(B)], [line(A)], false],
    ["інший порядок", [line(A), line(B)], [line(B), line(A)], false],
    // Чи змінилось невідоме, сказати не можна: «рівні» затерло б чуже мовчки.
    ["невідоме в базі, порожнє на сервері", [unknown], [line(A)], false],
    ["порожнє в базі, невідоме на сервері", [line(A)], [unknown], false],
    ["невідоме з обох боків", [unknown], [unknown], false],
  ])("%s", (_, base, server, expected) => {
    expect(linesUntouched(SECTION, base, server)).toBe(expected)
  })
})

describe("чи загубить збереження моїх рядків невідоме значення", () => {
  const unknown = without(line(A), "status")

  it.each<[string, readonly Line[], readonly Line[], readonly Line[], boolean]>(
    [
      ["усе відоме", [line(A)], [line(A, { note: "x" })], [line(A)], false],
      [
        "моє значення лягло б на невідоме",
        [line(A)],
        [unknown],
        [line(A)],
        true,
      ],
      // Непослане поле сервер лишає як було.
      [
        "мій рядок невідомого теж не несе",
        [{ ...unknown, note: "x" }],
        [unknown],
        [unknown],
        false,
      ],
      [
        "видалений іншим рядок вернувся б без нього",
        [unknown],
        [],
        [unknown],
        true,
      ],
      ["новий рядок із пропуском — порожнє", [unknown], [], [], false],
    ]
  )("%s", (_, entered, server, base, expected) => {
    expect(losesUnknown(SECTION, compare(entered, server), base)).toBe(expected)
  })
})
