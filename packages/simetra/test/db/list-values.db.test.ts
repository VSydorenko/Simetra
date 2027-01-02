import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  catalogIndex,
  readQueryToWire,
  readResultFromWire,
  wireReadPartsResultSchema,
  type MetadataRef,
  type ReadQuery,
  type ReadQueryValue,
  type RuntimeCatalog,
  type SessionClaims,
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
import { createDataHandler } from "../../src/server/data-handler"
import { executeRead, prepareRead, renderKnown } from "../../src/server/read"
import type { ReadRole } from "../../src/server/read-foreign"
import type { CommandRuntime } from "../../src/server/runtime"
import { signUp } from "./auth"
import { claimsFor, queryAs } from "./connection"
import { planNodes } from "./explain-plan"
import {
  assignmentRow,
  deploy,
  describeTransaction,
  inMaintenance,
  insert,
  profileLayer,
} from "./rights-seed"

/**
 * Значення полів за посиланнями за ключами рядків (спека динамічних списків
 * §5.1, §5.2, §6) під згенерованими політиками й роллю запиту. Рівень DB: що
 * сховано, вирішують RLS і гранти, а чи не обходить база скоуп — планувальник.
 * Текст оператора й відмови до нього тримає `read-foreign.test.ts`.
 *
 * Засів: читач бачить усі `Deal` свого скоупу, з документів — свої, а решту — лише
 * опубліковане.
 */

const SEEN = { role: "authenticated", published: true }
const OPEN = { role: "anon", published: true }
const target = (
  name: string,
  kind: MetadataRef["kind"] = "Catalog"
): MetadataRef => ({ kind, name })
const DEAL = target("Deal")
const BOARD = target("Board")
const READER_ID = uuid(9600)
const SAME = uuid(9699)
const MASKED = uuid(9698)
const several = (id: number, name: string, ...kinds: object[]) => ({
  ...{ id: uuid(id), name, physicalName: name },
  ...{ type: "Ref", allowedTypes: kinds },
})
const entry = (id: number, name: string, rest: object = {}): Layer => ({
  [`catalogs/${name}/${name}.meta.json`]: catalogObject(
    uuid(id),
    name,
    name.toLowerCase(),
    { numbering: { autonumber: false }, ...rest }
  ),
})

function valuesLayer(): Layer {
  const scope = "none"
  return {
    ...entry(9610, "Person", { publicRead: SEEN }),
    ...entry(9615, "Firm", { publicRead: SEEN }),
    "documents/Paper/Paper.meta.json": {
      ...{ id: uuid(9620), kind: "Document", name: "Paper" },
      ...{ physicalName: "paper", kindLabel: "paper", scope: "org" },
      ...{ numbering: { autonumber: false }, ownership: ["holder"] },
      attributes: [refAttribute(9621, "holder", "holder_id", target("Users"))],
    },
    ...entry(9630, "Client", {
      publicRead: SEEN,
      attributes: [
        refAttribute(9631, "owner", "owner_id", target("Person")),
        refAttribute(9632, "paper", "paper_id", target("Paper", "Document")),
        several(
          9633,
          "payer",
          target("Person"),
          target("Firm"),
          target("Paper", "Document")
        ),
      ],
    }),
    ...entry(9640, "Deal", {
      attributes: [refAttribute(9641, "client", "client_id", target("Client"))],
    }),
    // Гість: цілі з різним читанням за відкритим тегом.
    ...entry(9650, "Secret", { scope }),
    ...entry(9655, "News", { scope, publicRead: OPEN }),
    ...entry(9660, "Tag", {
      ...{ scope, publicRead: "anon" },
      attributes: [
        refAttribute(9661, "secret", "secret_id", target("Secret")),
        refAttribute(9662, "language", "language_id", target("Languages")),
        several(9663, "about", target("News"), target("Secret")),
      ],
    }),
    ...entry(9670, "Board", {
      ...{ scope, publicRead: "anon" },
      attributes: [refAttribute(9671, "tag", "tag_id", target("Tag"))],
    }),
    [ROLE_FILE("DealReader")]: role(
      READER_ID,
      "DealReader",
      { scopeKind: "org" },
      {
        grants: [
          grant(objects(["Catalog", "Deal"]), ["read"], "any"),
          // Умовного `publicRead` документ не має: його ховає право «своє».
          grant(objects(["Document", "Paper"]), ["read"], "own"),
        ],
      }
    ),
  }
}

