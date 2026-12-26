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
import { isEditableType } from "../field"
import { searchConditions } from "../search-conditions"
import {
  foundBy,
  newTargetValues,
  pickableTarget,
  recordSearch,
  refQuery,
  refRowTest,
  rowScopeOf,
  type EditedRecord,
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
  it("текст, якого база не зберігає, — збігів немає", () => {
    const text = "a\u0000"
    expect(refQuery(plain, same, inA, text)).toStrictEqual({
      state: "noMatches",
    })
    // Причина «скоуп невідомий» важливіша: текст її не ховає.
    expect(refQuery(plain, same, undefined, text)).toStrictEqual(unknownScope)
  })
})

// Ім'я реквізиту — у стилі проєкту: код знаходить id, а не ім'я.
describe("refQuery: повний код", () => {
  const withCode = (
    code: Partial<CatalogEntryAttribute>,
    over: Partial<CatalogEntry> = {}
  ) =>
    target({
      ...unscoped,
      attributes: [
        catalogEntryAttribute({
          name: "label",
          column: "label",
          maxLength: 10,
        }),
        catalogEntryAttribute({
          id: `${TARGET_ID}#code`,
          ...{ name: "item_code", column: "item_code", ...code },
        }),
      ],
      search: { fields: ["label", "item_code"], mode: "contains" },
      ...over,
    })
  const text = withCode({ type: "String", maxLength: 5 })
  const document = (presentation: string) =>
    target({
      ...unscoped,
      attributes: [
        catalogEntryAttribute({
          name: "label",
          column: "label",
          maxLength: 10,
        }),
        catalogEntryAttribute({
          id: `${TARGET_ID}#number`,
          ...{ name: "doc_number", column: "doc_number", maxLength: 11 },
        }),
      ],
      presentation: { attribute: presentation },
      search: { fields: ["label", "doc_number"], mode: "contains" },
    })
  const starts = (value: string, attribute = "label") => ({
    ...{ attribute, op: "startsWith", value },
  })
  const code = (op: "eq" | "in", value: unknown) => ({
    ...{ attribute: "item_code", op, value },
  })

  it.each<[string, CatalogEntry, string, object]>([
    [
      "артикул — як набрано",
      text,
      "A-7",
      { or: [starts("A-7"), code("eq", "A-7")] },
    ],
    [
      "малими — ще й великими",
      text,
      "a-7",
      { or: [starts("a-7"), code("in", ["a-7", "A-7"])] },
    ],
    [
      "цифри — ще й з нулями до довжини коду",
      text,
      "12",
      { or: [starts("12"), code("in", ["12", "00012"])] },
    ],
    [
      "повний код — раз",
      text,
      "00012",
      { or: [starts("00012"), code("eq", "00012")] },
    ],
    [
      "код сам є представленням",
      { ...text, presentation: { attribute: "item_code" } },
      "12",
      { or: [starts("12", "item_code"), code("eq", "00012")] },
    ],
    [
      "числовий код",
      withCode({ type: "Integer", maxLength: undefined }),
      "12",
      { or: [starts("12"), code("eq", 12)] },
    ],
    [
      "числовий код літер не має",
      withCode({ type: "Integer", maxLength: undefined }),
      "A-7",
      starts("A-7"),
    ],
    // Рівності за номером індекс не має: лише два початки.
    [
      "короткий номер документа",
      document("doc_number"),
      "123",
      {
        or: [starts("123", "doc_number"), starts("00000000123", "doc_number")],
      },
    ],
    [
      "повний номер — раз",
      document("doc_number"),
      "00000000123",
      starts("00000000123", "doc_number"),
    ],
    [
      "текст у номері",
      document("doc_number"),
      "ab",
      starts("ab", "doc_number"),
    ],
    [
      "документ, названий іншим полем: за номером не шукають",
      document("label"),
      "123",
      starts("123"),
    ],
    // Поля пошуку оголошує застосунок: код поза ними не шукають.
    [
      "код поза полями пошуку",
      { ...text, search: { fields: ["label"], mode: "contains" } },
      "12",
      starts("12"),
    ],
  ])("%s", (_, entry, typed, where) => {
    expect(refQuery(plain, entry, null, typed)).toMatchObject({ where })
  })
})

