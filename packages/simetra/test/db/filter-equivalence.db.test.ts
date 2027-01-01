import fc from "fast-check"
import {
  CommandFailure,
  FILTER_OPERATORS,
  compareRows,
  compileFilter,
  encodeRow,
  fieldInfoOf,
  filterCollator,
  filterWithinLimits,
  keysetFilter,
  nullableOf,
  runtimeCatalogSchema,
  type CommandError,
  type Filter,
  type FilterCollator,
  type FilterOperator,
  type KeysetCursor,
  type KnownVersions,
  type OrderBy,
} from "simetra/model"
import pg from "pg"
import { describe, expect, it } from "vitest"
import {
  FILTER_CASES,
  FILTER_REFUSALS,
  FILTER_ROWS,
  FILTER_TABLE_DDL,
  FILTER_VALUES,
  filterObject,
  fixtureRow,
  key,
} from "../../src/model/runtime/__tests__/filter-fixture"
import { executeRead, prepareRead } from "../../src/server/read"
import { testDatabaseName, testDatabaseUrl, withRollback } from "./connection"
import { dropTestDatabase } from "./drop-database"
import { budgetFor, propertyRun } from "../property-run"

/*
 * Еквівалентність обчислювача фільтра T4 будівнику T3 (`docs/architecture/client-data.md`
 * «Сесія й рантайм»). DB, а не юніт: множину будівника дає лише справжній Postgres — його
 * колляція, `ILIKE`, приведення `castType` і тризначна логіка. Таблиця
 * тимчасова в транзакції `withRollback`: на стеку нічого не лишається.
 */

const catalog = runtimeCatalogSchema.parse({
  format: 1,
  sortLanguage: "en-US",
  timezone: "UTC",
  platformVersion: "0.0.0-test",
  scopeKinds: false,
  snapshotHash: "filter-equivalence",
  objects: [filterObject],
})
const object = { kind: filterObject.kind, name: filterObject.name }
const info = fieldInfoOf(filterObject)
/** Мова сортування бази стека. */
const collator = filterCollator("en-US")

type Outcome = { keys: string[] } | { error: object }

const errorOf = ({ code, path, pathKind, reason }: CommandError) => ({
  code,
  ...(path === undefined ? {} : { path, pathKind }),
  ...(reason === undefined ? {} : { reason }),
})

/** Рядки читання T3 у порядку сервера: `prepareRead` + `executeRead` над клієнтом тесту. */
async function serverRows(
  client: pg.Client,
  query: { where?: Filter; orderBy?: OrderBy; limit?: number } = {},
  from = catalog
): Promise<{ rows: Record<string, unknown>[] } | { error: object }> {
  const prepared = prepareRead(from, { object, limit: 200, ...query })
  if ("error" in prepared) return { error: errorOf(prepared.error) }
  const result = await executeRead(
    prepared.object,
    prepared.plan,
    async (statement) =>
      (await client.query(statement.text, statement.params)).rows as Record<
        string,
        unknown
      >[],
    null
  )
  if ("error" in result) return { error: errorOf(result.error) }
  if (!("rows" in result)) throw new Error("a list read counted")
  // Без `known` маркерів нема.
  return { rows: result.rows as Record<string, unknown>[] }
}

const EPOCH = "a".repeat(64)

/** Сторінка одним оператором чи проходами: рядки з маркерами й кількість рядків кожного оператора. */
async function pageRead(
  client: pg.Client,
  query: { where?: Filter; orderBy: OrderBy; limit: number },
  inPasses: boolean,
  known?: KnownVersions
) {
  const prepared = prepareRead(catalog, { object, ...query }, known)
  if ("error" in prepared) throw new Error(JSON.stringify(prepared.error))
  const statements: number[] = []
  const result = await executeRead(
    prepared.object,
    prepared.plan,
    async ({ text, params }) => {
      const { rows } = await client.query<Record<string, unknown>>(text, params)
      statements.push(rows.length)
      return rows
    },
    known === undefined ? null : EPOCH,
    inPasses
  )
  if (!("rows" in result)) throw new Error("a page read answered no rows")
  return { rows: result.rows as Record<string, unknown>[], statements }
}