const NO = "no access"
const DAY = "2027-01-02T10:00:00.000000Z"

type Cell = { id: string; name: string | null; date?: string; type?: string }

describe("values of fields through references by keys", () => {
  const tx = describeTransaction()
  let catalog: RuntimeCatalog
  let reader: string
  const ids: Record<string, string> = {}

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(
        adminRoles(),
        languagesLayer(),
        valuesLayer(),
        profileLayer()
      )
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    catalog = buildRuntimeCatalog(result.model!)
    const client = await tx.open()
    await deploy(client, result.model!)
    reader = await signUp(client)
    const add = async (
      key: string,
      table: string,
      values: Record<string, unknown>,
      id: string = randomUUID()
    ) => {
      ids[key] = id
      await insert(client, table, { id, ...values })
    }
    await add("org", "organization", {})
    await add("far org", "organization", {})
    const org_id = ids.org!
    await add("member", "org_member", { org_id, user_id: reader })
    await insert(client, "org_role_assignments", {
      org_id,
      ...assignmentRow(ids.member!, { archetype: READER_ID }),
    })
    const named = (
      table: string,
      key: string,
      published: boolean,
      id?: string
    ) => add(key, table, { org_id, description: key, published }, id)
    await named("person", "Ann", true)
    await named("person", "Bob", false)
    await named("person", "Dan", false)
    await named("firm", "Acme", true)
    await named("firm", "Closed firm", false)
    // Ключ рядка одного виду збігається з ключем іншого.
    await named("person", "Same person", true, SAME)
    await named("firm", "Same firm", true, SAME)
    await named("person", "Masked person", false, MASKED)
    await named("firm", "Mask", true, MASKED)
    for (const [number, holder_id] of [
      ["0001", reader],
      ["0002", null],
    ] as const)
      await add(number, "paper", { org_id, number, date: DAY, holder_id })

    const deals: [
      name: string,
      owner: string | null,
      paper: string | null,
      payer: [label: string, key: string] | null,
      isSeen?: false,
    ][] = [
      ["seen", "Ann", "0001", ["firm", "Acme"]],
      ["document", "Ann", "0001", ["paper", "0001"]],
      ["hidden targets", "Bob", "0002", ["firm", "Closed firm"]],
      ["empty", null, null, null],
      ["same key", "Same person", null, ["firm", "Same firm"]],
      ["masked", null, null, ["person", "Masked person"]],
      ["hidden client", "Ann", "0001", ["firm", "Acme"], false],
    ]
    for (const [name, owner, paper, payer, isSeen] of deals) {
      await add(`client ${name}`, "client", {
        ...{ org_id, description: name, published: isSeen !== false },
        ...{ owner_id: owner && ids[owner], paper_id: paper && ids[paper] },
        ...{ payer_id: payer && ids[payer[1]], payer_type: payer && payer[0] },
      })
      await add(name, "deal", { org_id, client_id: ids[`client ${name}`] })
    }
    await add("no client", "deal", { org_id })
    await add("far", "deal", { org_id: ids["far org"] })

    await add("secret", "secret", { description: "Secret" })
    await add("news", "news", { description: "News", published: true })
    await add("draft", "news", { description: "Draft", published: false })
    await add("uk", LANGUAGES_TABLE, {
      ...{ code: "uk", description: "Ukrainian", state: "published" },
      is_primary: true,
    })
    for (const [key, about, rest] of [
      ["open", ["news", "news"], { language_id: ids.uk }],
      ["draft tag", ["news", "draft"], {}],
      ["closed kind", ["secret", "secret"], { secret_id: ids.secret }],
      ["bare", null, {}],
    ] as const) {
      await add(`tag ${key}`, "tag", {
        ...{ about_type: about && about[0], about_id: about && ids[about[1]] },
        ...rest,
      })
      await add(key, "board", { tag_id: ids[`tag ${key}`] })
    }
  }, 180_000)

  afterAll(() => tx.close())

  interface Options {
    as?: ReadRole
    catalog?: RuntimeCatalog
  }
  /** Читання роллю запиту: що віддав би рантайм до форми передачі. */
  const answer = async (
    query: unknown,
    { as = "user", catalog: model = catalog }: Options = {}
  ): Promise<ReadQueryValue> => {
    const prepared = prepareRead(model, query, undefined, undefined, as)
    if ("error" in prepared) throw new Error(JSON.stringify(prepared.error))
    const [purpose, claims] =
      as === "guest"
        ? (["anonymous", claimsFor("anonymous")] as const)
        : (["user", claimsFor("user", reader)] as const)
    const value = await executeRead(
      prepared.object,
      prepared.plan,
      async ({ text, params }) => {
        const result = await queryAs(tx.client(), purpose, claims, text, params)
        if ("code" in result) throw new Error(`refused: ${result.code}`)
        return result.rows
      },
      null
    )
    if ("error" in value) throw new Error(JSON.stringify(value.error))
    return value as ReadQueryValue
  }
  const nameOf = (key: string) =>
    Object.entries(ids).find(([, id]) => id === key)?.[0]
  /** Стан кожного поля за назвою рядка: сховане, порожнє чи значення. */
  const states = async (
    object: ReadQuery["object"],
    keys: string[],
    values: string[],
    options?: Options
  ) => {
    const query = { object, keys: keys.map((key) => ids[key]), values }
    const result = await answer(query, options)
    if (!("rows" in result) || result.cells === undefined)
      throw new Error("no cells")
    const { cells } = result
    return Object.fromEntries(
      result.rows.map((row, i) => [
        nameOf((row as { ref: string }).ref),
        values.map((name) => {
          const { values: found, hidden } = cells[i]!
          if (hidden?.includes(name) !== true) return found[name]
          expect(found[name]).toBeNull()
          return NO
        }),
      ])
    )
  }
  const ref = (key: string, rest: object = {}): Cell => ({
    ...{ id: ids[key]!, name: key },
    ...rest,
  })
  const undo = async (work: () => Promise<void>) => {
    await tx.client().query("SAVEPOINT other_state")
    try {
      await work()
    } finally {
      await tx.client().query("ROLLBACK TO SAVEPOINT other_state")
    }
  }

  const FIELDS = [
    "client.description",
    "client.owner",
    "client.owner.description",
    "client.paper",
    "client.payer",
  ]
  const DEALS = [
    ...["seen", "document", "hidden targets", "empty", "same key", "masked"],
    ...["hidden client", "no client"],
  ]

  it("show what the person sees, and nothing of what is hidden", async () => {
    const paper = ref("0001", { date: DAY })
    const ann = ref("Ann")
    const firm = { type: "Catalog.Firm" }
    expect(await states(DEAL, DEALS, FIELDS)).toEqual({
      seen: ["seen", ann, "Ann", paper, ref("Acme", firm)],
      document: [
        ...["document", ann, "Ann", paper],
        { ...paper, type: "Document.Paper" },
      ],
      "hidden targets": ["hidden targets", NO, NO, NO, NO],
      empty: ["empty", null, null, null, null],
      // Ключ спільний для двох видів: рядок обирає ще й мітка.
      "same key": [
        ...["same key", ref("Same person"), "Same person", null],
        ref("Same firm", firm),
      ],
      masked: ["masked", null, null, null, NO],
      "hidden client": [NO, NO, NO, NO, NO],
      "no client": [null, null, null, null, null],
    })
  })

  it("hide a kind the catalog does not know", async () => {
    const without = structuredClone(catalog)
    const payer = without.objects
      .find(({ name }) => name === "Client")!
      .attributes.find(({ name }) => name === "payer")!
    const known = payer.pair!.targets.filter((t) => t.object.name !== "Firm")
    expect(known).toHaveLength(2)
    payer.pair!.targets = known
    const keys = ["seen", "document", "empty"]
    expect(
      await states(DEAL, keys, ["client.payer"], { catalog: without })
    ).toEqual({
      seen: [NO],
      document: [ref("0001", { date: DAY, type: "Document.Paper" })],
      empty: [null],
    })
  })

  it.each<[string, string, string[]]>([
    [
      "a reference to one kind",
      `UPDATE public.client SET owner_id = '$Dan', paper_id = NULL WHERE id = '$client hidden client';
       UPDATE public.client SET owner_id = '$Dan' WHERE id = '$client hidden targets';
       UPDATE public.person SET description = 'Renamed' WHERE NOT published;
       UPDATE public.paper SET number = '9999', date = now() WHERE holder_id IS NULL`,
      FIELDS.slice(0, 4),
    ],
    [
      "a reference to several kinds",
      `UPDATE public.client SET payer_type = 'person', payer_id = '$Bob' WHERE id = '$client hidden targets';
       UPDATE public.client SET payer_type = NULL, payer_id = NULL WHERE id = '$client hidden client';
       UPDATE public.firm SET description = 'Renamed' WHERE NOT published;
       UPDATE public.person SET description = 'Renamed' WHERE NOT published`,
      ["client.payer"],
    ],
  ])("a hidden record changes no answer: %s", async (_, change, values) => {
    const client = tx.client()
    const query = { object: DEAL, keys: DEALS.map((key) => ids[key]), values }
    const stored = async () =>
      (
        await client.query(
          "SELECT c.*, p.description AS person FROM public.client c LEFT JOIN public.person p ON p.id = c.owner_id ORDER BY c.id"
        )
      ).rows
    const before = [await answer(query), await stored()] as const
    await undo(async () => {
      await client.query(
        change.replace(/\$([\w ]+)/g, (_match, key: string) => ids[key]!)
      )
      expect(await stored()).not.toEqual(before[1])
      expect(await answer(query)).toEqual(before[0])
    })
  })

  it("leave out a row the person does not see, as one that is not there", async () => {
    ids.nowhere = randomUUID()
    const read = (...keys: string[]) => states(DEAL, keys, [FIELDS[0]!])
    expect(await read("far", "seen")).toEqual({ seen: ["seen"] })
    expect(await read("nowhere", "seen")).toEqual({ seen: ["seen"] })
  })

  it("are judged anew after the rows were read", async () => {
    const values = ["client.owner", "client.payer"]
    await undo(async () => {
      const client = tx.client()
      const page = await answer({ object: DEAL, limit: 50 })
      expect("rows" in page && page.rows).toHaveLength(DEALS.length)
      await client.query("UPDATE public.person SET published = false")
      await client.query("UPDATE public.firm SET published = false")
      expect(await states(DEAL, ["seen"], values)).toEqual({ seen: [NO, NO] })
      await inMaintenance(client, async () => {
        await client.query("DELETE FROM public.org_role_assignments")
      })
      expect(await states(DEAL, ["seen"], values)).toEqual({})
    })
  })

  it("carry the version of the row of the same statement", async () => {
    const read = () =>
      answer({ object: DEAL, keys: [ids.seen], values: ["client.owner"] })
    const version = async () =>
      Number(
        (
          await tx.client().query<{
            v: string
          }>("SELECT version::text AS v FROM public.deal WHERE id = $1", [ids.seen])
        ).rows[0]!.v
      )
    const first = await version()
    expect(await read()).toMatchObject({
      rows: [{ ref: ids.seen, version: first }],
    })
    await undo(async () => {
      await tx
        .client()
        .query("UPDATE public.deal SET client_id = $2 WHERE id = $1", [
          ids.seen,
          ids["client hidden targets"],
        ])
      expect(await version()).toBeGreaterThan(first)
      expect(await read()).toEqual({
        rows: [{ ref: ids.seen, version: await version() }],
        cells: [{ values: { "client.owner": null }, hidden: ["client.owner"] }],
      })
    })
  })

  // --------------------------------------------------------------- гість

  const BOARDS = ["open", "draft tag", "closed kind", "bare"]
  const GUEST = [
    "tag.about",
    "tag.language",
    "tag.language.code",
    "tag.language.isPrimary",
    "tag.secret",
  ]

  it("give a guest what its columns allow, and refuse no read", async () => {
    const news = ref("news", { name: "News", type: "Catalog.News" })
    expect(await states(BOARD, BOARDS, GUEST, { as: "guest" })).toEqual({
      open: [news, { id: ids.uk, name: "Ukrainian" }, "uk", NO, null],
      "draft tag": [NO, null, null, null, null],
      "closed kind": [NO, null, null, null, NO],
      bare: [null, null, null, null, null],
    })
  })

  it("hide a reference whose name the guest may not read", async () => {
    const renamed = structuredClone(catalog)
    renamed.objects.find(({ name }) => name === "Languages")!.presentation = {
      attribute: "isPrimary",
    }
    expect(
      await states(BOARD, ["open", "bare"], GUEST.slice(1, 3), {
        ...{ as: "guest", catalog: renamed },
      })
    ).toEqual({ open: [NO, "uk"], bare: [null, null] })
  })

  // ------------------------------------------------------------ повне коло

  it("come whole through the data handler, as do the cells of a page", async () => {
    const index = catalogIndex(catalog.objects, catalog.registers)
    const runtime: CommandRuntime = {
      catalog,
      withRequest: () => runtime,
      readParts: async (_session: unknown, parts: { query: ReadQuery }[]) => ({
        epoch: null,
        items: await Promise.all(
          parts.map(async (part) => ({
            ok: true as const,
            value: await answer(part.query),
          }))
        ),
      }),
    } as unknown as CommandRuntime
    const handle = createDataHandler(runtime, { diagnostics: () => undefined })
    const isNull = { attribute: "client.owner", op: "isNull" as const }
    const queries: ReadQuery[] = [
      { object: DEAL, keys: DEALS.map((key) => ids[key]!), values: FIELDS },
      {
        ...{ object: DEAL, limit: 50, where: { not: isNull } },
        orderBy: [
          { attribute: "client.owner.description", direction: "asc" },
          { attribute: "client.paper.number", direction: "desc" },
        ],
      },
      {
        ...{ object: DEAL, limit: 50 },
        orderBy: [{ attribute: "client.paper.number", direction: "asc" }],
      },
    ]
    for (const query of queries) {
      const sent = readQueryToWire(index, query)
      if (!sent.ok) throw new Error(JSON.stringify(sent))
      const response = await handle(
        claimsFor("user", reader) as unknown as SessionClaims,
        {
          subject: reader,
          request: {
            type: "read",
            items: [{ type: "query", query: sent.value }],
          },
        },
        { inProcess: true }
      )
      if (!response.ok) throw new Error(JSON.stringify(response))
      const received: unknown = JSON.parse(JSON.stringify(response.value))
      const [item] = wireReadPartsResultSchema.parse(received).items
      if (item?.ok !== true) throw new Error(JSON.stringify(item))
      const direct = await answer(query)
      expect(
        readResultFromWire(
          index,
          query,
          item.value as Parameters<typeof readResultFromWire>[2]
        )
      ).toEqual(direct)
      const cells = ("rows" in direct && direct.cells) || []
      expect(cells.length).toBeGreaterThan(0)
      if ("values" in query) continue
      // Поле-посилання відбору й додане порядком — теж клітинки з назвою.
      const papers = cells.map((one) => one.values["client.paper"])
      expect(papers).toContainEqual(ref("0001", { date: DAY }))
    }
  })
})