describe("збіг за будь-якою частиною", () => {
  const text = (name: string, logical?: string) =>
    catalogEntryAttribute({
      ...(logical === undefined ? {} : { id: `${TARGET_ID}#${logical}` }),
      ...{ name, column: name, maxLength: 30 },
    })
  const client = (over: Partial<CatalogEntry> = {}) =>
    target({
      ...unscoped,
      attributes: [text("label"), text("item_code", "code"), text("tax_id")],
      search: { fields: ["label", "item_code", "tax_id"], mode: "contains" },
      ...over,
    })
  const columns = client().attributes.map((attribute) => ({
    ...{ name: attribute.name, attribute },
  }))
  const byStart = client({
    search: { fields: ["label", "tax_id"], mode: "startsWith" },
  })

  it.each([
    ["contains", client()],
    ["startsWith", byStart],
  ])("%s: умова та сама, що в списку, в полі й у палітрі", (_, entry) => {
    const own = searchConditions("тов 12", entry.search!, columns, "ref")
    const rest = own.length === 1 ? own[0] : { and: own }
    expect(refQuery(plain, entry, null, "тов 12")).toMatchObject({ rest })
    expect(recordSearch(entry, undefined, "тов 12")).toMatchObject({ rest })
  })

  // Одна гілка `ILIKE` в «або» забрала б індекс у всього першого читання.
  it("перше читання умови `contains` не має", () => {
    const query = refQuery(plain, client(), null, "123")
    expect(JSON.stringify(query)).toContain('"contains"')
    expect(
      JSON.stringify(query.state === "query" && query.where)
    ).not.toContain('"contains"')
  })

  // Скан у першому читанні пішов би повз чергу сканів, і від першого знака.
  it.each([
    ["один знак", "4", false],
    ["частина", "40", true],
    ["завеликий текст", words(70), false],
  ])("назва не є полем пошуку, %s: скан лише другим", (_, typed, scans) => {
    const entry = client({
      search: { fields: ["tax_id"], mode: "contains" },
    })
    const query = refQuery(plain, entry, null, typed)
    expect(query).toMatchObject({
      where: { attribute: "ref", op: "isNull" },
      ...(scans ? {} : { isPart: true }),
    })
    expect("rest" in query).toBe(scans)
  })
  function words(count: number) {
    return Array.from({ length: count }, (_, i) => `w${i}`).join(" ")
  }

  it("об'єкт без `search` — за початком назви, одним читанням", () => {
    const query = refQuery(plain, client({ search: undefined }), null, "Ac")
    expect(query).toStrictEqual({
      state: "query",
      where: { attribute: "label", op: "startsWith", value: "Ac" },
      orderBy,
    })
  })

  const row = (values: Record<string, unknown>): RowView => ({
    ...{ key: id(1), version: 1, state: "synced", stale: false },
    ...{ staleFields: [], fields: {} },
    values,
  })
  const acme = {
    ...{ label: 'ТОВ "Компанія"', item_code: "00012", tax_id: "40012345" },
  }
  it.each<[string, CatalogEntry, string, Record<string, unknown>, string[]]>([
    ["назва каже сама", client(), "компанія", acme, []],
    ["інше поле", client(), "4001", acme, ["tax_id 40012345"]],
    ["слова в різних полях", client(), "тов 345", acme, ["tax_id 40012345"]],
    ["код без нулів", byStartWithCode(), "12", acme, ["item_code 00012"]],
    ["значення немає", client(), "4001", { label: "ТОВ" }, []],
  ])("напис поля збігу: %s", (_, entry, typed, values, said) => {
    expect(
      foundBy(
        entry,
        typed
      )(row(values)).map(({ attribute, value }) => `${attribute.name} ${value}`)
    ).toEqual(said)
  })

  function byStartWithCode() {
    const attributes = client().attributes.map((one) =>
      one.name === "item_code" ? { ...one, maxLength: 5 } : one
    )
    return client({
      attributes,
      search: { fields: ["label", "item_code"], mode: "startsWith" },
    })
  }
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
    entry = same,
    rowScope: RowScope = inA
  ) =>
    rows
      .filter(refRowTest(attribute, entry, rowScope))
      .map((row) => Number(row.key.slice(-2)))

  // Тексту суддя не судить: «Beta» під будь-яким набраним лишається, доки
  // сервер не відповів на новий запит.
  it("лишає рядки скоупу без позначених, схованих і прибраних", () => {
    expect(offered(plain)).toEqual([1, 2, 3, 8])
    expect(offered(crossScope)).toEqual([1, 2, 3, 4, 8])
  })

  it("без скоупу й реквізиту позначки відкидає лише рядки без значень", () => {
    const entry = target({
      ...unscoped,
      attributes: [target().attributes[1]!],
    })
    expect(offered(plain, entry)).toEqual([1, 2, 3, 4, 5, 8])
  })

  it("невідомий скоуп, яким треба звузити, не пропонує нічого", () => {
    expect(rows.filter(refRowTest(plain, same, undefined))).toEqual([])
  })
})

