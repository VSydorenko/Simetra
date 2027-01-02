import {
  catalogIndex,
  dataRequestSchema,
  operationFromWire,
  runtimeCatalogSchema,
  wireReadPartSchema,
  type WireReadPart,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import { checkCompatibility } from "../compatibility"
import { ID, link, orgMember, organization, region, sample } from "./fixtures"
import {
  REGISTER_ID,
  registerCatalog,
  RATES_ID,
  PRICES_ID,
  prices,
  recordsCatalog,
  writeCatalog,
} from "./register-fixtures"

const catalog = runtimeCatalogSchema.parse({
  format: 1,
  sortLanguage: "en-US",
  timezone: "UTC",
  platformVersion: "0.0.0-test",
  scopeKinds: false,
  snapshotHash: "hash-1",
  objects: [sample, region, link, organization, orgMember],
})

const index = catalogIndex(catalog.objects)

const UNKNOWN = "00000000-0000-4000-8000-0000000000ee"
const SECTION = sample.tabularSections[0]!.id
const LINE = { id: ID, qty_col: 1 }
const KERNELS = {
  [sample.id]: sample.kernelHash,
  [organization.id]: organization.kernelHash,
  [link.id]: link.kernelHash,
}

// Вхід — через схему конверта, як в обробнику: звірка бачить розібраний запит.
const request = (body: unknown) =>
  dataRequestSchema.parse({ subject: "user-1", request: body })
    .request as Checked

const run = (operation: object, kernels: object | null = KERNELS) =>
  request({ type: "run", operation, ...(kernels === null ? {} : { kernels }) })
const create = (fields: object = {}, object = sample.id) =>
  run({ action: "create", object, ...fields })
const update = (fields: object = {}, object = sample.id) =>
  run({ action: "update", object, id: ID, expectedVersion: 1, ...fields })
// Частину читання конверт бере будь-якою; звірка бачить її після схеми частини.
const part = (body: unknown): WireReadPart => wireReadPartSchema.parse(body)
type Checked = Parameters<typeof checkCompatibility>[1]
const read = (query: object) =>
  part({ type: "query", query: { object: sample.id, limit: 10, ...query } })
const groups = (query: object) =>
  part({ type: "query", query: { object: sample.id, groupBy: [], ...query } })
const lines = (query: object) => read({ tabularSection: SECTION, ...query })

const staleOf = (object: string) => ({ code: "command.stale-client", object })

// Ворожі фізичні імена: поза каталогом, з лапками, крапкою, `;`, системна.
const HOSTILE = ["nope", '"code_col"', "public.code_col", "code_col;", "ctid"]

describe("checkCompatibility: run", () => {
  it.each<[string, Checked]>([
    ["create з колонками вставки", create({ values: { code_col: "a" } })],
    [
      "create з парою",
      create({ values: { subject_col: ID, subject_type: "project" } }),
    ],
    ["update з колонками зміни", update({ values: { code_col: "a" } })],
    [
      "update: база CAS за колонками зміни",
      update({ values: { code_col: "b" }, expectedValues: { code_col: "a" } }),
    ],
    [
      "update: рядок ТЧ — за переліком вставки (колонка лише вставки)",
      update({
        tabularSections: { [SECTION]: [{ ...LINE, firstOnly_col: "x" }] },
      }),
    ],
    [
      "markDeletion",
      run({
        action: "markDeletion",
        object: sample.id,
        id: ID,
        expectedVersion: 1,
        mark: true,
      }),
    ],
    [
      "delete",
      run({ action: "delete", object: sample.id, id: ID, expectedVersion: 1 }),
    ],
    [
      "creatorMember — за вставкою довідника членства",
      create(
        { values: { code: "a" }, creatorMember: { title: "Owner" } },
        organization.id
      ),
    ],
    [
      "пакет сумісних операцій",
      request({
        type: "run",
        batch: [
          { action: "create", object: sample.id, values: { code_col: "a" } },
          { action: "delete", object: link.id, id: ID, expectedVersion: 1 },
        ],
        kernels: KERNELS,
      }),
    ],
  ])("%s — сумісно", (_, body) => {
    expect(checkCompatibility(index, body)).toBeUndefined()
  })

  it.each<[string, Checked, string]>([
    ["невідомий UUID об'єкта", create({}, UNKNOWN), UNKNOWN],
    [
      "kernels відсутні",
      run({ action: "create", object: sample.id }, null),
      sample.id,
    ],
    [
      "хеш ядра іншого об'єкта",
      run(
        { action: "create", object: sample.id },
        { [link.id]: link.kernelHash }
      ),
      sample.id,
    ],
    [
      "інший хеш ядра",
      run(
        { action: "create", object: sample.id },
        { [sample.id]: "f".repeat(64) }
      ),
      sample.id,
    ],
    [
      "create: колонка поза вставкою",
      create({ values: { computed_col: 1 } }),
      sample.id,
    ],
    [
      "update: колонка лише вставки",
      update({ values: { frozen_col: "a" } }),
      sample.id,
    ],
    ["update: ключ шапки у values", update({ values: { id: ID } }), sample.id],
    // База — ті самі колонки зміни, що й `values`: інакше звірка пропустила б
    // колонку, яку мапінг назве `unknown`.
    [
      "update: база CAS з колонкою лише вставки",
      update({
        values: { code_col: "b" },
        expectedValues: { frozen_col: "a" },
      }),
      sample.id,
    ],
    [
      "update: база CAS з ключем шапки",
      update({ values: { code_col: "b" }, expectedValues: { id: ID } }),
      sample.id,
    ],
    ...HOSTILE.map((name): [string, Checked, string] => [
      `база CAS: вороже ім'я ${name}`,
      update({ values: { code_col: "b" }, expectedValues: { [name]: 1 } }),
      sample.id,
    ]),
    ...HOSTILE.map((name): [string, Checked, string] => [
      `шапка: вороже ім'я ${name}`,
      create({ values: { [name]: 1 } }),
      sample.id,
    ]),
    [
      "невідомий id ТЧ",
      update({ tabularSections: { [UNKNOWN]: [LINE] } }),
      sample.id,
    ],
    [
      "рядок ТЧ: колонка поза вставкою",
      update({
        tabularSections: { [SECTION]: [{ ...LINE, copy_id_col: "x" }] },
      }),
      sample.id,
    ],
    [
      "рядок ТЧ: колонка власника",
      create({ tabularSections: { [SECTION]: [{ ...LINE, parent_id: ID }] } }),
      sample.id,
    ],
    ...HOSTILE.map((name): [string, Checked, string] => [
      `рядок ТЧ: вороже ім'я ${name}`,
      update({ tabularSections: { [SECTION]: [{ ...LINE, [name]: 1 }] } }),
      sample.id,
    ]),
    [
      "creatorMember: колонка поза вставкою членства",
      create({ creatorMember: { ctid: 1 } }, organization.id),
      organization.id,
    ],
    [
      "creatorMember: колонка шапки кореня, а не членства",
      create({ creatorMember: { code: "a" } }, organization.id),
      organization.id,
    ],
    [
      "пакет: одна несумісна операція — відмова цілком",
      request({
        type: "run",
        batch: [
          { action: "create", object: sample.id, values: { code_col: "a" } },
          { action: "delete", object: link.id, id: ID, expectedVersion: 1 },
          { action: "create", object: sample.id, values: { ctid: 1 } },
        ],
        kernels: KERNELS,
      }),
      sample.id,
    ],
    [
      "пакет: невідомий об'єкт другої операції",
      request({
        type: "run",
        batch: [
          { action: "create", object: sample.id },
          { action: "delete", object: UNKNOWN, id: ID, expectedVersion: 1 },
        ],
        kernels: KERNELS,
      }),
      UNKNOWN,
    ],
  ])("%s — stale-client", (_, body, object) => {
    expect(checkCompatibility(index, body)).toStrictEqual(staleOf(object))
  })
})

describe("checkCompatibility: values.__proto__", () => {
  // `z.record` Zod викидає `__proto__` під час розбору: звірка й мапінг
  // однаково його не бачать — ключ ігнорується розбором, а не відхиляється.
  const raw = (values: string) =>
    JSON.parse(
      `{"type":"run","kernels":${JSON.stringify(KERNELS)},"operation":` +
        `{"action":"create","object":"${sample.id}","values":${values}}}`
    ) as unknown

  it("__proto__ ігнорується розбором і в звірці, і в мапінгу", () => {
    const body = request(raw('{"__proto__":{"ctid":1},"code_col":"a"}'))
    expect(checkCompatibility(index, body)).toBeUndefined()
    if (body.type !== "run" || body.operation === undefined) throw new Error()
    const mapped = operationFromWire(index, body.operation)
    expect(mapped).toStrictEqual({
      ok: true,
      value: expect.objectContaining({ values: { code: "a" } }) as unknown,
    })
  })

  it("constructor розбір лишає — stale-client, як інша невідома колонка", () => {
    const body = request(raw('{"constructor":1}'))
    expect(checkCompatibility(index, body)).toStrictEqual(staleOf(sample.id))
  })
})

describe("checkCompatibility: a read part", () => {
  it.each<[string, Checked]>([
    [
      "in за ключем і за версією",
      read({
        where: {
          and: [
            { attribute: "id", op: "in", value: [ID] },
            { attribute: "version", op: "in", value: ["1"] },
          ],
        },
      }),
    ],
    [
      "фільтр за парою — її column",
      read({
        where: {
          attribute: "subject_col",
          op: "eq",
          value: { type: "project", id: ID },
        },
      }),
    ],
    [
      "сортування за реквізитом",
      read({ orderBy: [{ attribute: "code_col", direction: "asc" }] }),
    ],
    [
      "фільтр за лінивою колонкою — далі command.invalid, не звірка",
      part({
        type: "query",
        query: {
          object: link.id,
          limit: 10,
          where: { attribute: "archive_id", op: "isNull" },
        },
      }),
    ],
    [
      "include",
      part({
        type: "query",
        query: { object: link.id, limit: 10, include: ["region_id"] },
      }),
    ],
    [
      "картка з ТЧ за id",
      part({
        type: "query",
        query: { object: sample.id, id: ID, tabularSections: [SECTION] },
      }),
    ],
    [
      "картка з усіма ТЧ",
      part({
        type: "query",
        query: { object: sample.id, id: ID, tabularSections: true },
      }),
    ],
    [
      "сторінка ТЧ за власником і номером",
      lines({
        where: { attribute: "parent_id", op: "eq", value: ID },
        orderBy: [{ attribute: "line_number", direction: "asc" }],
      }),
    ],
    [
      "ТЧ власника",
      part({
        type: "query",
        query: { object: sample.id, tabularSection: SECTION, owner: ID },
      }),
    ],
    [
      "лічильник",
      part({ type: "query", query: { object: sample.id, count: true } }),
    ],
    [
      "список з known — ключі known звірка не дивиться",
      read({ known: { epoch: "a".repeat(64), keys: [ID], versions: ["1"] } }),
    ],
    [
      "групи: пара — її column, сума",
      groups({
        groupBy: [{ attribute: "subject_col" }, { attribute: "code_col" }],
        sum: ["amount_col"],
      }),
    ],
    [
      "групи за ключем і версією — далі command.invalid, не звірка",
      groups({ groupBy: [{ attribute: "id" }, { attribute: "version" }] }),
    ],
    ["version", part({ type: "version" })],
  ])("%s — сумісно", (_, body) => {
    expect(checkCompatibility(index, body)).toBeUndefined()
  })

  it.each<[string, Checked, string]>([
    [
      "невідомий UUID об'єкта",
      part({ type: "query", query: { object: UNKNOWN, limit: 1 } }),
      UNKNOWN,
    ],
    ...HOSTILE.map((name): [string, Checked, string] => [
      `фільтр: вороже ім'я ${name}`,
      read({
        where: {
          or: [
            { attribute: "code_col", op: "eq", value: "a" },
            { not: { attribute: name, op: "isNull" } },
          ],
        },
      }),
      sample.id,
    ]),
    [
      "сортування: невідома колонка",
      read({ orderBy: [{ attribute: "ctid", direction: "asc" }] }),
      sample.id,
    ],
    [
      "include: невідома колонка",
      part({
        type: "query",
        query: { object: link.id, limit: 1, include: ["ctid"] },
      }),
      link.id,
    ],
    [
      "where: колонка мітки пари",
      read({
        where: { attribute: "subject_type", op: "eq", value: "project" },
      }),
      sample.id,
    ],
    [
      "orderBy: колонка мітки пари",
      read({ orderBy: [{ attribute: "subject_type", direction: "asc" }] }),
      sample.id,
    ],
    [
      "include: колонка мітки пари",
      read({ include: ["subject_type"] }),
      sample.id,
    ],
    [
      "картка: невідомий id ТЧ",
      part({
        type: "query",
        query: { object: sample.id, id: ID, tabularSections: [UNKNOWN] },
      }),
      sample.id,
    ],
    [
      "сторінка ТЧ: невідомий id ТЧ",
      part({
        type: "query",
        query: { object: sample.id, tabularSection: UNKNOWN, limit: 1 },
      }),
      sample.id,
    ],
    [
      "сторінка ТЧ: колонка шапки",
      lines({ where: { attribute: "code_col", op: "eq", value: "a" } }),
      sample.id,
    ],
    [
      "сторінка ТЧ: системна колонка",
      lines({ orderBy: [{ attribute: "ctid", direction: "asc" }] }),
      sample.id,
    ],
    [
      "лічильник: невідома колонка",
      part({
        type: "query",
        query: {
          object: sample.id,
          count: true,
          where: { attribute: "ctid", op: "isNull" },
        },
      }),
      sample.id,
    ],
    [
      "groupBy: невідома колонка",
      groups({ groupBy: [{ attribute: "code_col" }, { attribute: "ctid" }] }),
      sample.id,
    ],
    [
      "groupBy: колонка мітки пари",
      groups({ groupBy: [{ attribute: "subject_type" }] }),
      sample.id,
    ],
    [
      "sum: невідома колонка",
      groups({ sum: ["amount_col", "nope"] }),
      sample.id,
    ],
  ])("%s — stale-client", (_, body, object) => {
    expect(checkCompatibility(index, body)).toStrictEqual(staleOf(object))
  })
})

describe("checkCompatibility: a path through references", () => {
  // Реквізити фікстури `id` не мають, а шлях у мережі складено саме з них.
  const at = (n: number) => `00000000-0000-4000-8000-0000000009${n}0`
  const [REGION_STEP, CODE_STEP, LAZY_STEP] = [at(1), at(2), at(3)]
  const named = (o: typeof link, ids: Record<string, string>) => ({
    ...o,
    attributes: o.attributes.map((a) =>
      ids[a.name] === undefined ? a : { ...a, id: ids[a.name]! }
    ),
  })
  const paths = catalogIndex([
    {
      ...named(link, { region: REGION_STEP, code: at(4), archive: LAZY_STEP }),
      tabularSections: sample.tabularSections,
    },
    named(region, { code: CODE_STEP }),
  ])
  const query = (rest: object) =>
    part({ type: "query", query: { object: link.id, ...rest } })
  const where = (attribute: string, op = "isNull") => ({
    where: { not: { attribute, op } },
  })
  const good = `${REGION_STEP}/${CODE_STEP}`

  it.each<[string, Checked]>([
    [
      "a list ordered by it",
      query({ limit: 1, orderBy: [{ attribute: good, direction: "asc" }] }),
    ],
    ["a list filtered by it", query({ limit: 1, ...where(good, "isHidden") })],
    ["a count", query({ count: true, ...where(good) })],
    ["values by keys", query({ keys: [UNKNOWN], values: [good] })],
    // Відмову з іншої причини каже саме читання: оновлення клієнта її не зніме.
    [
      "a step after a value",
      query({ count: true, ...where(`${at(4)}/${good}`) }),
    ],
  ])("%s is compatible", (_, body) => {
    expect(checkCompatibility(paths, body)).toBeUndefined()
  })

  it.each<[string, Checked]>([
    [
      "a step the catalog does not know",
      query({ count: true, ...where(`${REGION_STEP}/${UNKNOWN}`) }),
    ],
    [
      "a start it does not know",
      query({ count: true, ...where(`${UNKNOWN}/${CODE_STEP}`) }),
    ],
    [
      "a value by keys it does not know",
      query({ keys: [UNKNOWN], values: [good, `${REGION_STEP}/${UNKNOWN}`] }),
    ],
    ["one step by id", query({ count: true, ...where(REGION_STEP) })],
    [
      "a page of a section, by a path of the head",
      query({ tabularSection: SECTION, limit: 1, ...where(good) }),
    ],
    ["groups", query({ groupBy: [{ attribute: good }] })],
    ["the condition of groups", query({ groupBy: [], ...where(good) })],
  ])("%s is stale-client", (_, body) => {
    expect(checkCompatibility(paths, body)).toStrictEqual(staleOf(link.id))
  })
})

describe("checkCompatibility: a register read part (client-data «Звірка сумісності й контракт сесії»)", () => {
  const registers = catalogIndex(
    registerCatalog.objects,
    registerCatalog.registers
  )
  const registerRead = (query: object) =>
    part({
      type: "query",
      query: {
        register: REGISTER_ID,
        source: "movements",
        limit: 10,
        ...query,
      },
    })
  const check = (query: object) =>
    checkCompatibility(registers, registerRead(query))

  it("passes the columns of its source: a pair by its column, sort by a key column", () => {
    expect(
      check({
        where: {
          and: [
            {
              attribute: "recorder_id",
              op: "eq",
              value: { type: "doc", id: ID },
            },
            { attribute: "item_id", op: "isNull" },
          ],
        },
        orderBy: [{ attribute: "line_number", direction: "desc" }],
      })
    ).toBeUndefined()
    expect(
      check({
        source: { virtualTable: "balance" },
        where: { attribute: "qty", op: "gt", value: "0" },
      })
    ).toBeUndefined()
  })

  it.each<[string, object]>([
    [
      "a filter column of another source",
      {
        source: { virtualTable: "balance" },
        where: { attribute: "line_number", op: "eq", value: 1 },
      },
    ],
    [
      "a sort column outside the source",
      { orderBy: [{ attribute: "nope", direction: "asc" }] },
    ],
    [
      "the type column of a pair",
      { where: { attribute: "recorder_type", op: "eq", value: "doc" } },
    ],
    [
      "a recorder document UUID outside the catalog",
      {
        source: {
          virtualTable: "balance",
          at: "2026-03-01T10:00:00Z",
          recorder: { object: UNKNOWN, id: ID },
        },
      },
    ],
    [
      "a virtual table the register does not have",
      {
        source: { virtualTable: "turnovers", from: null, to: null },
        limit: 10,
      },
    ],
  ])("%s is stale-client with the register UUID", (_, query) => {
    const index = catalogIndex(registerCatalog.objects, [
      {
        ...registerCatalog.registers![0]!,
        virtualTables: registerCatalog.registers![0]!.virtualTables.filter(
          (t) => t.kind !== "turnovers"
        ),
      },
    ])
    expect(checkCompatibility(index, registerRead(query))).toEqual(
      staleOf(REGISTER_ID)
    )
  })

  it.each<[string, string, string, boolean]>([
    ["records of an information register", RATES_ID, "records", true],
    ["movements of an information register", RATES_ID, "movements", false],
    ["records of an accumulation register", REGISTER_ID, "records", false],
  ])("%s", (_, register, source, passes) => {
    const index = catalogIndex(recordsCatalog.objects, recordsCatalog.registers)
    expect(
      checkCompatibility(index, registerRead({ register, source }))
    ).toEqual(passes ? undefined : staleOf(register))
  })

  const registerGroups = (query: object) =>
    checkCompatibility(
      registers,
      part({
        type: "query",
        query: {
          register: REGISTER_ID,
          source: { virtualTable: "balance" },
          groupBy: [],
          ...query,
        },
      })
    )

  it("passes groups over the columns of the source", () => {
    expect(
      registerGroups({ groupBy: [{ attribute: "item_id" }], sum: ["qty"] })
    ).toBeUndefined()
  })

  it.each<[string, object]>([
    ["a groupBy column", { groupBy: [{ attribute: "line_number" }] }],
    ["a sum column", { sum: ["line_number"] }],
  ])("%s outside the source is stale-client", (_, query) => {
    expect(registerGroups(query)).toEqual(staleOf(REGISTER_ID))
  })

  it("an unknown register UUID is stale-client with that UUID", () => {
    expect(
      checkCompatibility(
        registers,
        part({
          type: "query",
          query: { register: UNKNOWN, source: "movements", limit: 10 },
        })
      )
    ).toEqual(staleOf(UNKNOWN))
  })
})

describe("checkCompatibility: write of a register", () => {
  const index = catalogIndex(writeCatalog.objects, writeCatalog.registers)
  const PERIOD = "2026-03-05T10:00:00Z"
  const FILTER = { org_id: ID, period_at: PERIOD }
  const HASH = { [PRICES_ID]: prices.kernelHash! }
  const check = (
    fields: object = {},
    kernels: object = HASH,
    object = PRICES_ID
  ) =>
    checkCompatibility(
      index,
      run(
        {
          action: "write",
          object,
          mode: "merge",
          filter: FILTER,
          records: [{ channel_code: "web" }],
          expected: [],
          ...fields,
        },
        kernels
      )
    )

  it("passes the columns of the records, a pair as two", () => {
    expect(
      check({
        filter: { ...FILTER, subject_type: "client", subject_id: ID },
        records: [{ channel_code: "web", source_type: null, source_id: null }],
        expected: [{ channel_code: "web", note_text: "a" }],
      })
    ).toBeUndefined()
  })

  // Стара вкладка не знає нового виміру: її `replace` накрив би всі його
  // значення.
  it.each<[string, object, object?, string?]>([
    ["another kernelHash", {}, { [PRICES_ID]: "f".repeat(64) }],
    ["no kernelHash", {}, {}],
    ["a column outside the catalog in filter", { filter: { nope: 1 } }],
    [
      "a column outside the catalog in the second record",
      { records: [{ channel_code: "web" }, { nope: 1 }] },
    ],
    [
      "a column outside the catalog in expected",
      { expected: [{ channel_code: "web", nope: 1 }] },
    ],
    // Регістр без операції хеша не має: неназваний хеш йому не рівня
    [
      "a register without the operation",
      { filter: { org_id: ID }, records: [{ region_id: ID }] },
      {},
      RATES_ID,
    ],
    ["an unknown register", {}, { [UNKNOWN]: "f".repeat(64) }, UNKNOWN],
    ["an object", {}, KERNELS, writeCatalog.objects[0]!.id],
  ])("%s is stale-client", (_, fields, kernels, object) => {
    expect(check(fields, kernels, object)).toEqual(staleOf(object ?? PRICES_ID))
  })
})