/** Множина ключів будівника T3. */
async function serverKeys(client: pg.Client, where?: Filter): Promise<Outcome> {
  const read = await serverRows(client, where === undefined ? {} : { where })
  if ("error" in read) return read
  return { keys: read.rows.map((row) => row.ref as string).sort() }
}

/** Множина ключів обчислювача T4 над рядками, прочитаними з бази. */
function clientKeys(
  rows: readonly Record<string, unknown>[],
  where: Filter,
  by: FilterCollator = collator
): Outcome {
  try {
    const test = compileFilter(where, info, by)
    return {
      keys: rows
        .filter(test)
        .map((row) => row.ref as string)
        .sort(),
    }
  } catch (error) {
    if (error instanceof CommandFailure) return { error: errorOf(error.error) }
    throw error
  }
}

/** Таблиця фікстури в транзакції тесту й рядки, як їх декодує читання T3. */
async function seeded(
  client: pg.Client,
  fixture: readonly Record<string, unknown>[] = FILTER_ROWS
): Promise<Record<string, unknown>[]> {
  await client.query(FILTER_TABLE_DDL)
  for (const row of fixture) {
    await client.query(
      "INSERT INTO pg_temp.filter_rows" +
        " SELECT * FROM jsonb_populate_record(null::pg_temp.filter_rows, $1::jsonb)",
      [JSON.stringify(encodeRow(filterObject, row))]
    )
  }
  const read = await serverRows(client)
  if (!("rows" in read)) throw new Error("fixture read refused")
  return read.rows
}

// Генеративні фільтри: глибина до 3, оператори `docs/architecture/data-read.md`
// «Запит читання», значення з фікстури, з `%`, `_` і діакритикою, зрідка `NULL`
// чи значення чужого типу — відмови теж мають збігтися.
const attributes = [...Object.keys(FILTER_VALUES), "tags", "payload", "memo"]
const anyValue = Object.values(FILTER_VALUES).flat()

const valueFor = (attribute: string): fc.Arbitrary<unknown> => {
  const own = FILTER_VALUES[attribute] ?? ["m"]
  return fc.oneof(
    { weight: 8, arbitrary: fc.constantFrom(...own) },
    { weight: 1, arbitrary: fc.constant(null) },
    { weight: 1, arbitrary: fc.constantFrom(...anyValue) }
  )
}

const conditionArb: fc.Arbitrary<Filter> = fc
  .tuple(
    fc.constantFrom(...attributes),
    fc.constantFrom<FilterOperator>(...FILTER_OPERATORS)
  )
  .chain(([attribute, op]): fc.Arbitrary<Filter> => {
    if (op === "isNull") return fc.constant({ attribute, op })
    const value =
      op === "in"
        ? fc.array(valueFor(attribute), { minLength: 1, maxLength: 3 })
        : valueFor(attribute)
    return value.map((v) => ({ attribute, op, value: v }))
  })

const tree = (depth: number): fc.Arbitrary<Filter> =>
  depth === 1
    ? conditionArb
    : fc.oneof(
        { weight: 3, arbitrary: conditionArb },
        {
          weight: 1,
          arbitrary: fc
            .array(tree(depth - 1), { minLength: 1, maxLength: 3 })
            .map((and): Filter => ({ and })),
        },
        {
          weight: 1,
          arbitrary: fc
            .array(tree(depth - 1), { minLength: 1, maxLength: 3 })
            .map((or): Filter => ({ or })),
        },
        {
          weight: 1,
          arbitrary: tree(depth - 1).map((not): Filter => ({ not })),
        }
      )

const EQUALITY: FilterOperator[] = ["eq", "ne", "in", "isNull"]
const ORDER: FilterOperator[] = [...EQUALITY, "lt", "lte", "gt", "gte"]
const TEXT: FilterOperator[] = [...ORDER, "contains", "startsWith"]
const PRESENCE: FilterOperator[] = ["isNull"]

