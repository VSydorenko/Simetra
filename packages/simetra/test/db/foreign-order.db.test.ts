import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  keysetFilter,
  nullsFirstOf,
  type KeysetCursor,
  type KnownMarker,
  type KnownVersions,
  type ObjectFilter,
  type OrderBy,
  type ReadCells,
  type RuntimeCatalog,
} from "simetra/model"
import {
  LANGUAGES_TABLE,
  ROLE_FILE,
  adminRoles,
  catalog as catalogObject,
  compileRights,
  grant,
  languagesLayer,
  objects,
  policyDomain,
  refAttribute,
  role,
  type Layer,
} from "../../src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../src/compiler/__tests__/helpers"
import { buildRuntimeCatalog } from "../../src/compiler/runtime-catalog"
import { executeRead, prepareRead } from "../../src/server/read"
import type { ReadRole } from "../../src/server/read-foreign"
import { signUp } from "./auth"
import { claimsFor, queryAs } from "./connection"
import {
  assignmentRow,
  deploy,
  describeTransaction,
  insert,
  profileLayer,
} from "./rights-seed"

/**
 * Порядок, відбір і клітинки за полем через посилання (спека динамічних списків
 * §5.1, §6) під згенерованими політиками й роллю запиту: яких рядків цілі
 * людина не бачить, вирішує лише RLS, а які таблиці й колонки закрито гостеві —
 * лише гранти. Текст оператора тримає `read-foreign.test.ts`.
 *
 * Засів: читач бачить усі `Deal`, а `Client` і `Person` — лише опубліковані.
 */

const READER_ID = uuid(9700)
const LIST = { kind: "Catalog", name: "Deal" }
const BOARD = { kind: "Catalog", name: "Board" }
const target = (name: string) => ({ kind: "Catalog", name })
const SEEN = { role: "authenticated", published: true }
const integer = (id: number, name: string) => ({
  ...{ id: uuid(id), name, physicalName: name, type: "Integer" },
})

function dealLayer(): Layer {
  const file = (name: string) => `catalogs/${name}/${name}.meta.json`
  const numbering = { autonumber: false }
  const entry = (id: number, name: string, rest: object = {}) => ({
    [file(name)]: catalogObject(uuid(id), name, name.toLowerCase(), {
      numbering,
      ...rest,
    }),
  })
  const scope = "none"
  return {
    ...entry(9710, "Person", { publicRead: SEEN }),
    ...entry(9720, "Client", {
      publicRead: SEEN,
      attributes: [
        integer(9721, "rank"),
        refAttribute(9722, "owner", "owner_id", target("Person")),
      ],
    }),
    ...entry(9730, "Deal", {
      attributes: [
        integer(9731, "amount"),
        refAttribute(9732, "client", "client_id", target("Client")),
      ],
    }),
    // Гість: чотири цілі з різним читанням.
    ...entry(9740, "Secret", { scope }),
    ...entry(9750, "Tag", {
      scope,
      publicRead: "anon",
      attributes: [refAttribute(9751, "secret", "secret_id", target("Secret"))],
    }),
    ...entry(9760, "News", {
      scope,
      publicRead: { role: "anon", published: true },
    }),
    ...entry(9770, "Board", {
      scope,
      publicRead: "anon",
      attributes: [
        refAttribute(9771, "secret", "secret_id", target("Secret")),
        refAttribute(9772, "tag", "tag_id", target("Tag")),
        refAttribute(9773, "news", "news_id", target("News")),
        refAttribute(9774, "language", "language_id", target("Languages")),
      ],
    }),
    [ROLE_FILE("DealReader")]: role(
      READER_ID,
      "DealReader",
      { scopeKind: "org" },
      { grants: [grant(objects(["Catalog", "Deal"]), ["read"], "any")] }
    ),
  }
}

/** Клієнт засіву: ранг, власник і чи його видно. */
const CLIENTS: [
  name: string,
  rank: number | null,
  owner: string | null,
  isSeen: boolean,
][] = [
  ["Alfa", 3, "Ann", true],
  ["Beta", null, "Cid", true],
  ["Gamma", 1, null, true],
  // Клієнта видно, а власника — ні.
  ["Delta", 2, "Bob", true],
  ["Hidden one", 2, "Ann", false],
  ["Hidden two", null, "Bob", false],
]
const PEOPLE: [name: string, isSeen: boolean][] = [
  ["Ann", true],
  ["Bob", false],
  ["Cid", true],
  ["Dan", false],
]
const DEALS = 45

