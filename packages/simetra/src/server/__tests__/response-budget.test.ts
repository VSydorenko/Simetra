import {
  BATCH_MAX,
  catalogIndex,
  jsonBytes,
  LIMIT_REASONS,
  REQUEST_ID_MAX,
  RESPONSE_BUDGET_BYTES,
  RIGHTS_DIMENSION_VALUES_MAX,
  type WireChange,
  type WireCommandError,
  type WireOperation,
  type WireReadQuery,
  type WireReadResult,
  type WireServerReadQuery,
  type WireRow,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import { fitParts, fitRunResult } from "../response-budget"
import { canonicalSnapshot, rightsValueOf } from "../rights-snapshot"
import { ID, link, region, sample } from "./fixtures"
import {
  REGISTER_ID,
  registerCatalog,
  banner,
  recordsCatalog,
} from "./register-fixtures"

const index = catalogIndex([sample, region, link])
const HASH = "hash-1"
const SECTION = sample.tabularSections[0]!.id
const TOO_LARGE = {
  code: "command.invalid",
  reason: LIMIT_REASONS.responseTooLarge,
}
const MIB = 1024 * 1024

const uuid = (n: number) =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`

// Епоха завдовжки з ту, якою міряє бюджет: межі в тестах — точні.
const EPOCH = "e".repeat(64)

// Обробник додає `requestId` до 64 символів (Р-Ж3-5): міра несе резерв.
const REQUEST_ID = "r".repeat(REQUEST_ID_MAX)

/** Розмір відповіді `read` з однією частиною так, як її серіалізує обробник. */
const responseSize = (value: unknown, serverHash = HASH) =>
  jsonBytes({
    ok: true,
    value: { epoch: EPOCH, items: [{ ok: true, value }] },
    serverHash,
    requestId: REQUEST_ID,
  })

/** Бюджет запиту з однієї частини: значення частини чи її помилка. */
function fitOne(
  query: WireReadQuery,
  result: WireReadResult,
  serverHash: string
) {
  const budget = fitParts(index, [{ query }], serverHash)
  budget.fit(0, result)
  const out = budget.finish(EPOCH, new Map())
  if ("code" in out) throw new Error(`whole response refused: ${out.code}`)
  const item = out.items[0]!
  return item.ok ? item.value : item.error
}

// Рядок посилань: `code` — наповнювач заданої довжини, `region_id` — ціль.
const linkRow = (
  n: number,
  bytes: number,
  target = uuid(1000 + n)
): WireRow => ({
  id: uuid(n),
  version: "1",
  code: "x".repeat(bytes),
  region_id: target,
})
const regionRow = (id: string, bytes = 10): WireRow => ({
  id,
  version: "1",
  code: "r".repeat(bytes),
})

const linkPage = (fields: object = {}) =>
  ({
    object: link.id,
    limit: 200,
    include: ["region_id"],
    ...fields,
  }) as WireReadQuery

describe("fitParts, одна частина: сторінка", () => {
  it("відповідь у межах бюджету — без змін", () => {
    const result: WireReadResult = { rows: [linkRow(1, 10)], included: {} }
    expect(fitOne(linkPage(), result, HASH)).toBe(result)
  })

  it("найдовший непорожній префікс з more і included лише лишених рядків", () => {
    // Чотири рядки по ~1 МіБ уміщуються, п'ятий — ні.
    const rows = [1, 2, 3, 4, 5, 6].map((n) => linkRow(n, 1_000_000))
    // Ціль, на яку не посилається жоден рядок, теж відкидається.
    const targets = [...rows.map((r) => r.region_id as string), uuid(9999)]
    const result: WireReadResult = {
      rows,
      included: { [region.id]: targets.map((id) => regionRow(id)) },
    }
    const fitted = fitOne(linkPage(), result, HASH)
    expect(fitted).toStrictEqual({
      rows: rows.slice(0, 4),
      included: { [region.id]: targets.slice(0, 4).map((id) => regionRow(id)) },
      more: true,
    })
    expect(responseSize(fitted)).toBeLessThanOrEqual(RESPONSE_BUDGET_BYTES)
  })

  it("дві колонки на ту саму ціль — рядок цілі один раз", () => {
    const target = uuid(77)
    const rows = [1, 2, 3, 4, 5].map((n) => ({
      ...linkRow(n, 1_000_000, target),
      backup_id: target,
    }))
    const result: WireReadResult = {
      rows,
      included: { [region.id]: [regionRow(target)] },
    }
    const fitted = fitOne(
      linkPage({ include: ["region_id", "backup_id"] }),
      result,
      HASH
    )
    expect(fitted).toStrictEqual({
      rows: rows.slice(0, 4),
      included: { [region.id]: [regionRow(target)] },
      more: true,
    })
  })

  it("великий рядок included посеред сторінки зупиняє префікс", () => {
    const rows = [1, 2, 3].map((n) => linkRow(n, MIB))
    const result: WireReadResult = {
      rows,
      included: {
        [region.id]: rows.map((r, i) =>
          regionRow(r.region_id as string, i === 1 ? 3 * MIB : 10)
        ),
      },
    }
    expect(fitOne(linkPage(), result, HASH)).toStrictEqual({
      rows: rows.slice(0, 1),
      included: { [region.id]: [regionRow(rows[0]!.region_id as string)] },
      more: true,
    })
  })

  it("сторінка ТЧ з ownerVersion — префікс з more", () => {
    const line = (n: number) => ({
      id: uuid(n),
      parent_id: ID,
      line_number: String(n),
      extra_col: "y".repeat(MIB),
    })
    const rows = [1, 2, 3, 4, 5].map(line)
    const fitted = fitOne(
      {
        object: sample.id,
        tabularSection: SECTION,
        limit: 200,
        where: { attribute: "parent_id", op: "eq", value: ID },
      } as WireReadQuery,
      { rows, ownerVersion: "7" },
      HASH
    )
    expect(fitted).toStrictEqual({
      rows: rows.slice(0, 3),
      ownerVersion: "7",
      more: true,
    })
  })

  it("перший рядок понад бюджет — response-too-large", () => {
    const result: WireReadResult = { rows: [linkRow(1, 5 * MIB)] }
    expect(fitOne(linkPage(), result, HASH)).toStrictEqual(TOO_LARGE)
  })
})

describe("fitParts, одна частина: без обрізання", () => {
  const over: WireReadResult = {
    rows: [1, 2, 3, 4, 5].map((n) => linkRow(n, MIB)),
  }
  const key = (where: object) => linkPage({ where })

  it.each<[string, WireReadQuery]>([
    ["eq за ключем", key({ attribute: "id", op: "eq", value: uuid(1) })],
    [
      "in за ключем",
      key({ attribute: "id", op: "in", value: [uuid(1), uuid(2)] }),
    ],
    [
      "in за ключем глибоко в or і not",
      key({
        and: [
          { attribute: "code", op: "isNull" },
          { or: [{ not: { attribute: "id", op: "in", value: [uuid(1)] } }] },
        ],
      }),
    ],
    ["картка", { object: link.id, id: uuid(1) } as WireReadQuery],
    [
      "ТЧ власника",
      {
        object: sample.id,
        tabularSection: SECTION,
        owner: ID,
      } as WireReadQuery,
    ],
    [
      "сторінка ТЧ з in за ключем рядка",
      {
        object: sample.id,
        tabularSection: SECTION,
        limit: 10,
        where: { attribute: "id", op: "in", value: [uuid(1)] },
      } as WireReadQuery,
    ],
  ])("%s — response-too-large", (_, query) => {
    expect(fitOne(query, over, HASH)).toStrictEqual(TOO_LARGE)
  })

  it("ne за ключем — сторінка, обрізається", () => {
    const fitted = fitOne(
      key({ attribute: "id", op: "ne", value: uuid(1) }),
      over,
      HASH
    )
    expect(fitted).toMatchObject({ more: true })
  })

  it("лічильник — без змін", () => {
    const count: WireReadResult = { count: 3 }
    const query = { object: link.id, count: true } as WireReadQuery
    expect(fitOne(query, count, HASH)).toBe(count)
  })
})

const groupsQuery: WireReadQuery = {
  object: link.id,
  groupBy: [{ attribute: "code" }],
}
const groupsOf = (bytes: number, n = 1): WireReadResult => ({
  groups: Array.from({ length: n }, (_, i) => ({
    key: { code: `${i}${"x".repeat(bytes)}` },
    count: 1,
  })),
})

describe("fitParts: групи не ріжуться", () => {
  it("набір у межах бюджету — цілий", () => {
    const result = groupsOf(10, 3)
    expect(fitOne(groupsQuery, result, HASH)).toBe(result)
  })

  it("понад відповідь — response-too-large, наступна частина виконується", () => {
    const budget = fitParts(
      index,
      [{ query: groupsQuery }, { query: groupsQuery }],
      HASH
    )
    const next = groupsOf(10)
    expect(budget.fit(0, groupsOf(MIB, 5))).toBe("accept")
    expect(budget.fit(1, next)).toBe("accept")
    const out = budget.finish(EPOCH, new Map())
    expect(out).toMatchObject({
      items: [
        { ok: false, error: TOO_LARGE },
        { ok: true, value: next },
      ],
    })
  })

  it("понад залишок пакета — batch-budget, а не частина груп", () => {
    const budget = fitParts(
      index,
      [{ query: groupsQuery }, { query: groupsQuery }],
      HASH
    )
    expect(budget.fit(0, groupsOf(3 * MIB))).toBe("accept")
    // Кожна група дрібна: префікс у залишок умістився б, тож тест бачить
    // обрізання.
    expect(budget.fit(1, groupsOf(MIB / 4, 8))).toBe("overflow")
    const out = budget.finish(EPOCH, new Map())
    expect(out).toMatchObject({
      items: [
        { ok: true },
        {
          ok: false,
          error: { code: "command.unavailable", reason: "batch-budget" },
        },
      ],
    })
  })
})

describe("fitParts, одна частина: точна межа обрізання", () => {
  // Префікс із двох рядків і двох їхніх цілей — рівно бюджет: так тест
  // тримає кому між рядками й кому між рядками `included` однієї цілі.
  const targets = [1, 2, 3].map((n) => uuid(2000 + n))
  const page = (filler: string): WireReadResult => ({
    rows: [
      { ...linkRow(1, 0, targets[0]), code: filler },
      linkRow(2, 10, targets[1]),
      linkRow(3, 10, targets[2]),
    ],
    included: { [region.id]: targets.map((id) => regionRow(id)) },
  })
  const prefix = (result: WireReadResult, kept: number) => {
    if (!("rows" in result)) throw new Error("rows expected")
    return {
      rows: result.rows.slice(0, kept),
      included: { [region.id]: result.included![region.id]!.slice(0, kept) },
      more: true,
    }
  }
  const sized = (extra: number) => {
    const base = responseSize(prefix(page(""), 2))
    return page("z".repeat(RESPONSE_BUDGET_BYTES - base + extra))
  }

  it("префікс рівно в бюджеті — 2 рядки з more", () => {
    const result = sized(0)
    const fitted = fitOne(linkPage(), result, HASH)
    expect(fitted).toStrictEqual(prefix(result, 2))
    expect(responseSize(fitted)).toBe(RESPONSE_BUDGET_BYTES)
  })

  it("на байт понад бюджет — 1 рядок з more", () => {
    const result = sized(1)
    expect(fitOne(linkPage(), result, HASH)).toStrictEqual(prefix(result, 1))
  })
})

describe("fitParts, одна частина: межу перетинають неповторні поля", () => {
  // Наповнювач рівно до межі з коротким значенням поля: на один байт
  // довше — понад бюджет. Так тест ловить і лінійний підрахунок, і поле,
  // яке база загубила.
  const exact = <T extends WireReadResult>(
    shape: (filler: string) => T,
    hash: string
  ): T => {
    const base = responseSize(shape(""), hash)
    return shape("z".repeat(RESPONSE_BUDGET_BYTES - base))
  }
  const card = { object: link.id, id: uuid(1) } as WireReadQuery

  it("serverHash", () => {
    const shape = (code: string): WireReadResult => ({
      rows: [{ ...linkRow(1, 0), code }],
      included: { [region.id]: [regionRow(uuid(1001))] },
    })
    const result = exact(shape, "h")
    expect(responseSize(result, "h")).toBe(RESPONSE_BUDGET_BYTES)
    expect(fitOne(card, result, "h")).toBe(result)
    expect(fitOne(card, result, "hh")).toStrictEqual(TOO_LARGE)
  })

  it("ownerVersion", () => {
    const owner = {
      object: sample.id,
      tabularSection: SECTION,
      owner: ID,
    } as WireReadQuery
    const shape = (extra: string): WireReadResult => ({
      rows: [{ id: uuid(1), extra_col: extra }, { id: uuid(2) }],
      ownerVersion: "9",
    })
    const result = exact(shape, HASH)
    expect(fitOne(owner, result, HASH)).toBe(result)
    expect(
      fitOne(owner, { ...result, ownerVersion: "10" }, HASH)
    ).toStrictEqual(TOO_LARGE)
  })

  it("more: перший рядок уміщується лише без more — response-too-large", () => {
    const shape = (code: string) => ({
      rows: [{ ...linkRow(1, 0), code }],
    })
    const first = exact(shape, HASH).rows
    // Без `more` відповідь з першим рядком рівно в межі; другий рядок
    // змушує різати, а обрізана відповідь несе `more` і вже не вміщується.
    const result: WireReadResult = { rows: [...first, linkRow(2, 0)] }
    expect(fitOne(linkPage(), result, HASH)).toStrictEqual(TOO_LARGE)
  })
})

describe("fitParts: кілька частин", () => {
  const BATCH_BUDGET: WireCommandError = {
    code: "command.unavailable",
    reason: "batch-budget",
  }
  const card = (n: number) =>
    ({ object: link.id, id: uuid(n) }) as WireReadQuery
  const rowsOf = (bytes: number, n = 1): WireReadResult => ({
    rows: [linkRow(n, bytes)],
  })
  const itemsOf = (out: ReturnType<ReturnType<typeof fitParts>["finish"]>) => {
    if ("code" in out) throw new Error(`whole response refused: ${out.code}`)
    return out.items
  }

  it("частини в межах бюджету — без змін, кожна accept", () => {
    const budget = fitParts(
      index,
      [{ query: card(1) }, { query: card(2) }],
      HASH
    )
    const first = rowsOf(10, 1)
    const second = rowsOf(10, 2)
    expect(budget.fit(0, first)).toBe("accept")
    expect(budget.fit(1, second)).toBe("accept")
    expect(itemsOf(budget.finish(EPOCH, new Map()))).toStrictEqual([
      { ok: true, value: first },
      { ok: true, value: second },
    ])
  })

  it("частина понад залишок, що окремо вміщується — batch-budget, далі overflow", () => {
    const slots = [{ query: card(1) }, { query: card(2) }, { query: card(3) }]
    const budget = fitParts(index, slots, HASH)
    expect(budget.fit(0, rowsOf(3 * MIB, 1))).toBe("accept")
    expect(budget.fit(1, rowsOf(2 * MIB, 2))).toBe("overflow")
    // Рантайм, що не зупинився на overflow, однаково не додає рядків.
    expect(budget.fit(2, rowsOf(10, 3))).toBe("overflow")
    const items = itemsOf(budget.finish(EPOCH, new Map()))
    expect(items.slice(1)).toStrictEqual([
      { ok: false, error: BATCH_BUDGET },
      { ok: false, error: BATCH_BUDGET },
    ])
  })

  it("невиконані частини — з помилкою рантайму", () => {
    const budget = fitParts(
      index,
      [{ query: card(1) }, { query: card(2) }],
      HASH
    )
    expect(budget.fit(0, rowsOf(5 * MIB, 1))).toBe("accept")
    expect(
      itemsOf(budget.finish(EPOCH, new Map([[1, BATCH_BUDGET]])))
    ).toStrictEqual([
      { ok: false, error: TOO_LARGE },
      { ok: false, error: BATCH_BUDGET },
    ])
  })

  it("частина, що не вміщується й сама, — response-too-large, наступні виконуються", () => {
    const budget = fitParts(
      index,
      [{ query: card(1) }, { query: card(2) }],
      HASH
    )
    expect(budget.fit(0, rowsOf(5 * MIB, 1))).toBe("accept")
    const second = rowsOf(10, 2)
    expect(budget.fit(1, second)).toBe("accept")
    expect(itemsOf(budget.finish(EPOCH, new Map()))).toStrictEqual([
      { ok: false, error: TOO_LARGE },
      { ok: true, value: second },
    ])
  })

  it("сторінка понад залишок — непорожній префікс з more, далі overflow", () => {
    const budget = fitParts(
      index,
      [{ query: card(1) }, { query: linkPage({ include: undefined }) }],
      HASH
    )
    expect(budget.fit(0, rowsOf(2 * MIB, 1))).toBe("accept")
    const rows = [2, 3, 4].map((n) => linkRow(n, MIB))
    expect(budget.fit(1, { rows })).toBe("overflow")
    expect(itemsOf(budget.finish(EPOCH, new Map()))[1]).toStrictEqual({
      ok: true,
      value: { rows: rows.slice(0, 1), more: true },
    })
  })

  it("сторінка без рядка в залишку, що окремо вміщується, — batch-budget", () => {
    const budget = fitParts(
      index,
      [{ query: card(1) }, { query: linkPage({ include: undefined }) }],
      HASH
    )
    expect(budget.fit(0, rowsOf(3 * MIB, 1))).toBe("accept")
    const rows = [2, 3].map((n) => linkRow(n, MIB))
    expect(budget.fit(1, { rows })).toBe("overflow")
    expect(itemsOf(budget.finish(EPOCH, new Map()))[1]).toStrictEqual({
      ok: false,
      error: BATCH_BUDGET,
    })
  })

  it("частина, що вміщується лише сама, — резерв невиконаних частин її витісняє", () => {
    const shape = (code: string): WireReadResult => ({
      rows: [{ ...linkRow(1, 0), code }],
    })
    const exact = shape(
      "z".repeat(RESPONSE_BUDGET_BYTES - responseSize(shape("")))
    )
    const alone = fitParts(index, [{ query: card(1) }], HASH)
    expect(alone.fit(0, exact)).toBe("accept")
    expect(itemsOf(alone.finish(EPOCH, new Map()))).toStrictEqual([
      { ok: true, value: exact },
    ])
    // Рівно в бюджеті разом із короткою помилкою другої частини: резерв під
    // невиконану частину більший за таку помилку, тож місця частині немає.
    const pair = (code: string) =>
      jsonBytes({
        ok: true,
        value: {
          epoch: EPOCH,
          items: [
            { ok: true, value: shape(code) },
            { ok: false, error: BATCH_BUDGET },
          ],
        },
        serverHash: HASH,
        requestId: REQUEST_ID,
      })
    const tight = shape("z".repeat(RESPONSE_BUDGET_BYTES - pair("")))
    const batch = fitParts(
      index,
      [{ query: card(1) }, { query: card(2) }],
      HASH
    )
    expect(batch.fit(0, tight)).toBe("overflow")
    expect(
      itemsOf(batch.finish(EPOCH, new Map([[1, BATCH_BUDGET]])))
    ).toStrictEqual([
      { ok: false, error: BATCH_BUDGET },
      { ok: false, error: BATCH_BUDGET },
    ])
  })

  it("готові елементи (відмова частини, version) займають бюджет", () => {
    const detail = "d".repeat(3 * MIB)
    const failedPart = {
      ok: false as const,
      error: { code: "command.invalid" as const, detail },
    }
    const budget = fitParts(
      index,
      [{ item: failedPart }, { query: card(1) }],
      HASH
    )
    expect(budget.fit(0, rowsOf(2 * MIB, 1))).toBe("overflow")
    expect(itemsOf(budget.finish(EPOCH, new Map()))).toStrictEqual([
      failedPart,
      { ok: false, error: BATCH_BUDGET },
    ])
  })

  it("відповідь понад бюджет через помилки рантайму — response-too-large цілком", () => {
    const budget = fitParts(
      index,
      [{ query: card(1) }, { query: card(2) }],
      HASH
    )
    expect(budget.fit(0, rowsOf(10, 1))).toBe("accept")
    const huge = {
      code: "command.internal" as const,
      detail: "d".repeat(5 * MIB),
    }
    expect(budget.finish(EPOCH, new Map([[1, huge]]))).toStrictEqual(TOO_LARGE)
  })

  it("частина без рішення й без помилки — виняток (дефект сервера)", () => {
    const budget = fitParts(index, [{ query: card(1) }], HASH)
    expect(() => budget.finish(EPOCH, new Map())).toThrow()
  })

  it("маркери серед рядків сторінки міряються й ріжуться як рядки", () => {
    const budget = fitParts(
      index,
      [{ query: linkPage({ include: undefined }) }],
      HASH
    )
    const rows = [0, { $known: 1, code: "c" }, linkRow(3, 5 * MIB)]
    // Обрізана сторінка вичерпала бюджет: після неї частини не виконуються.
    expect(budget.fit(0, { rows })).toBe("overflow")
    expect(itemsOf(budget.finish(null, new Map()))).toStrictEqual([
      { ok: true, value: { rows: rows.slice(0, 2), more: true } },
    ])
  })
})

describe("fitRunResult", () => {
  const update = (object: string): WireOperation => ({
    action: "update",
    object,
    id: ID,
    expectedVersion: 1,
  })
  const change = (n: number): WireChange => ({
    object: link.id,
    id: uuid(n),
    version: 1,
    operation: "update",
  })

  /** Елемент зі справними версіями: у кожній позиції вони свої. */
  const done = (row: WireRow | null, i = 0) => ({
    row,
    previousVersion: 7 + i,
    writtenVersion: 17 + i,
  })

  it("рядки — без лінивих колонок і без ТЧ", () => {
    const result = {
      operations: [
        done({ id: ID, version: "2", code: "a", archive_id: uuid(5) }),
        done(
          {
            id: ID,
            version: "3",
            code_col: "b",
            tabularSections: { [SECTION]: [] },
          },
          1
        ),
      ],
      changes: [change(1), change(2)],
      epoch: EPOCH,
    }
    expect(
      fitRunResult(index, [update(link.id), update(sample.id)], result, HASH)
    ).toStrictEqual({
      operations: [
        {
          row: { id: ID, version: "2", code: "a" },
          previousVersion: 7,
          writtenVersion: 17,
        },
        {
          row: { id: ID, version: "3", code_col: "b" },
          previousVersion: 8,
          writtenVersion: 18,
        },
      ],
      changes: result.changes,
      epoch: EPOCH,
    })
  })

  // Поля `row` немає в жодному елементі, і в позиції без рядка теж: `null`
  // тут означав би «рядка операція не має».
  it("понад бюджет — ознака rowsOmitted, версії на своїх позиціях, без row", () => {
    const changes = [change(1)]
    const revoke: WireOperation = {
      action: "revokePrincipalKey",
      object: region.id,
      id: ID,
    }
    expect(
      fitRunResult(
        index,
        [update(link.id), revoke, update(link.id)],
        {
          operations: [
            done({ id: ID, code: "x".repeat(5 * MIB) }),
            { row: null, previousVersion: null, writtenVersion: null },
            done({ id: ID, code: "y" }, 2),
          ],
          changes,
          epoch: EPOCH,
        },
        HASH
      )
    ).toStrictEqual({
      operations: [
        { previousVersion: 7, writtenVersion: 17 },
        { previousVersion: null, writtenVersion: null },
        { previousVersion: 9, writtenVersion: 19 },
      ],
      rowsOmitted: true,
      changes,
      epoch: EPOCH,
    })
  })

  it("епоха входить у міру відповіді", () => {
    const measure = (code: string, epoch: string | null) =>
      jsonBytes({
        ok: true,
        value: { operations: [done({ id: ID, code })], changes: [], epoch },
        serverHash: HASH,
        requestId: REQUEST_ID,
      })
    // Рядок, з яким відповідь з епохою на байт понад бюджет, а з `null` —
    // у межах: різниця лише в довжині епохи.
    const code = "x".repeat(RESPONSE_BUDGET_BYTES - measure("", EPOCH) + 1)
    const operations = [done({ id: ID, code })]
    expect(measure(code, null)).toBeLessThanOrEqual(RESPONSE_BUDGET_BYTES)
    expect(
      fitRunResult(
        index,
        [update(link.id)],
        {
          operations,
          changes: [],
          epoch: EPOCH,
        },
        HASH
      )
    ).toStrictEqual({
      operations: [{ previousVersion: 7, writtenVersion: 17 }],
      rowsOmitted: true,
      changes: [],
      epoch: EPOCH,
    })
    expect(
      fitRunResult(
        index,
        [update(link.id)],
        {
          operations,
          changes: [],
          epoch: null,
        },
        HASH
      )
    ).toStrictEqual({
      operations,
      changes: [],
      epoch: null,
    })
  })

  it("відповідь, підігнана упритул, разом з requestId у 64 символи не виходить за бюджет", () => {
    const measure = (code: string) =>
      jsonBytes({
        ok: true,
        value: {
          operations: [done({ id: ID, code })],
          changes: [],
          epoch: null,
        },
        serverHash: HASH,
        requestId: REQUEST_ID,
      })
    // Рядок, з яким відповідь без поля вміщується рівно, а з полем — ні:
    // без резерву `requestId` рядок лишився б, і відповідь вийшла б за межу.
    const code = "x".repeat(RESPONSE_BUDGET_BYTES - measure("") + 1)
    const withoutField = jsonBytes({
      ok: true,
      value: { operations: [done({ id: ID, code })], changes: [], epoch: null },
      serverHash: HASH,
    })
    expect(withoutField).toBeLessThanOrEqual(RESPONSE_BUDGET_BYTES)
    expect(measure(code)).toBeGreaterThan(RESPONSE_BUDGET_BYTES)
    const fitted = fitRunResult(
      index,
      [update(link.id)],
      {
        operations: [done({ id: ID, code })],
        changes: [],
        epoch: null,
      },
      HASH
    )
    expect(
      jsonBytes({
        ok: true,
        value: fitted,
        serverHash: HASH,
        requestId: REQUEST_ID,
      })
    ).toBeLessThanOrEqual(RESPONSE_BUDGET_BYTES)
  })

  // Рядок видачі (спека запрошень §4, крок 5; спека ключів §5.3): секрет чи
  // ключ не повторити, тож бюджет його не урізає, а рядки каталогу
  // лишаються на позиціях.
  describe.each<[string, WireOperation, WireRow]>([
    [
      "issueInvitation",
      { action: "issueInvitation", object: region.id, id: ID },
      { secret: "S".repeat(43), expiresAt: "2026-12-07T10:00:00+00:00" },
    ],
    [
      "issuePrincipalKey",
      { action: "issuePrincipalKey", object: region.id, id: ID },
      {
        keyId: uuid(9),
        key: `smk_${"K".repeat(43)}`,
        kind: "entry",
        expiresAt: "2026-12-07T10:00:00+00:00",
      },
    ],
  ])("with an %s", (_, issue, issued) => {
    it("over the budget: catalog rows cut to key and version, the issue row whole", () => {
      const changes = [change(1), change(2)]
      expect(
        fitRunResult(
          index,
          [update(link.id), issue, update(link.id)],
          {
            operations: [
              done({ id: ID, version: "2", code: "x".repeat(5 * MIB) }),
              { row: issued, previousVersion: null, writtenVersion: null },
              done({ id: uuid(7), version: "4", code: "y" }, 2),
            ],
            changes,
            epoch: EPOCH,
          },
          HASH
        )
      ).toStrictEqual({
        operations: [
          {
            row: { id: ID, version: "2" },
            previousVersion: 7,
            writtenVersion: 17,
          },
          { row: issued, previousVersion: null, writtenVersion: null },
          {
            row: { id: uuid(7), version: "4" },
            previousVersion: 9,
            writtenVersion: 19,
          },
        ],
        changes,
        epoch: EPOCH,
      })
    })

    it("within the budget: the issue row is not filtered as a catalog row", () => {
      // Колонка `archive_id` — лінива в `link`: рядок видачі на позиції
      // операції над цим об'єктом свого поля не втрачає.
      const row: WireRow = { ...issued, archive_id: "kept" }
      expect(
        fitRunResult(
          index,
          [{ ...issue, object: link.id }],
          {
            operations: [{ row, previousVersion: null, writtenVersion: null }],
            changes: [],
            epoch: EPOCH,
          },
          HASH
        )
      ).toStrictEqual({
        operations: [{ row, previousVersion: null, writtenVersion: null }],
        changes: [],
        epoch: EPOCH,
      })
    })
  })

  it("ліниві колонки не рахуються в бюджет", () => {
    expect(
      fitRunResult(
        index,
        [update(link.id)],
        {
          operations: [done({ id: ID, archive_id: "x".repeat(5 * MIB) })],
          changes: [],
          epoch: EPOCH,
        },
        HASH
      )
    ).toStrictEqual({
      operations: [done({ id: ID })],
      changes: [],
      epoch: EPOCH,
    })
  })

  // Число елементів судить `wireRunResultFor` (тести конверта).
  it("об'єкт поза каталогом — виняток (дефект сервера)", () => {
    expect(() =>
      fitRunResult(
        index,
        [update(uuid(4242))],
        { operations: [done({ id: ID })], changes: [], epoch: EPOCH },
        HASH
      )
    ).toThrow("outside the catalog")
  })

  it("найбільший набір changes уміщується в бюджет", () => {
    // Фази пакета й `ctx.run` — до BATCH_MAX кожних; поля — найдовші форми.
    const changes: WireChange[] = Array.from(
      { length: 2 * BATCH_MAX },
      (_, n) => ({
        object: uuid(n),
        scopeKind: uuid(n),
        scope: uuid(n),
        id: uuid(n),
        version: Number.MAX_SAFE_INTEGER,
        operation: "markDeletion",
      })
    )
    const value = fitRunResult(
      index,
      [],
      { operations: [], changes, epoch: EPOCH },
      HASH
    )
    expect(value).toStrictEqual({ operations: [], changes, epoch: EPOCH })
    expect(responseSize({ changes, epoch: EPOCH })).toBeLessThan(
      RESPONSE_BUDGET_BYTES / 10
    )
  })
})

describe("fitParts: частина rights", () => {
  const BATCH_BUDGET: WireCommandError = {
    code: "command.unavailable",
    reason: "batch-budget",
  }
  const card = { object: link.id, id: uuid(1) } as WireReadQuery
  // Знімок з одним рядком, `object` якого — наповнювач заданої довжини.
  const rightsOf = (bytes: number) => ({
    rightsVersion: "a".repeat(64),
    snapshot: {
      userId: null,
      scopeSets: [],
      members: [],
      heldContainers: [],
      dimensionValues: [],
      rights: [
        {
          level: "global",
          levelId: null,
          scope: null,
          container: null,
          object: "x".repeat(bytes),
          action: "read",
          extent: "all",
          dimensionId: null,
        },
      ],
    },
  })
  const rowsOf = (bytes: number): WireReadResult => ({
    rows: [linkRow(1, bytes)],
  })

  // Спека якості клієнта (`docs/superpowers/specs/2026-12-20-client-quality-design.md` §5.3): змінений знімок — корисні байти; зверху лише конверт.
  it("змінений знімок з виміром на межі значень — відповідь ≤ 1,1 × знімка + 2 КіБ", async () => {
    const snapshot = canonicalSnapshot({
      userId: uuid(1),
      scopeSets: [{ scopeKind: uuid(2), scope: uuid(3) }],
      rights: [],
      members: [{ scopeKind: uuid(2), scope: uuid(3), member: uuid(4) }],
      heldContainers: [],
      dimensionValues: [
        {
          dimension: uuid(5),
          values: Array.from({ length: RIGHTS_DIMENSION_VALUES_MAX }, (_, n) =>
            uuid(10_000 + n)
          ),
          truncated: true,
          digest: "d".repeat(64),
        },
        { dimension: uuid(6), values: [uuid(7)] },
      ],
    })
    const value = await rightsValueOf(snapshot, "f".repeat(64))
    expect(value.snapshot).toBe(snapshot)
    const budget = fitParts(index, [{ rights: true }], HASH)
    expect(budget.fit(0, value)).toBe("accept")
    const out = budget.finish(EPOCH, new Map())
    if ("code" in out) throw new Error(`refused: ${out.code}`)
    expect(out.items[0]).toStrictEqual({ ok: true, value })
    expect(responseSize(value)).toBeLessThanOrEqual(
      1.1 * jsonBytes(snapshot) + 2048
    )
  })

  it("знімок у межах бюджету — accept, значення без змін", () => {
    const budget = fitParts(index, [{ query: card }, { rights: true }], HASH)
    expect(budget.fit(0, rowsOf(10))).toBe("accept")
    const value = rightsOf(1000)
    expect(budget.fit(1, value)).toBe("accept")
    const out = budget.finish(EPOCH, new Map())
    if ("code" in out) throw new Error(`refused: ${out.code}`)
    expect(out.items[1]).toStrictEqual({ ok: true, value })
  })

  it("знімок понад залишок, що окремо вміщується, — batch-budget і overflow, без обрізання", () => {
    const budget = fitParts(index, [{ query: card }, { rights: true }], HASH)
    expect(budget.fit(0, rowsOf(3 * MIB))).toBe("accept")
    expect(budget.fit(1, rightsOf(2 * MIB))).toBe("overflow")
    const out = budget.finish(EPOCH, new Map())
    if ("code" in out) throw new Error(`refused: ${out.code}`)
    expect(out.items[1]).toStrictEqual({ ok: false, error: BATCH_BUDGET })
  })

  it("знімок, що не вміщується й сам, — response-too-large, наступні частини виконуються", () => {
    const budget = fitParts(index, [{ rights: true }, { query: card }], HASH)
    expect(budget.fit(0, rightsOf(RESPONSE_BUDGET_BYTES + 1))).toBe("accept")
    expect(budget.fit(1, rowsOf(10))).toBe("accept")
    const out = budget.finish(EPOCH, new Map())
    if ("code" in out) throw new Error(`refused: ${out.code}`)
    expect(out.items[0]).toStrictEqual({
      ok: false,
      error: TOO_LARGE,
    })
  })
})

describe("fitParts: a register source page (регістри «Серверне читання»)", () => {
  const registers = catalogIndex(
    registerCatalog.objects,
    registerCatalog.registers
  )
  const fitRegister = (query: WireServerReadQuery, result: WireReadResult) => {
    const budget = fitParts(registers, [{ query }], HASH)
    budget.fit(0, result)
    const out = budget.finish(EPOCH, new Map())
    if ("code" in out) throw new Error(`whole response refused: ${out.code}`)
    const item = out.items[0]!
    return item.ok ? item.value : item.error
  }
  const movement = (n: number): WireRow => ({
    org_id: uuid(1),
    recorder_type: "doc",
    recorder_id: uuid(2),
    line_number: n,
    item_id: uuid(3),
    qty: "x".repeat(MIB),
  })
  const over: WireReadResult = { rows: [1, 2, 3, 4, 5].map(movement) }
  const movements = (where?: object) =>
    ({
      register: REGISTER_ID,
      source: "movements",
      limit: 200,
      ...(where === undefined ? {} : { where }),
    }) as WireServerReadQuery
  const recorder = {
    attribute: "recorder_id",
    op: "eq",
    value: { type: "doc", id: uuid(2) },
  }

  it.each<[string, WireServerReadQuery]>([
    ["a page without a filter", movements()],
    // Рухи одного документа — сторінка: номер рядка ключа фільтр не називає.
    ["the movements of one document (the recorder pair)", movements(recorder)],
    [
      "a virtual table with an empty key",
      {
        register: REGISTER_ID,
        source: { virtualTable: "balanceAndTurnovers", from: null, to: null },
        limit: 200,
        where: { attribute: "qty", op: "eq", value: "1" },
      } as WireServerReadQuery,
    ],
  ])("%s is cut to a prefix with more", (_, query) => {
    const fitted = fitRegister(query, over) as { rows: WireRow[] }
    expect(fitted.rows.length).toBeGreaterThan(0)
    expect(fitted).toStrictEqual({
      rows: over.rows.slice(0, fitted.rows.length),
      more: true,
    })
    expect(responseSize(fitted)).toBeLessThanOrEqual(RESPONSE_BUDGET_BYTES)
  })

  // Одинак без скоупу: умови за ключем немає, тож і читання за ключем — теж.
  it("records with an empty key are always a page: cut", () => {
    const index = catalogIndex(recordsCatalog.objects, recordsCatalog.registers)
    const rows = [1, 2].map(() => ({ rate: "1".repeat(2.5 * MIB) }))
    const query = {
      register: banner.id,
      source: "records",
      limit: 200,
      where: { attribute: "rate", op: "eq", value: "1" },
    } as WireServerReadQuery
    const budget = fitParts(index, [{ query }], HASH)
    budget.fit(0, { rows })
    expect(budget.finish(EPOCH, new Map())).toMatchObject({
      items: [{ ok: true, value: { rows: rows.slice(0, 1), more: true } }],
    })
  })

  it("every key column with eq or in is a read by keys: not cut", () => {
    expect(
      fitRegister(
        movements({
          and: [
            recorder,
            { attribute: "line_number", op: "in", value: [1, 2, 3, 4, 5] },
          ],
        }),
        over
      )
    ).toStrictEqual(TOO_LARGE)
  })

  // Порожній вимір — звичайне значення ключа: обрізаний префікс такого читання
  // клієнт прийняв би за відсутність решти записів.
  const byItems = (org: object) =>
    ({
      register: REGISTER_ID,
      source: { virtualTable: "balance" },
      limit: 200,
      where: {
        and: [
          { attribute: "item_id", op: "in", value: [uuid(3), uuid(4)] },
          org,
        ],
      },
    }) as WireServerReadQuery
  const orgIsNull = { attribute: "org_id", op: "isNull" }
  const balances: WireReadResult = {
    rows: [3, 4].map((n) => ({
      org_id: null,
      item_id: uuid(n),
      qty: "x".repeat(2.5 * MIB),
    })),
  }

  it.each<[string, object]>([
    ["isNull", orgIsNull],
    ["isNull under a double not", { not: { not: orgIsNull } }],
  ])("a key column with %s is a key condition: not cut", (_, org) => {
    expect(fitRegister(byItems(org), balances)).toStrictEqual(TOO_LARGE)
  })

  it("a key column that is not empty is a page: cut", () => {
    expect(fitRegister(byItems({ not: orgIsNull }), balances)).toStrictEqual({
      rows: balances.rows.slice(0, 1),
      more: true,
    })
  })
})

describe("fitParts: клітинки сторінки з полями через посилання", () => {
  const cellsOf = (n: number, bytes: number) => ({
    values: { "region_id/code": "c".repeat(bytes) },
    ...(n % 2 === 0 ? { hidden: [] } : {}),
  })
  const page = (rowBytes: number, cellBytes: number): WireReadResult => ({
    rows: [1, 2, 3, 4, 5, 6].map((n) => linkRow(n, rowBytes)),
    cells: [1, 2, 3, 4, 5, 6].map((n) => cellsOf(n, cellBytes)),
  })
  const query = linkPage({ include: undefined })

  it("рядки й клітинки ріжуться в одному місці, з клітинками в мірі", () => {
    // Самі рядки вмістились би всі: понад межу виводять лише клітинки.
    const result = page(100, 1_000_000)
    const fitted = fitOne(query, result, HASH) as Extract<
      WireReadResult,
      { rows: unknown }
    >
    expect(fitted.more).toBe(true)
    expect(fitted.rows).toStrictEqual(
      (result as { rows: unknown[] }).rows.slice(0, 4)
    )
    expect(fitted.cells).toStrictEqual(
      (result as { cells: unknown[] }).cells.slice(0, 4)
    )
    expect(responseSize(fitted)).toBeLessThanOrEqual(RESPONSE_BUDGET_BYTES)
  })

  // Обрізана відповідь за ключами виглядала б так, наче рядків не видно.
  it("значення за ключами не ріжуться: відмова", () => {
    const byKeys = {
      ...{ object: query.object, keys: [uuid(1)] },
      values: ["region_id/code"],
    } as WireReadQuery
    expect(fitOne(byKeys, page(100, 1_000_000), HASH)).toStrictEqual(TOO_LARGE)
  })

  it("найдовший префікс упритул до межі, і на байт понад неї — коротший", () => {
    const rows = [1, 2, 3].map((n) => linkRow(n, 10))
    const withCells = (last: number): WireReadResult => ({
      rows,
      cells: [cellsOf(1, 10), cellsOf(2, last), cellsOf(3, 10)],
    })
    const prefix = (last: number) => ({
      rows: rows.slice(0, 2),
      cells: [cellsOf(1, 10), cellsOf(2, last)],
      more: true,
    })
    const room = RESPONSE_BUDGET_BYTES - responseSize(prefix(0))
    expect(responseSize(prefix(room))).toBe(RESPONSE_BUDGET_BYTES)
    expect(fitOne(query, withCells(room), HASH)).toStrictEqual(prefix(room))
    expect(fitOne(query, withCells(room + 1), HASH)).toStrictEqual({
      rows: rows.slice(0, 1),
      cells: [cellsOf(1, 10)],
      more: true,
    })
  })
})