/**
 * Дозволені клітинки «реквізит × оператор» — буквально, а не з таблиці T0:
 * таблицю читають обидві сторони, тож зайвий дозвіл у ній рівність не бачить.
 */
const ALLOWED: Record<string, FilterOperator[]> = {
  ref: ORDER,
  version: EQUALITY,
  name: TEXT,
  note: TEXT,
  owner: EQUALITY,
  count: ORDER,
  small: ORDER,
  big: ORDER,
  amount: ORDER,
  flag: ORDER,
  day: ORDER,
  at: ORDER,
  blob: PRESENCE,
  status: ORDER,
  subject: EQUALITY,
  link: EQUALITY,
  tags: PRESENCE,
  payload: PRESENCE,
  // Лінивий: у списковому читанні колонки немає, тож не дозволено жодного.
  memo: [],
}

/** Ключ і версія не бувають `NULL`, тож їхній `isNull` порожній за природою. */
const NEVER_NULL = [filterObject.keyName, filterObject.versionName]

/** Умови однієї клітинки: по одній на кожне значення фікстури. */
function cell(attribute: string, op: FilterOperator): Filter[] {
  if (op === "isNull") return [{ attribute, op }]
  return (FILTER_VALUES[attribute] ?? ["m"]).map((value) => ({
    attribute,
    op,
    value: op === "in" ? [value] : value,
  }))
}

/** Порядок сервера без `limit` сторінки — ключі всіх рядків. */
async function serverOrder(
  client: pg.Client,
  orderBy?: OrderBy
): Promise<string[]> {
  const read = await serverRows(
    client,
    orderBy === undefined ? {} : { orderBy }
  )
  if (!("rows" in read)) {
    throw new Error(`${JSON.stringify(orderBy)}: order refused`)
  }
  return read.rows.map((row) => row.ref as string)
}

/**
 * Порядки з NULL з обох боків, з рядками (у `name` — нічия колатора) і з
 * ключем останнім.
 */
const ORDERS: OrderBy[] = [
  ...(
    ["name", "note", "amount", "day", "at", "flag", "status"] as const
  ).flatMap((attribute) =>
    (["asc", "desc"] as const).flatMap((direction): OrderBy[] => [
      [{ attribute, direction }],
      [{ attribute, direction, nulls: "first" }],
      [{ attribute, direction, nulls: "last" }],
    ])
  ),
  [
    { attribute: "flag", direction: "desc", nulls: "last" },
    { attribute: "day", direction: "asc", nulls: "first" },
    { attribute: "ref", direction: "desc" },
  ],
  [
    { attribute: "name", direction: "asc" },
    { attribute: "ref", direction: "asc" },
  ],
  [
    { attribute: "status", direction: "desc", nulls: "last" },
    { attribute: "count", direction: "asc" },
  ],
]

/**
 * Гортає читання keyset-умовою до кінця й звіряє з порядком одного
 * нерозбитого читання: сторінка не губить і не повторює рядків.
 */
async function expectPages(
  client: pg.Client,
  count: number,
  orderBy?: OrderBy
): Promise<void> {
  const name = JSON.stringify(orderBy) ?? "default page"
  const expected = await serverOrder(client, orderBy)
  expect(new Set(expected).size, name).toBe(count)
  // Сторінка в один рядок ставить кожну пару сусідів на межу сторінок.
  for (const limit of [1, 3]) {
    const paged: string[] = []
    let where: Filter | undefined
    // Зайвий рядок понад набір — повтор: далі можна не гортати.
    while (paged.length <= count) {
      if (where !== undefined) {
        expect(filterWithinLimits(where)).toBe(true)
      }
      const page = await serverRows(client, {
        limit,
        ...(orderBy === undefined ? {} : { orderBy }),
        ...(where === undefined ? {} : { where }),
      })
      if (!("rows" in page)) throw new Error(`${name}: page refused`)
      if (page.rows.length === 0) break
      paged.push(...page.rows.map((row) => row.ref as string))
      const last = page.rows[page.rows.length - 1]!
      where = keysetFilter(
        orderBy ?? [],
        { values: last, key: last.ref as string, direction: "after" },
        "ref",
        nullableOf(info)
      )
    }
    expect(paged, `${name}, limit ${limit}`).toEqual(expected)
  }
}