// --------------------------------------------------------------------- план

const ORGS = 400
const MINE = 300
const ROWS = 40
/** Ціль, приєднану звичайним `LEFT JOIN`, база обходить лише за такого обсягу. */
const TARGET_ROWS = 500
const KEYS = 200
const ROOTS = ["first", "second", "third"]

/**
 * Читач сотень скоупів, у кожному мало рядків: тут звичайний `JOIN` база
 * виконує обходом скоупу.
 */
describe("the plan of a read by keys", () => {
  const tx = describeTransaction()
  let catalog: RuntimeCatalog
  let reader: string

  beforeAll(async () => {
    const WIDE_READER = uuid(9590)
    const wide = ROOTS.map((name, i) =>
      refAttribute(9501 + i, name, `${name}_id`, target("Near"))
    )
    const result = await compileRights(
      policyDomain(
        adminRoles(),
        {
          ...entry(9500, "Wide", { attributes: wide }),
          ...entry(9510, "Near", {
            attributes: [
              refAttribute(9511, "next", "next_id", target("Distant")),
            ],
          }),
          ...entry(9520, "Distant"),
          [ROLE_FILE("WideReader")]: role(
            WIDE_READER,
            "WideReader",
            { scopeKind: "org" },
            {
              grants: [
                grant(
                  objects(
                    ["Catalog", "Wide"],
                    ["Catalog", "Near"],
                    ["Catalog", "Distant"]
                  ),
                  ["read"],
                  "any"
                ),
              ],
            }
          ),
        },
        profileLayer()
      )
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    catalog = buildRuntimeCatalog(result.model!)
    const client = await tx.open()
    await deploy(client, result.model!)
    reader = await signUp(client)
    const orgs = `generate_series(1, ${ORGS}) o`
    const mine = `generate_series(1, ${MINE}) o`
    const id = (what: string) => `md5('${what}/' || o)::uuid`
    const rowId = (what: string, g = "g") =>
      `md5('${what}/' || o || '/' || ${g})::uuid`
    const lines = (rows: number) => `${orgs}, generate_series(0, ${rows - 1}) g`
    await client.query(
      `INSERT INTO public.organization (id) SELECT ${id("org")} FROM ${orgs}`
    )
    await client.query(
      `INSERT INTO public.org_member (id, org_id, user_id) SELECT ${id("member")}, ${id("org")}, $1 FROM ${mine}`,
      [reader]
    )
    await inMaintenance(client, async () => {
      await client.query(
        `INSERT INTO public.org_role_assignments (id, org_id, subject, archetype) SELECT ${id("assignment")}, ${id("org")}, ${id("member")}, $1 FROM ${mine}`,
        [WIDE_READER]
      )
    })
    await client.query(
      `INSERT INTO public.distant (id, org_id, description) SELECT ${rowId("distant")}, ${id("org")}, 'row ' || g FROM ${lines(TARGET_ROWS)}`
    )
    await client.query(
      `INSERT INTO public.near (id, org_id, next_id) SELECT ${rowId("near")}, ${id("org")}, ${rowId("distant", `(g * 7 % ${TARGET_ROWS})`)} FROM ${lines(TARGET_ROWS)}`
    )
    await client.query(
      `INSERT INTO public.wide (id, org_id, ${ROOTS.map((name) => `${name}_id`).join(", ")}) SELECT ${rowId("wide")}, ${id("org")}, ${ROOTS.map((_, i) => rowId("near", `(g * ${i + 3} % ${TARGET_ROWS})`)).join(", ")} FROM ${lines(ROWS)}`
    )
    await client.query(
      "ANALYZE public.wide, public.near, public.distant, public.org_member, public.org_role_assignments, public.organization"
    )
  }, 300_000)

  afterAll(() => tx.close())

  it("takes every row of the list and of the targets by its key", async () => {
    const keys = (
      await tx.client().query<{
        id: string
      }>(`SELECT md5('wide/' || o || '/0')::uuid AS id FROM generate_series(1, ${KEYS}) o`)
    ).rows.map(({ id }) => id)
    const prepared = prepareRead(catalog, {
      ...{ object: target("Wide"), keys },
      values: ROOTS.map((name) => `${name}.next.description`),
    })
    if ("error" in prepared) throw new Error(JSON.stringify(prepared.error))
    const { text, params } = renderKnown(prepared.plan, null)
    const result = await queryAs<{ "QUERY PLAN": unknown }>(
      tx.client(),
      "user",
      claimsFor("user", reader),
      `EXPLAIN (ANALYZE, FORMAT JSON) ${text}`,
      params
    )
    if (!("rows" in result)) throw new Error(`refused: ${result.code}`)
    const nodes = planNodes(result.rows[0]!["QUERY PLAN"])
    expect(nodes[0]!.rows).toBe(KEYS)
    const scans = nodes.filter(({ relation }) =>
      ["wide", "near", "distant"].includes(relation ?? "")
    )
    expect(scans.map(({ relation }) => relation).sort()).toEqual(
      [...ROOTS.flatMap(() => ["distant", "near"]), "wide"].sort()
    )
    for (const { type, relation, arms, rows } of scans) {
      const access = arms.map(({ condition }) => condition).join()
      expect(`${relation} ${type} ${access}`).toMatch(
        /^\w+ Index Scan \(id = [^()]+\)$/
      )
      expect(rows).toBe(1)
    }
  })
})
