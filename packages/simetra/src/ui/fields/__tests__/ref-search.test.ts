import type { RowView } from "simetra/data/react"
import {
  catalogIndex,
  type CatalogEntry,
  type CatalogEntryAttribute,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import {
  ORGANIZATION_ID,
  catalogEntry,
  catalogEntryAttribute,
} from "../../../model/runtime/__tests__/entries"
import {
  pickableTarget,
  refQuery,
  refRowTest,
  rowScopeOf,
  type RowScope,
} from "../ref-search"

const A = "00000000-0000-4000-8000-0000000000a1"
const B = "00000000-0000-4000-8000-0000000000b1"
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const TARGET_ID = id(301)
const REGION_KIND_ID = id(302)

// Імена навмисно різні: вид скоупу — `tenant`, поле-носій — `org`, позначка —
// `deletion_mark` (snake_case-проєкт), представлення — `label`.
const carrier = (overrides: Partial<CatalogEntryAttribute> = {}) =>
  catalogEntryAttribute({
    name: "org",
    column: "org_id",
    type: "UUID",
    maxLength: undefined,
    service: true,
    ...overrides,
  })
const target = (overrides: Partial<CatalogEntry> = {}): CatalogEntry =>
  catalogEntry({
    id: TARGET_ID,
    name: "Client",
    scopeKindName: "tenant",
    presentation: { attribute: "label" },
    tabularSections: [],
    attributes: [
      carrier(),
      catalogEntryAttribute({ name: "label", column: "label", maxLength: 10 }),
      catalogEntryAttribute({
        id: `${TARGET_ID}#deletionMark`,
        name: "deletion_mark",
        column: "deletion_mark",
        type: "Boolean",
        maxLength: undefined,
      }),
    ],
    ...overrides,
  })
const unscoped = {
  scopeKindId: undefined,
  scopeKindName: undefined,
  scopeColumn: undefined,
}
const refTo = (mark?: { crossScope: true }): CatalogEntryAttribute =>
  catalogEntryAttribute({
    name: "client",
    column: "client_id",
    type: "Ref",
    ref: { object: TARGET_ID, constraint: "task_client_id_fkey", ...mark },
  })

const plain = refTo()
const crossScope = refTo({ crossScope: true })
const same = target()
const otherKind = target({
  scopeKindId: REGION_KIND_ID,
  scopeKindName: "region",
})
const free = target(unscoped)
const root = target({ scopeColumn: "id" })
/** Вид скоупу названо, а поля на його колонці в каталозі немає. */
const noCarrier = target({
  attributes: target().attributes.filter((a) => a.name !== "org"),
})
/** Старий каталог: скоуп є, а імені його виду ще немає. */
const unnamedKind = target({ scopeKindName: undefined })

const inA: RowScope = { kind: "tenant", value: A }
const notMarked = { attribute: "deletion_mark", op: "eq", value: false }
const inScopeA = { attribute: "org", op: "eq", value: A }
const orderBy = [{ attribute: "label", direction: "asc" }]
const wide = { state: "query", where: notMarked, orderBy }
const narrow = {
  state: "query",
  where: { and: [inScopeA, notMarked] },
  orderBy,
}
const unknownScope = { state: "unknownScope" }

describe("refQuery: скоуп цілі", () => {
  it.each<
    [
      string,
      CatalogEntryAttribute,
      CatalogEntry,
      RowScope | null | undefined,
      unknown,
    ]
  >([
    // Чотири цілі: той самий вид, він же з позначкою, інший вид, без скоупу.
    ["той самий вид", plain, same, inA, narrow],
    ["той самий вид із crossScope", crossScope, same, inA, wide],
    ["інший вид", plain, otherKind, inA, wide],
    ["без скоупу", plain, free, inA, wide],
    // Скоуп рядка невідомий: звузити треба, а нічим.
    ["невідомий, той самий вид", plain, same, undefined, unknownScope],
    ["невідомий, інший вид", plain, otherKind, undefined, unknownScope],
    ["невідомий, crossScope", crossScope, same, undefined, wide],
    ["невідомий, без скоупу", plain, free, undefined, wide],
    // Рядок без скоупу виду не має: збігтися нічому.
    ["рядок без скоупу", plain, same, null, wide],
    ["носія скоупу в каталозі немає", plain, noCarrier, inA, unknownScope],
    ["імені виду в каталозі немає", plain, unnamedKind, inA, unknownScope],
    [
      "корінь того самого виду — за ключем",
      plain,
      root,
      inA,
      {
        ...narrow,
        where: { and: [{ attribute: "ref", op: "eq", value: A }, notMarked] },
      },
    ],
  ])("%s", (_, attribute, entry, rowScope, expected) => {
    expect(refQuery(attribute, entry, rowScope, "")).toStrictEqual(expected)
  })

  // Старий клієнтський каталог позначки не має: він лише звужує більше, ніж
  // треба, і ніколи не пропонує чужого там, де новий звузив би.
  it("каталог без позначки звужує більше, а не менше", () => {
    expect(refQuery(plain, same, inA, "")).toStrictEqual(narrow)
    expect(refQuery(crossScope, same, inA, "")).toStrictEqual(wide)
    expect(refQuery(plain, same, undefined, "")).toStrictEqual(unknownScope)
  })
})

describe("refQuery: текст і позначка", () => {
  it("текст — startsWith за представленням, разом із рештою умов", () => {
    expect(refQuery(plain, same, inA, "Ac")).toStrictEqual({
      state: "query",
      where: {
        and: [
          inScopeA,
          notMarked,
          { attribute: "label", op: "startsWith", value: "Ac" },
        ],
      },
      orderBy,
    })
  })

  it("ціль без реквізиту позначки: власний deletionMark його не підміняє", () => {
    const entry = target({
      ...unscoped,
      attributes: [
        target().attributes[1]!,
        catalogEntryAttribute({
          id: id(303),
          name: "deletionMark",
          type: "Boolean",
          maxLength: undefined,
        }),
      ],
    })
    expect(refQuery(plain, entry, inA, "")).toStrictEqual({
      state: "query",
      orderBy,
    })
  })

  // Сервер відмовив би такому операнду: збігу не буває, тож запиту немає.
  it.each([
    ["довший за колонку", "12345678901"],
    ["з нульовим символом", "a\u0000"],
  ])("текст %s — збігів немає", (_, text) => {
    expect(refQuery(plain, same, inA, text)).toStrictEqual({
      state: "noMatches",
    })
    // Причина «скоуп невідомий» важливіша: текст її не ховає.
    expect(refQuery(plain, same, undefined, text)).toStrictEqual(unknownScope)
  })
})

describe("refRowTest", () => {
  const values = (
    n: number,
    label: string | null,
    org = A,
    mark = false
  ): RowView => ({
    key: id(n),
    version: 1,
    values: { ref: id(n), version: 1, label, org, deletion_mark: mark },
    state: "synced",
    stale: false,
    staleFields: [],
    fields: {},
  })
  const rows: RowView[] = [
    values(1, "Acme"),
    values(2, "acorn"),
    values(3, "Beta"),
    values(4, "Acid", B),
    values(5, "Acre", A, true),
    { key: id(6), state: "hidden" },
    { key: id(7), state: "removed" },
    values(8, null),
  ]
  const offered = (
    attribute: CatalogEntryAttribute,
    text: string,
    language = "en-US"
  ) => {
    const query = refQuery(attribute, same, inA, text)
    if (query.state !== "query") throw new Error(query.state)
    return rows
      .filter(refRowTest(same, query.where, language))
      .map((row) => Number(row.key.slice(-2)))
  }

  it("лишає рядки скоупу без позначених, схованих і прибраних", () => {
    expect(offered(plain, "")).toEqual([1, 2, 3, 8])
    expect(offered(crossScope, "")).toEqual([1, 2, 3, 4, 8])
  })

  it("звужує текстом без огляду на регістр", () => {
    expect(offered(plain, "ac")).toEqual([1, 2])
    expect(offered(crossScope, "ac")).toEqual([1, 2, 4])
  })

  it("згортає регістр мовою каталогу", () => {
    const row = values(9, "Isparta")
    const byLanguage = (language: string) => {
      const query = refQuery(plain, same, inA, "isp")
      if (query.state !== "query") throw new Error(query.state)
      return refRowTest(same, query.where, language)(row)
    }
    expect(byLanguage("en-US")).toBe(true)
    // Турецька `I` згортається в `ı`, а не в `i`.
    expect(byLanguage("tr-TR")).toBe(false)
  })

  it("без умови відкидає лише рядки без значень", () => {
    expect(
      rows
        .filter(refRowTest(same, undefined, "en-US"))
        .map((row) => Number(row.key.slice(-2)))
    ).toEqual([1, 2, 3, 4, 5, 8])
  })
})

describe("rowScopeOf", () => {
  it.each<
    [
      string,
      CatalogEntry,
      Readonly<Record<string, unknown>>,
      RowScope | null | undefined,
    ]
  >([
    ["значення носія", same, { org: A }, { kind: "tenant", value: A }],
    ["об'єкт без скоупу", free, { org: A }, null],
    // Робочі значення кореня можуть нести чуже: скоуп — ключ рядка.
    ["корінь", root, { ref: B, org: B }, { kind: "tenant", value: id(1) }],
    // «Ще невідомо» — не «об'єкт без скоупу»: інакше ціль не звузилася б.
    ["значення ще немає", same, {}, undefined],
    ["значення NULL", same, { org: null }, undefined],
    ["значення порожнє", same, { org: "" }, undefined],
    ["носія в каталозі немає", noCarrier, { org: A }, undefined],
    ["імені виду в каталозі немає", unnamedKind, { org: A }, undefined],
  ])("%s", (_, entry, working, expected) => {
    expect(rowScopeOf(entry, id(1), working)).toStrictEqual(expected)
  })
})

describe("pickableTarget", () => {
  const index = (entry: CatalogEntry) => catalogIndex([entry])
  const presenting = (overrides: Partial<CatalogEntryAttribute>) =>
    target({
      attributes: [
        catalogEntryAttribute({ name: "label", column: "label", ...overrides }),
      ],
    })

  it("ціль посилання з текстовим представленням", () => {
    expect(pickableTarget(plain, index(same))).toBe(same)
  })

  it.each<[string, CatalogEntryAttribute, CatalogEntry]>([
    [
      "не посилання на об'єкт (перерахування, масив, пара)",
      { ...plain, ref: undefined },
      same,
    ],
    ["ціль поза каталогом", plain, target({ id: ORGANIZATION_ID })],
    ["ціль без представлення", plain, target({ presentation: undefined })],
    ["представлення без реквізиту", plain, target({ attributes: [] })],
    [
      "числове представлення",
      plain,
      presenting({ type: "Integer", maxLength: undefined }),
    ],
    ["ліниве представлення", plain, presenting({ load: "lazy" })],
  ])("не вибирають: %s", (_, attribute, entry) => {
    expect(pickableTarget(attribute, index(entry))).toBeUndefined()
  })
})