/** База прогону з мовою сортування `language`; після `fn` її видалено. */
async function inDatabaseOf(
  language: string,
  fn: (client: pg.Client) => Promise<void>
): Promise<void> {
  const name = testDatabaseName("sort")
  const admin = new pg.Client({ connectionString: testDatabaseUrl() })
  await admin.connect()
  try {
    // Без `LOCALE` база бере `LC_COLLATE` кластера: для ICU важить лише `ICU_LOCALE`.
    await admin.query(
      `CREATE DATABASE ${admin.escapeIdentifier(name)} TEMPLATE template0` +
        ` LOCALE_PROVIDER icu ICU_LOCALE ${admin.escapeLiteral(language)}`
    )
    const url = new URL(testDatabaseUrl())
    url.pathname = `/${name}`
    await withRollback(async (client) => {
      const { rows } = await client.query(
        "SELECT datlocprovider AS provider, datlocale AS locale" +
          " FROM pg_database WHERE datname = current_database()"
      )
      expect(rows).toEqual([{ provider: "i", locale: language }])
      await fn(client)
    }, url.href)
  } finally {
    try {
      await dropTestDatabase(admin, name)
    } finally {
      await admin.end()
    }
  }
}

const named = (names: readonly string[]) =>
  names.map((name, i) => fixtureRow(i + 1, { name }))