interface Page {
  keys: string[]
  cells: ReadCells[]
}

describe("a list by fields through references", () => {
  const tx = describeTransaction()
  let catalog: RuntimeCatalog
  let reader: string
  const ids: Record<string, string> = {}

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(adminRoles(), languagesLayer(), dealLayer(), profileLayer())
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    catalog = buildRuntimeCatalog(result.model!)
    const client = await tx.open()
    await deploy(client, result.model!)
    reader = await signUp(client)
    const add = async (
      key: string,
      table: string,
      values: Record<string, unknown>
    ) => {
      ids[key] = randomUUID()
      await insert(client, table, { id: ids[key], ...values })
    }
    await add("org", "organization", {})
    const org_id = ids.org
    await add("member", "org_member", { org_id, user_id: reader })
    await insert(client, "org_role_assignments", {
      org_id,
      ...assignmentRow(ids.member!, { archetype: READER_ID }),
    })
    for (const [description, published] of PEOPLE)
      await add(description, "person", { org_id, description, published })
    for (const [description, rank, owner, published] of CLIENTS)
      await add(description, "client", {
        ...{ org_id, description, rank, published },
        owner_id: owner === null ? null : ids[owner],
      })
    for (let i = 0; i < DEALS; i++) {
      const name = CLIENTS[i % (CLIENTS.length + 1)]?.[0]
      await add(`deal ${i}`, "deal", {
        ...{ org_id, amount: i % 4 === 0 ? null : i % 4 },
        client_id: name === undefined ? null : ids[name],
      })
    }
    await add("secret", "secret", { description: "Secret" })
    await add("tag", "tag", { description: "Tag", secret_id: ids.secret })
    await add("bare", "tag", { description: "Tag" })
    await add("news", "news", { description: "News", published: true })
    await add("draft", "news", { description: "Draft", published: false })
    // Основна мова стає опублікованою одразу, решта починає з чернетки.
    await add("uk", LANGUAGES_TABLE, {
      ...{ code: "uk", description: "uk", state: "published" },
      is_primary: true,
    })
    await add("de", LANGUAGES_TABLE, { code: "de", description: "de" })
    for (const [key, tag, news, language] of [
      ["full", "tag", "news", "uk"],
      ["drafts", "bare", "draft", "de"],
    ] as const)
      await add(key, "board", {
        ...{ secret_id: ids.secret, tag_id: ids[tag] },
        ...{ news_id: ids[news], language_id: ids[language] },
      })
    await add("empty", "board", {})
  }, 180_000)

  afterAll(() => tx.close())

  /** Читання роллю запиту: як частина пакета, оператор за оператором. */
  const answer = async (
    query: object,
    as: ReadRole = "user",
    known?: KnownVersions
  ) => {
    const prepared = prepareRead(
      catalog,
      { object: LIST, ...query },
      known,
      undefined,
      as
    )
    if ("error" in prepared) throw new Error(JSON.stringify(prepared.error))
    const [purpose, claims] =
      as === "guest"
        ? (["anonymous", claimsFor("anonymous")] as const)
        : (["user", claimsFor("user", reader)] as const)
    return executeRead(
      prepared.object,
      prepared.plan,
      async ({ text, params }) => {
        const result = await queryAs(tx.client(), purpose, claims, text, params)
        if ("code" in result) throw new Error(`refused: ${result.code}`)
        return result.rows
      },
      // Епоху бази тут заміняє епоха того, що клієнт тримає: маркери можливі.
      known?.epoch ?? null
    )
  }
  const page = async (query: object, as?: ReadRole): Promise<Page> => {
    const result = await answer(query, as)
    if (!("rows" in result)) throw new Error("not rows")
    return {
      keys: result.rows.map((row) => (row as { ref: string }).ref),
      cells: result.cells ?? [],
    }
  }
  const nameOf = (key: string) =>
    Object.entries(ids).find(([, id]) => id === key)?.[0]
  const stateOf = ({ values, hidden }: ReadCells, field: string) =>
    hidden?.includes(field) === true ? "no access" : values[field]

  // ------------------------------------------------------------- обхід

  /** Повний порядок — з прапорців засіву, без RLS і без оператора платформи. */
  const wholeOrder = async (orderBy: OrderBy): Promise<string[]> => {
    const client = "(c.id IS NOT NULL AND NOT c.published)"
    const owner = `(${client} OR (p.id IS NOT NULL AND NOT p.published))`
    const columns: Record<string, [value: string, hidden: string]> = {
      amount: ["d.amount", "false"],
      "client.description": ["c.description", client],
      "client.rank": ["c.rank", client],
      "client.owner.description": ["p.description", owner],
    }
    const terms = orderBy.flatMap((entry) => {
      const [value, hidden] = columns[entry.attribute]!
      const away = nullsFirstOf(entry) ? "-1" : "1"
      return [
        `${away} * CASE WHEN ${hidden} THEN 2 WHEN ${value} IS NULL THEN 1 ELSE 0 END`,
        `CASE WHEN NOT ${hidden} THEN ${value} END ${entry.direction}`,
      ]
    })
    const { rows } = await tx.client().query<{ id: string }>(
      `SELECT d.id FROM public.deal d
       LEFT JOIN public.client c ON c.id = d.client_id
       LEFT JOIN public.person p ON p.id = c.owner_id
       ORDER BY ${terms.join(", ")}, d.id`
    )
    return rows.map(({ id }) => id)
  }
  const isForeign = (name: string) => name.includes(".")
  const keyBy = (direction: "asc" | "desc") => ({ attribute: "ref", direction })
  const mirrored = (orderBy: OrderBy): OrderBy => [
    ...orderBy.map((entry): OrderBy[number] => ({
      attribute: entry.attribute,
      direction: entry.direction === "asc" ? "desc" : "asc",
      nulls: nullsFirstOf(entry) ? "last" : "first",
    })),
    keyBy("desc"),
  ]

  const walk = async (
    orderBy: OrderBy,
    limit: number,
    direction: KeysetCursor["direction"]
  ) => {
    const keys: string[] = []
    const borders: ReadCells[] = []
    let where: ObjectFilter | undefined
    const order = direction === "after" ? orderBy : mirrored(orderBy)
    const own = new Map<string, unknown>()
    for (;;) {
      const result = await answer({
        orderBy: order,
        limit,
        ...(where === undefined ? {} : { where }),
      })
      if (!("rows" in result)) throw new Error("not rows")
      const rows = result.rows as { ref: string; amount: number | null }[]
      keys.push(...rows.map(({ ref }) => ref))
      for (const { ref, amount } of rows) own.set(ref, amount)
      // Обхід, що ходить по колу, не має висіти.
      if (rows.length < limit || keys.length > DEALS) break
      const { ref, amount } = rows.at(-1)!
      const cells = result.cells!.at(-1)!
      borders.push(cells)
      where = keysetFilter(
        orderBy,
        {
          ...cells,
          values: { ...cells.values, amount },
          key: ref,
          direction,
        },
        "ref",
        () => true,
        isForeign
      )
    }
    return {
      keys: direction === "after" ? keys : keys.reverse(),
      borders,
    }
  }

  const by = (
    attribute: string,
    direction: "asc" | "desc",
    nulls?: "first" | "last"
  ): OrderBy[number] => ({
    ...{ attribute, direction },
    ...(nulls === undefined ? {} : { nulls }),
  })
  it.each<[string, OrderBy]>([
    ["a name, asc", [by("client.description", "asc", "last")]],
    ["a name, desc", [by("client.description", "desc", "last")]],
    ["a name, desc, the default place", [by("client.description", "desc")]],
    ["a field with empty values, desc", [by("client.rank", "desc", "last")]],
    ["the empty first, asc", [by("client.rank", "asc", "first")]],
    ["two references", [by("client.owner.description", "desc", "last")]],
    [
      "a foreign field, then an own one",
      [by("client.rank", "asc", "last"), by("amount", "desc", "last")],
    ],
    [
      "an own field, then two foreign ones",
      [
        by("amount", "asc", "last"),
        by("client.owner.description", "asc", "last"),
        by("client.rank", "desc", "first"),
      ],
    ],
  ])(
    "pages by %s are the whole order, both ways",
    async (_, orderBy) => {
      const whole = await wholeOrder(orderBy)
      expect(whole).toHaveLength(DEALS)
      for (const limit of [1, 7, 50])
        for (const direction of ["after", "before"] as const) {
          const { keys, borders } = await walk(orderBy, limit, direction)
          expect(keys, `${limit} ${direction}`).toEqual(whole)
          // Схований рядок стояв рівно на межі: інакше його курсор не перевірено.
          if (limit < 50)
            expect(
              borders.some(({ hidden }) => hidden !== undefined),
              `${limit} ${direction}`
            ).toBe(true)
        }
    },
    60_000
  )

  it("puts values, then the empty, then no access", async () => {
    const states = async (orderBy: OrderBy) => {
      const { cells } = await page({ orderBy, limit: 50 })
      const all = cells.map((one) => stateOf(one, orderBy[0]!.attribute))
      return all.filter((state, i) => state !== all[i - 1])
    }
    const rank = (...rest: ["asc" | "desc", ("first" | "last")?]) =>
      states([by("client.rank", ...rest)])
    expect(await rank("asc", "last")).toEqual([1, 2, 3, null, "no access"])
    expect(await rank("desc", "last")).toEqual([3, 2, 1, null, "no access"])
    expect(await rank("desc")).toEqual(["no access", null, 3, 2, 1])
    expect(
      await states([by("client.owner.description", "asc", "last")])
    ).toEqual(["Ann", "Cid", null, "no access"])
  })

  // Маркер несе лише позицію, а клітинки й `include` ідуть поруч: сторінка з
  // тим, що клієнт уже тримає, мусить дорівнювати звичайній.
  it.each([0, 7])(
    "a page with known rows equals the plain read, offset %i",
    async (offset) => {
      const query = {
        orderBy: [by("client.rank", "asc", "last")],
        include: ["client"],
        limit: 50,
        offset,
      }
      const plain = await answer(query)
      if (!("rows" in plain)) throw new Error("not rows")
      const rows = plain.rows as { ref: string; version: number }[]
      const held = rows.filter((_, i) => i % 2 === 0)
      const conditional = await answer(query, "user", {
        epoch: "a".repeat(64),
        keys: held.map(({ ref }) => ref),
        versions: held.map(({ version }) => String(version)),
      })
      if (!("rows" in conditional)) throw new Error("not rows")
      const received = conditional.rows as (
        (typeof rows)[number] | KnownMarker
      )[]
      expect(received.map((row) => "known" in row)).toEqual(
        rows.map((_, i) => i % 2 === 0)
      )
      expect({
        ...conditional,
        rows: received.map((row) =>
          "known" in row ? { ...held[row.known]!, ...row.copies } : row
        ),
      }).toEqual(plain)
      // Серед маркерів є і клітинка без доступу, і звичайна.
      expect(plain.cells).toHaveLength(DEALS - offset)
      expect(
        new Set(
          plain.cells!.flatMap(({ hidden }, i) =>
            i % 2 === 0 ? [hidden !== undefined] : []
          )
        )
      ).toEqual(new Set([true, false]))
      expect(plain.included?.["Catalog.Client"]?.length).toBeGreaterThan(0)
    }
  )

  // ------------------------------------------------- схованого не видно

  const leaves = (
    attribute: string,
    values: unknown[],
    ops: string[]
  ): object[] => [
    { attribute, op: "isNull" },
    { attribute, op: "isHidden" },
    { attribute, op: "in", value: values },
    ...ops.flatMap((op) => values.map((value) => ({ attribute, op, value }))),
  ]
  const conditions = () => {
    const text = ["eq", "ne", "contains", "startsWith", "gt", "lte"]
    return [
      ...leaves("client.description", ["Hidden one", "Renamed"], text),
      ...leaves("client.rank", [2, 9], ["eq", "ne", "gt", "lte"]),
      ...leaves("client.owner", [ids.Bob, ids.Dan], ["eq", "ne"]),
      ...leaves("client.owner.description", ["Bob", "Dan"], text),
    ]
  }

  it("a hidden value changes no answer", async () => {
    const client = tx.client()
    const queries = [
      ...conditions().flatMap((leaf) =>
        [leaf, { not: leaf }].flatMap((where) => [
          { where, limit: 50 },
          { where, count: true },
        ])
      ),
      ...["client.description", "client.rank", "client.owner.description"]
        .flatMap((name) => [by(name, "asc"), by(name, "desc", "last")])
        .map((entry) => ({ orderBy: [entry], limit: 50 })),
    ]
    const answers = async () => {
      const all: string[] = []
      for (const query of queries) all.push(JSON.stringify(await answer(query)))
      return all
    }
    const stored = async () =>
      (
        await client.query(
          "SELECT description, rank, owner_id FROM public.client ORDER BY id"
        )
      ).rows
    const before = [await answers(), await stored()] as const
    await client.query("SAVEPOINT other_hidden")
    try {
      await client.query(
        `UPDATE public.client SET description = 'Renamed', rank = CASE WHEN rank IS NULL THEN 9 END, owner_id = NULL
         WHERE NOT published`
      )
      // Клієнта видно, а сховано саме його власника.
      await client.query(
        "UPDATE public.client SET owner_id = $1 WHERE owner_id = $2 AND published",
        [ids.Dan, ids.Bob]
      )
      expect(await stored()).not.toEqual(before[1])
      expect(await answers()).toEqual(before[0])
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT other_hidden")
    }
  }, 120_000)

  it("only isHidden accepts a hidden row, and its cell has no value", async () => {
    let hiddenRows = 0
    for (const leaf of conditions()) {
      const { attribute, op } = leaf as { attribute: string; op: string }
      const isAsked = op === "isHidden"
      for (const where of [leaf, { not: leaf }]) {
        const { cells } = await page({ where, limit: 50 })
        const isMatch = isAsked && where === leaf
        for (const cell of cells) {
          const isHidden = stateOf(cell, attribute) === "no access"
          if (isHidden) expect(cell.values[attribute]).toBeNull()
          expect(isHidden, JSON.stringify(where)).toBe(isMatch)
          if (isHidden) hiddenRows++
        }
        if (isAsked)
          expect(await answer({ where, count: true })).toEqual({
            count: cells.length,
          })
      }
    }
    expect(hiddenRows).toBeGreaterThan(0)
  }, 60_000)

  // --------------------------------------------------------------- гість

  const FIELDS = [
    "secret.description",
    "tag.description",
    "news.description",
    "language.code",
    "language.isPrimary",
    // Закрита не перша ціль шляху: тег гість читає, секрет за ним — ні.
    "tag.secret.description",
  ]
  it("a guest gets the list, and no access to what is closed", async () => {
    const rows = async (query: object) => {
      const { keys, cells } = await page({ object: BOARD, ...query }, "guest")
      return Object.fromEntries(
        keys.map((key, i) => [
          nameOf(key),
          FIELDS.filter((f) => f in cells[i]!.values).map((f) =>
            stateOf(cells[i]!, f)
          ),
        ])
      )
    }
    const NO = "no access"
    const expected = {
      full: [NO, "Tag", "News", "uk", NO, NO],
      // Чернетку й мову в стані чернетки ховають політики.
      drafts: [NO, "Tag", NO, NO, NO, null],
      empty: [null, null, null, null, null, null],
    }
    // Один запит по всіх полях, тоді кожне поле в порядку, відборі й лічильнику.
    const where = {
      or: FIELDS.flatMap((attribute) => [
        { attribute, op: "isNull" },
        { attribute, op: "isHidden" },
      ]),
    }
    expect(await rows({ where, limit: 9 })).toEqual(expected)
    for (const [i, attribute] of FIELDS.entries()) {
      expect(await rows({ orderBy: [by(attribute, "asc")], limit: 9 })).toEqual(
        Object.fromEntries(
          Object.entries(expected).map(([key, states]) => [key, [states[i]]])
        )
      )
      const hidden = Object.values(expected).filter((s) => s[i] === NO).length
      expect(
        await answer(
          { object: BOARD, count: true, where: { attribute, op: "isHidden" } },
          "guest"
        )
      ).toEqual({ count: hidden })
    }
  })

  it("the grants of a guest are those the server judges by", async () => {
    const guest = async (column: string, table: string) => {
      const result = await queryAs(
        tx.client(),
        "anonymous",
        claimsFor("anonymous"),
        `SELECT ${column} AS v FROM public.${table}`
      )
      return "code" in result ? result.code : result.rows.map(({ v }) => v)
    }
    expect(await guest("description", "secret")).toBe("42501")
    expect(await guest("description", "tag")).toEqual(["Tag", "Tag"])
    expect(await guest("description", "news")).toEqual(["News"])
    expect(await guest("code", LANGUAGES_TABLE)).toEqual(["uk"])
    expect(await guest("is_primary", LANGUAGES_TABLE)).toBe("42501")
    // Суд, що дав би гостеві все, коштував би йому списку.
    const query = { object: BOARD, ...{ orderBy: [by(FIELDS[0]!, "asc")] } }
    const open = prepareRead(catalog, { ...query, limit: 9 })
    if ("error" in open || open.plan.known !== undefined)
      throw new Error("no plain statement")
    const { text, params } = open.plan.statement
    expect(
      await queryAs(
        tx.client(),
        "anonymous",
        claimsFor("anonymous"),
        text,
        params
      )
    ).toEqual({ code: "42501" })
  })
})