// Запит і суддя рядка — разом: шкода однакова, розійдеться котрийсь із них.
describe("запис, який правлять: choice і групи", () => {
  const label = target().attributes[1]!
  const owner = catalogEntryAttribute({
    ...{ id: `${TARGET_ID}#owner`, name: "owner", type: "Ref" },
  })
  const parent: CatalogEntryAttribute = {
    ...plain,
    ...{ id: `${TARGET_ID}#parent`, name: "parent_item" },
  }
  const isFolder = catalogEntryAttribute({
    ...{ id: `${TARGET_ID}#isFolder`, name: "is_folder", type: "Boolean" },
  })
  const ofTarget = (...attributes: CatalogEntryAttribute[]) =>
    target({ ...unscoped, attributes: [label, owner, ...attributes] })
  const flat = ofTarget()
  const folders = ofTarget(parent, isFolder)
  const items = ofTarget(parent)

  const own = { ...plain, choice: [{ attribute: "owner", from: "client" }] }
  const byHeader = {
    ...plain,
    choice: [{ attribute: "owner", from: "client", header: true as const }],
  }
  const ofA = { attribute: "owner", op: "eq", value: A }
  const ofB = { attribute: "owner", op: "eq", value: B }
  const folder = (value: boolean) => ({
    ...{ attribute: "is_folder", op: "eq", value },
  })
  const notSelf = { attribute: "ref", op: "ne", value: id(3) }

  it("новий запис цілі дістає рівності умов і назву; «не сам запис» — ні", () => {
    const record = { key: id(3), values: { client: A } }
    expect(newTargetValues(own, folders, null, record, "New")).toEqual({
      ...{ owner: A, is_folder: false, label: "New" },
    })
    expect(newTargetValues(parent, folders, null, record, "")).toEqual({
      is_folder: true,
    })
    expect(newTargetValues(plain, same, inA, record, "New")).toEqual({
      ...{ org: A, deletion_mark: false, label: "New" },
    })
  })

  // 1 і 2 — елементи клієнтів A і B, 3 і 4 — групи.
  const rows = [1, 2, 3, 4].map((n): RowView => ({
    ...{ key: id(n), version: 1, state: "synced", stale: false },
    ...{ staleFields: [], fields: {} },
    values: {
      ...{ ref: id(n), version: 1, label: `L${n}` },
      ...{ owner: n % 2 === 1 ? A : B, is_folder: n > 2 },
    },
  }))

  it.each<
    [
      string,
      CatalogEntryAttribute,
      CatalogEntry,
      EditedRecord | undefined,
      object[],
      number[],
    ]
  >([
    ["своє поле", own, flat, { values: { client: A } }, [ofA], [1, 3]],
    [
      "поля немає серед прочитаних",
      own,
      flat,
      { values: {} },
      [],
      [1, 2, 3, 4],
    ],
    ["null", own, flat, { values: { client: null } }, [], [1, 2, 3, 4]],
    ["порожній рядок", own, flat, { values: { client: "" } }, [], [1, 2, 3, 4]],
    // Власний ключ із `undefined` — `isUnknownValue`.
    [
      "невідоме значення",
      own,
      flat,
      { values: { client: undefined } },
      [],
      [1, 2, 3, 4],
    ],
    ["запису немає", own, flat, undefined, [], [1, 2, 3, 4]],
    [
      "рядок перед шапкою",
      own,
      flat,
      { values: { client: B }, header: { client: A } },
      [ofB],
      [2, 4],
    ],
    [
      "порожнє в рядку шапка не заступає",
      own,
      flat,
      { values: { client: null }, header: { client: A } },
      [],
      [1, 2, 3, 4],
    ],
    [
      "поле шапки",
      byHeader,
      flat,
      { values: { client: B }, header: { client: A } },
      [ofA],
      [1, 3],
    ],
    [
      "посилання груп не пропонує",
      own,
      folders,
      { values: { client: A } },
      [ofA, folder(false)],
      [1],
    ],
    [
      "батько — лише група, і не сам запис",
      parent,
      folders,
      { key: id(3), values: {} },
      [folder(true), notSelf],
      [4],
    ],
    [
      "батько нового запису",
      parent,
      folders,
      { values: {} },
      [folder(true)],
      [3, 4],
    ],
    [
      "батько без груп — елементи, без самого запису",
      parent,
      items,
      { key: id(3), values: {} },
      [notSelf],
      [1, 2, 4],
    ],
    // Батька впізнають за id: власний реквізит з такою назвою — звичайний.
    [
      "власний реквізит із назвою батька",
      { ...plain, name: "parent_item" },
      folders,
      { key: id(1), values: {} },
      [folder(false)],
      [1, 2],
    ],
    // Відбір списку має право назвати будь-який рядок.
    ["групи у відборі списку", plain, folders, undefined, [], [1, 2, 3, 4]],
    ["батько у відборі списку", parent, folders, undefined, [], [1, 2, 3, 4]],
  ])("%s", (_, attribute, entry, record, conditions, offered) => {
    const query = refQuery(attribute, entry, undefined, "", record)
    expect(query).toStrictEqual({
      state: "query",
      // Порядок індексу виду: без групи попереду база сортувала б весь скоуп.
      orderBy:
        entry === folders
          ? [{ attribute: "is_folder", direction: "desc" }, ...orderBy]
          : orderBy,
      ...(conditions.length === 0
        ? {}
        : {
            where:
              conditions.length === 1 ? conditions[0] : { and: conditions },
          }),
    })
    const test = refRowTest(attribute, entry, undefined, record)
    expect(rows.filter(test).map((row) => Number(row.key.slice(-2)))).toEqual(
      offered
    )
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

  // Одна відповідь «чи є редактор»: її бере картка й клітинка табличної частини.
  it("редактор посилання — лише коли його ціль вибирають", () => {
    expect(isEditableType(plain, index(same))).toBe(true)
    const unshown = index(target({ presentation: undefined }))
    expect(isEditableType(plain, unshown)).toBe(false)
  })
})