describe("T4 filter evaluator against the T3 read builder", () => {
  it(
    "selects the same keys as the builder on fixtures and generated filters",
    async () => {
      await withRollback(async (client) => {
        // Обчислювач порівнює рядки колатором en-US — колляцією бази (читання даних «Запит читання»).
        const { rows: collation } = await client.query(
          "SELECT datlocprovider AS provider, datlocale AS locale" +
            " FROM pg_database WHERE datname = current_database()"
        )
        expect(collation).toEqual([{ provider: "i", locale: "en-US" }])
        const rows = await seeded(client)
        expect(rows).toHaveLength(FILTER_ROWS.length)
        const keyOf = (n: number) => FILTER_ROWS[n - 1]!.ref as string

        for (const [name, filter, expected] of FILTER_CASES) {
          const server = await serverKeys(client, filter)
          expect(server, name).toEqual({ keys: expected.map(keyOf).sort() })
          expect(clientKeys(rows, filter), name).toEqual(server)
        }
        for (const [name, filter, error] of FILTER_REFUSALS) {
          const server = await serverKeys(client, filter)
          expect(server, name).toEqual({ error })
          expect(clientKeys(rows, filter), name).toEqual(server)
        }

        // Кожен прогін — під точкою збереження: помилка драйвера в одному
        // фільтрі не перериває транзакцію й не отруює звуження контрприкладу.
        await fc.assert(
          fc.asyncProperty(tree(3), async (filter) => {
            await client.query("SAVEPOINT filter_case")
            try {
              expect(clientKeys(rows, filter)).toEqual(
                await serverKeys(client, filter)
              )
            } finally {
              await client.query("ROLLBACK TO SAVEPOINT filter_case")
            }
          }),
          propertyRun("filter-equivalence", { seed: 1, runs: 200 })
        )
      })
    },
    budgetFor(5_000, 200)
  )

  // Збережене значення займає всю колонку, а операнд довший на символ: обрізання
  // параметра до довжини колонки дало б тут хибний збіг.
  it("takes a text longer than the column as a value no row equals", async () => {
    await withRollback(async (client) => {
      const full = "abcdefghijklmnopqrst"
      const rows = await seeded(client, [
        ...named([full, "zz"]),
        fixtureRow(3, { name: null }),
      ])
      const value = `${full}u`
      for (const [op, expected] of [
        ["eq", []],
        ["in", []],
        ["contains", []],
        ["startsWith", []],
        ["ne", [1, 2]],
        ["lt", [1]],
        ["lte", [1]],
        ["gt", [2]],
        ["gte", [2]],
      ] as const) {
        const where: Filter = {
          attribute: "name",
          op,
          value: op === "in" ? [value] : value,
        }
        const server = await serverKeys(client, where)
        expect(server, op).toEqual({ keys: expected.map(key) })
        expect(clientKeys(rows, where), op).toEqual(server)
      }
    })
  })

  // Перебір, а не вибірка: генератор вище клітинку може й не витягти.
  it("judges every attribute × operator cell as the builder does", async () => {
    await withRollback(async (client) => {
      const rows = await seeded(client)
      expect(Object.keys(ALLOWED).sort()).toEqual(
        [
          filterObject.keyName,
          filterObject.versionName,
          ...filterObject.attributes.map((a) => a.name),
        ].sort()
      )
      for (const [attribute, allowed] of Object.entries(ALLOWED)) {
        for (const op of FILTER_OPERATORS) {
          const label = `${attribute} ${op}`
          if (!allowed.includes(op)) {
            const filter = cell(attribute, op)[0]!
            const server = await serverKeys(client, filter)
            // Відмова саме таблиці, а не значення: інакше зайвий дозвіл у
            // ній лишився б зеленим на значенні чужого типу.
            expect(server, label).toMatchObject({
              error: {
                code: "command.invalid",
                path: allowed.length === 0 ? "where.attribute" : "where.op",
              },
            })
            expect(clientKeys(rows, filter), label).toEqual(server)
            continue
          }
          let selected = 0
          for (const filter of cell(attribute, op)) {
            const name = JSON.stringify(filter)
            const server = await serverKeys(client, filter)
            expect(server, name).toHaveProperty("keys")
            expect(clientKeys(rows, filter), name).toEqual(server)
            selected += (server as { keys: string[] }).keys.length
          }
          if (op === "isNull" && NEVER_NULL.includes(attribute)) {
            expect(selected, label).toBe(0)
          } else {
            expect(selected, label).toBeGreaterThan(0)
          }
        }

        // Сортується те, чому дозволено `lt`: keyset-умова сторінки порівнює
        // за полями `orderBy`.
        const orderBy: OrderBy = [{ attribute, direction: "asc" }]
        const server = await serverRows(client, { orderBy })
        let refused: object | undefined
        try {
          compareRows(orderBy, info, "ref", collator)
        } catch (error) {
          if (!(error instanceof CommandFailure)) throw error
          refused = { error: errorOf(error.error) }
        }
        if (allowed.includes("lt")) {
          expect(server, attribute).toHaveProperty("rows")
          expect(refused, attribute).toBeUndefined()
        } else {
          expect(server, attribute).toMatchObject({
            error: {
              code: "command.invalid",
              path: "orderBy.0.attribute",
            },
          })
          expect(refused, attribute).toEqual(server)
        }
      }
    })
  })

  // Порядок `full` (компаратор) і порядок `window` (`ORDER BY` бази) мають
  // збігатися, з NULL з обох боків і з рядками.
  it("orders like ORDER BY", async () => {
    await withRollback(async (client) => {
      const rows = await seeded(client)
      for (const orderBy of ORDERS) {
        const expected = [...rows]
          .sort(compareRows(orderBy, info, "ref", collator))
          .map((row) => row.ref as string)
        expect(
          await serverOrder(client, orderBy),
          JSON.stringify(orderBy)
        ).toEqual(expected)
      }
    })
  })

  // Сторінка проходами — та сама, що одним сортуванням: тризначну логіку умови на
  // порожньому полі судить лише база. У фікстурі `count` має 6 рядків і 10 порожніх.
  describe("a page in passes equals one sort", () => {
    const count = (op: FilterOperator, value?: unknown): Filter => ({
      attribute: "count",
      op,
      ...(value === undefined ? {} : { value }),
    })
    const name = (op: FilterOperator, value: unknown): Filter => ({
      attribute: "name",
      op,
      value,
    })
    const last: OrderBy = [
      { attribute: "count", direction: "desc", nulls: "last" },
      { attribute: "ref", direction: "desc" },
    ]
    const first: OrderBy = [
      { attribute: "count", direction: "asc", nulls: "first" },
      { attribute: "ref", direction: "asc" },
    ]
    /** Умова й кількість рядків, що їй відповідають: зі значенням і порожніх. */
    const CONDITIONS: [Filter | undefined, number, number][] = [
      [undefined, 6, 10],
      [count("gt", 1), 2, 0],
      [{ not: count("gt", 1) }, 4, 0],
      [{ not: { not: count("gt", 1) } }, 2, 0],
      [count("ne", 1), 3, 0],
      [count("in", [1, 9]), 4, 0],
      [{ not: count("in", [1, 9]) }, 2, 0],
      [count("isNull"), 0, 10],
      [{ not: count("isNull") }, 6, 0],
      [{ or: [count("isNull"), count("lt", 9)] }, 4, 10],
      [{ and: [count("isNull"), count("eq", 1)] }, 0, 0],
      [{ or: [count("gt", 1), name("gte", "e")] }, 3, 5],
      [{ not: { or: [count("gt", 1), name("gte", "e")] } }, 3, 0],
      [{ not: { and: [count("gt", 1), name("gte", "e")] } }, 6, 4],
      [{ not: { and: [count("isNull"), name("gte", "e")] } }, 6, 4],
      [{ and: [{ not: count("eq", 1) }, name("lt", "e")] }, 3, 0],
    ]

    it.each([
      ["values first", last],
      ["empty first", first],
    ])("under conditions on the order field, %s", async (_, orderBy) => {
      await withRollback(async (client) => {
        await seeded(client)
        for (const [where, values, empty] of CONDITIONS) {
          for (const limit of [1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 200]) {
            const label = `${JSON.stringify(where)}, limit ${limit}`
            const query = {
              orderBy,
              limit,
              ...(where === undefined ? {} : { where }),
            }
            const one = await pageRead(client, query, false)
            const two = await pageRead(client, query, true)
            expect(two.rows, label).toEqual(one.rows)
            // Фікстура справді має обидві половини умови.
            if (limit === 200)
              expect(
                [
                  one.rows.filter((r) => r.count !== null).length,
                  one.rows.filter((r) => r.count === null).length,
                ],
                label
              ).toEqual([values, empty])
          }
        }
      })
    })

    it("asks the second pass for the rest of the page only", async () => {
      await withRollback(async (client) => {
        await seeded(client)
        const statements = async (orderBy: OrderBy, limit: number) =>
          (await pageRead(client, { orderBy, limit }, true)).statements
        expect(await statements(last, 5)).toEqual([5])
        expect(await statements(last, 6)).toEqual([6])
        expect(await statements(last, 7)).toEqual([6, 1])
        expect(await statements(first, 10)).toEqual([10])
        expect(await statements(first, 11)).toEqual([10, 1])
      })
    })

    it("by the keyset pages forward and back, with known rows", async () => {
      await withRollback(async (client) => {
        const rows = await seeded(client)
        // Кожен третій ключ клієнт має застарілим: рядок іде цілим, не маркером.
        const known: KnownVersions = {
          epoch: EPOCH,
          keys: rows.map((r) => r.ref as string),
          versions: rows.map((r, i) =>
            String((r.version as number) + (i % 3 === 0 ? 1 : 0))
          ),
        }
        const sorted = (
          await pageRead(client, { orderBy: last, limit: 200 }, false)
        ).rows
        expect(sorted).toHaveLength(16)
        const crossed = new Set<string>()
        for (const row of sorted) {
          for (const direction of ["after", "before"] as const) {
            const cursor: KeysetCursor = {
              values: row,
              key: row.ref as string,
              direction,
            }
            const where = keysetFilter(last, cursor, "ref", nullableOf(info))
            const query = {
              where,
              orderBy: direction === "after" ? last : first,
              limit: 4,
            }
            const label = `${direction} ${String(row.ref)}`
            const one = await pageRead(client, query, false, known)
            const two = await pageRead(client, query, true, known)
            expect(two.rows, label).toEqual(one.rows)
            if (two.statements.length === 2 && !two.statements.includes(0))
              crossed.add(direction)
          }
        }
        expect([...crossed]).toEqual(["after", "before"])
      })
    })
  })

  // Очікуваний порядок — з одного нерозбитого читання сервера, а не з
  // `compareRows`: тут судиться keyset-умова, а не компаратор. `undefined` —
  // типова сторінка без `orderBy`.
  it("pages by keyset to the end without loss or duplicates", async () => {
    await withRollback(async (client) => {
      const rows = await seeded(client)
      for (const orderBy of [undefined, ...ORDERS]) {
        await expectPages(client, rows.length, orderBy)
      }
    })
  })

  // Хост, старший за базу: першого значення в його каталозі немає, тож рядка з
  // ним читання не розбере й відмовляє. Місце `NULL` прибрало б рядок з умови, і
  // відповідь без нього була б мовчки неповною.
  it("does not leave out a row with a label the catalog does not know", async () => {
    const older = structuredClone(catalog)
    const known = older.objects[0]!.attributes.find((a) => a.name === "status")!
    known.enumValues = known.enumValues!.slice(1)
    await withRollback(async (client) => {
      await seeded(client)
      const read = (op: "gt" | "lte") =>
        serverRows(
          client,
          { where: { attribute: "status", op, value: "Alpha" } },
          older
        )
      // Невідоме Mid стоїть після відомих Zulu й Alpha.
      await expect(read("gt")).rejects.toMatchObject({
        error: { code: "command.internal" },
      })
      const known = await read("lte")
      if (!("rows" in known)) throw new Error("read refused")
      expect(known.rows.map((row) => row.ref)).toEqual([key(1), key(2)])
    })
  })

  // База з іншою мовою, ніж у стека: `en-US` на обох боках не показав би, що
  // мова аргументу доходить до порівняння. Кирилиця перед латиницею — лише в `uk`.
  it("orders and pages like a database whose sort language is uk", async () => {
    await inDatabaseOf("uk", async (client) => {
      const sorted = [
        "гай",
        "Гай",
        "гора",
        "ґанок",
        "ґрунт",
        "єнот",
        "Ірпінь",
        "їжак",
        "йод",
        "юрта",
        "apple",
        "zebra",
      ]
      const rows = await seeded(client, named([...sorted].reverse()))
      const names = new Map(rows.map((row) => [row.ref, row.name]))
      const uk = filterCollator("uk")
      for (const direction of ["asc", "desc"] as const) {
        const orderBy: OrderBy = [{ attribute: "name", direction }]
        const server = await serverOrder(client, orderBy)
        expect(server.map((ref) => names.get(ref))).toEqual(
          direction === "asc" ? sorted : [...sorted].reverse()
        )
        expect(
          [...rows]
            .sort(compareRows(orderBy, info, "ref", uk))
            .map((row) => row.ref)
        ).toEqual(server)
        await expectPages(client, rows.length, orderBy)
      }
      for (const value of sorted) {
        const where: Filter = { attribute: "name", op: "gt", value }
        expect(clientKeys(rows, where, uk), value).toEqual(
          await serverKeys(client, where)
        )
      }
    })
  })

  // Згортання регістру теж залежить від мови бази: у `tr` мала від `I` — `ı`.
  it("folds case like a database whose sort language is tr", async () => {
    await inDatabaseOf("tr", async (client) => {
      const rows = await seeded(
        client,
        named(["ISTANBUL", "İSTANBUL", "istanbul", "ısı"])
      )
      const tr = filterCollator("tr")
      for (const op of ["contains", "startsWith"] as const) {
        for (const [value, expected] of [
          ["is", [2, 3]],
          ["IS", [1, 4]],
        ] as const) {
          const where: Filter = { attribute: "name", op, value }
          const server = await serverKeys(client, where)
          expect(server, `${op} ${value}`).toEqual({ keys: expected.map(key) })
          expect(clientKeys(rows, where, tr), `${op} ${value}`).toEqual(server)
        }
      }
    })
  })
})
