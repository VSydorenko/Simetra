import { randomUUID } from "node:crypto"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import {
  PLATFORM_ROLES,
  type ObjectModule,
  type Operation,
  type RuntimeCatalog,
} from "simetra/model"
import {
  createCommandRuntime,
  fromPgPool,
  type CommandRuntime,
} from "simetra/server"
import {
  ROLE_FILE,
  policyDomain,
  profileLayer,
  refAttribute,
  uuid,
} from "../../../simetra/test/support"
import {
  catalog,
  grant,
  objects,
  role,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import { REQUEST_ROLE, refusal } from "./command-runtime.support"
import {
  committed,
  heldResource,
  seedMarker,
  seedMember,
  seedRuntimeActor,
  sessionOf,
  withModelTarget,
  withRuntimeLogin,
} from "./support/db"

/**
 * `choice` реквізиту тримає ядро запису (§5.6 спеки серверного життєвого
 * циклу, #1262). DB, бо рядок «після» під замком, видимість цілі під RLS і черга двох
 * команд — рішення Postgres. Через рантайм: так видно й відмову, і зміну
 * чернетки хуком.
 */

const SALE = { kind: "Document", name: "Sale" } as const
const CUSTOMER = { kind: "Catalog", name: "Customer" }
const PACT = { kind: "Catalog", name: "Pact" }
const WRITER = uuid(8790)
const BLIND = uuid(8791)

const pact = (id: number, name: string, choice: Record<string, string>) => ({
  ...refAttribute(id, name, `${name}_id`, PACT),
  choice,
})
const section = (id: number, name: string, attributes: unknown[]) => ({
  id: uuid(id),
  name,
  physicalName: `sale_${name}`,
  attributes,
})
const orgRole = (id: string, name: string, catalogs: string[]) => ({
  [ROLE_FILE(name)]: role(
    id,
    name,
    { scopeKind: "org" },
    {
      grants: [
        grant(
          objects(...catalogs.map((c): [string, string] => ["Catalog", c])),
          ["read", "update"],
          "any"
        ),
        grant(
          objects(["Document", "Sale"]),
          ["read", "create", "update"],
          "any"
        ),
      ],
    }
  ),
})

const layer = {
  "catalogs/Customer/Customer.meta.json": catalog(
    uuid(8700),
    "Customer",
    "customer",
    { numbering: { autonumber: false } }
  ),
  "catalogs/Pact/Pact.meta.json": catalog(uuid(8701), "Pact", "pact", {
    numbering: { autonumber: false },
    owners: [CUSTOMER],
    attributes: [
      refAttribute(8702, "payer", "payer_id", CUSTOMER),
      pact(8703, "main", { payer: "payer" }),
    ],
  }),
  "documents/Sale/Sale.meta.json": {
    id: uuid(8710),
    kind: "Document",
    name: "Sale",
    physicalName: "sale",
    kindLabel: "sale",
    scope: "org",
    numbering: { autonumber: false },
    attributes: [
      // Перед «Клієнтом»: порядок реквізитів на суд не впливає
      pact(8711, "pact", { owner: "customer" }),
      refAttribute(8712, "customer", "customer_id", CUSTOMER),
      pact(8713, "paid", { payer: "customer" }),
      refAttribute(8715, "payer", "payer_id", CUSTOMER),
      pact(8716, "both", { owner: "customer", payer: "payer" }),
      {
        id: uuid(8714),
        name: "note",
        physicalName: "note",
        type: "String",
        length: 50,
      },
    ],
    tabularSections: [
      section(8720, "lines", [
        pact(8721, "pact", { owner: "customer" }),
        // Ім'я, яке має місце рядка в запиті ядра
        { id: uuid(8722), name: "ord", physicalName: "ord", type: "Integer" },
      ]),
      section(8730, "parts", [
        refAttribute(8731, "customer", "customer_id", CUSTOMER),
        pact(8732, "pact", { owner: "customer" }),
      ]),
    ],
  },
  ...orgRole(WRITER, "SaleWriter", ["Customer", "Pact"]),
  // Договорів не бачить, а накладну править
  ...orgRole(BLIND, "SaleBlind", ["Customer"]),
}

interface Env {
  login: string
  catalog: RuntimeCatalog
  owner: pg.Client
  org: string
  writer: string
  blind: string
  /** Клієнти `c1`, `c2`, `c3`; договори `p1`, `p2` — перших двох, платник `p2` — `c3`. */
  id: Record<string, string>
}

const target = heldResource<Env>(async (use) => {
  const { model, diagnostics } = await compile(
    policyDomain(layer, profileLayer())
  )
  expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
  const runtimeCatalog = buildRuntimeCatalog(model!)
  await withModelTarget(model!, async (url) => {
    const owner = new pg.Client({ connectionString: url })
    await owner.connect()
    try {
      await seedMarker(owner, runtimeCatalog)
      const { org, user: writer } = await seedRuntimeActor(owner, [WRITER])
      const { user: blind } = await seedMember(owner, [org], [BLIND])
      const id = Object.fromEntries(
        ["c1", "c2", "c3", "p1", "p2"].map((key) => [key, randomUUID()])
      )
      await committed(owner, async () => {
        for (const key of ["c1", "c2", "c3"])
          await owner.query(
            "INSERT INTO public.customer (id, org_id) VALUES ($1, $2)",
            [id[key], org]
          )
        for (const [key, customer, payer] of [
          ["p1", "c1", null],
          ["p2", "c2", "c3"],
        ] as const)
          await owner.query(
            "INSERT INTO public.pact (id, org_id, owner_id, payer_id) VALUES ($1, $2, $3, $4)",
            [id[key], org, id[customer], payer === null ? null : id[payer]]
          )
      })
      await withRuntimeLogin(
        url,
        [PLATFORM_ROLES.command, REQUEST_ROLE],
        (login) =>
          use({ login, catalog: runtimeCatalog, owner, org, writer, blind, id })
      )
    } finally {
      await owner.end()
    }
  })
})
let env: Env
let pool: pg.Pool
let commands: CommandRuntime
const runtime = (objectModules: Record<string, ObjectModule<object>> = {}) =>
  createCommandRuntime({
    database: fromPgPool(pool),
    catalog: env.catalog,
    objectModules,
  })
beforeAll(async () => {
  env = await target.open()
  pool = new pg.Pool({
    connectionString: env.login,
    application_name: "choice_test",
  })
  commands = await runtime()
}, 180_000)
afterAll(async () => {
  try {
    await pool?.end()
  } finally {
    await target.close()
  }
}, 60_000)

type Values = Record<string, string | null>
type Row = Values & { key?: string }
type Sections = Record<string, Row[]>

/** `c1`, `p2` — рядки засіву; решта значень — як є. */
const idsOf = (values: Values): Values =>
  Object.fromEntries(
    Object.entries(values).map(([name, value]) => [
      name,
      value === null ? null : (env.id[value] ?? value),
    ])
  )
const rowsOf = (sections: Sections) => {
  const sale = env.catalog.objects.find((o) => o.name === "Sale")!
  return Object.fromEntries(
    Object.entries(sections).map(([name, rows]) => {
      const { keyName } = sale.tabularSections.find((s) => s.name === name)!
      return [
        name,
        rows.map(({ key, ...values }) => ({
          [keyName]: key ?? randomUUID(),
          ...idsOf(values),
        })),
      ]
    })
  )
}

const create = (values: Values, sections?: Sections, id = randomUUID()) =>
  ({
    action: "create",
    object: SALE,
    id,
    values: { org: env.org, date: new Date().toISOString(), ...idsOf(values) },
    ...(sections === undefined ? {} : { tabularSections: rowsOf(sections) }),
  }) as Operation

const versionOf = async (id: string) =>
  (
    await env.owner.query<{ v: number }>(
      "SELECT version::int AS v FROM public.sale WHERE id = $1",
      [id]
    )
  ).rows[0]!.v
const update = async (id: string, values: Values, sections?: Sections) =>
  ({
    action: "update",
    object: SALE,
    id,
    expectedVersion: await versionOf(id),
    values: idsOf(values),
    ...(sections === undefined ? {} : { tabularSections: rowsOf(sections) }),
  }) as Operation

const run = (operation: Operation, by = env.writer, on = commands) =>
  on.run(sessionOf(by), operation)

/** Накладна повз ядро: лише так у базі буває невідповідність. */
async function plant(
  values: Values,
  sections: Record<string, (Row & { key: string; line: string })[]> = {}
): Promise<string> {
  const id = randomUUID()
  const insert = (table: string, row: Record<string, unknown>) =>
    env.owner.query(
      `INSERT INTO public.${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`)})`,
      Object.values(row)
    )
  const columns = (v: Values) =>
    Object.fromEntries(
      Object.entries(idsOf(v)).map(([name, value]) => [`${name}_id`, value])
    )
  await committed(env.owner, async () => {
    await insert("sale", {
      id,
      org_id: env.org,
      date: new Date(),
      ...columns(values),
    })
    for (const [name, rows] of Object.entries(sections))
      for (const { key, line, ...rest } of rows)
        await insert(`sale_${name}`, {
          id: key,
          org_id: env.org,
          parent_id: id,
          line_number: Number(line),
          ...columns(rest),
        })
  })
  return id
}

const mismatch = (path: string, operation: "create" | "update" = "update") => ({
  code: "command.rejected",
  reason: "choice.mismatch",
  problems: [{ code: "choice.mismatch", path }],
  operation,
  object: SALE,
  fate: "not_applied",
})
const unseen = (path: string) => ({
  code: "command.invalid",
  path,
  pathKind: "attribute",
  object: SALE,
  fate: "not_applied",
})

describe("choice on the server (#1262)", () => {
  it.each<[string, Values, Sections | undefined, string | undefined]>([
    [
      "the matching target",
      { customer: "c1", pact: "p1" },
      undefined,
      undefined,
    ],
    ["another target", { customer: "c1", pact: "p2" }, undefined, "pact"],
    ["no condition value", { pact: "p2" }, undefined, undefined],
    ["no target", { customer: "c1", pact: null }, undefined, undefined],
    // У договору `payer` порожній, а своє значення є
    [
      "an empty attribute of the target",
      { customer: "c1", paid: "p1" },
      undefined,
      "paid",
    ],
    [
      "two conditions, one without a value",
      { customer: "c2", both: "p2" },
      undefined,
      undefined,
    ],
    [
      "two conditions, one not met",
      { customer: "c1", payer: "c2", both: "p1" },
      undefined,
      "both",
    ],
    [
      "matching rows",
      { customer: "c1" },
      { lines: [{ pact: "p1" }], parts: [{ customer: "c2", pact: "p2" }] },
      undefined,
    ],
    [
      "the second row by the header",
      { customer: "c1" },
      { lines: [{ pact: "p1" }, { pact: "p2" }, { pact: "p2" }] },
      "lines.1.pact",
    ],
    // Шапка дозволила б `p1`: своє значення бере рядок
    [
      "a row by the value of the row",
      { customer: "c1" },
      { parts: [{ customer: "c2", pact: "p1" }] },
      "parts.0.pact",
    ],
  ])("create: %s", async (_, values, sections, path) => {
    const work = run(create(values, sections))
    if (path === undefined) await work
    else expect(await refusal(work)).toEqual(mismatch(path, "create"))
  })

  it("update of the reference takes the condition from the stored row", async () => {
    const id = randomUUID()
    await run(create({ customer: "c1", pact: "p1" }, undefined, id))
    expect(await refusal(run(await update(id, { pact: "p2" })))).toEqual(
      mismatch("pact")
    )
    await run(await update(id, { customer: "c2", pact: "p2" }))
    // Порожня умова знімає звуження
    await run(await update(id, { customer: null, pact: "p1" }))
  })

  it("update of the condition alone judges the header reference", async () => {
    const id = randomUUID()
    await run(create({ customer: "c1", pact: "p1" }, undefined, id))
    expect(await refusal(run(await update(id, { customer: "c2" })))).toEqual(
      mismatch("pact")
    )
    await run(await update(id, { customer: "c2", pact: null }))
  })

  it("a condition changed by beforeWrite is judged too", async () => {
    const id = randomUUID()
    await run(create({ customer: "c1", pact: "p1" }, undefined, id))
    const hooked = await runtime({
      "Document.Sale": {
        beforeWrite: ({ draft }) => ({
          ...draft,
          values: {
            ...(draft as { values?: object }).values,
            customer: env.id.c2,
          },
        }),
      },
    })
    expect(
      await refusal(run(await update(id, { note: "n" }), env.writer, hooked))
    ).toEqual(mismatch("pact"))
  })

  describe("rows when the header condition changes", () => {
    const [a, b] = [randomUUID(), randomUUID()]
    const id = randomUUID()
    beforeAll(async () => {
      await run(
        create({ customer: "c1" }, { lines: [{ key: a }, { key: b }] }, id)
      )
      await run(
        await update(id, {}, { lines: [{ key: a }, { key: b, pact: "p1" }] })
      )
    })

    it("the section is not in the input", async () => {
      expect(await refusal(run(await update(id, { customer: "c2" })))).toEqual(
        mismatch("lines.1.pact")
      )
    })
    it("the section is in the input with unchanged rows", async () => {
      expect(
        await refusal(
          run(
            await update(
              id,
              { customer: "c2" },
              { lines: [{ key: b }, { key: a }] }
            )
          )
        )
      ).toEqual(mismatch("lines.0.pact"))
    })
    it("a deleted row is not judged", async () => {
      const operation = await update(
        id,
        { customer: "c2" },
        { lines: [{ key: a }] }
      )
      await run({ ...operation, deleteIds: { lines: [b] } } as Operation)
    })
  })

  // Номери з пропуском лишає запис повз ядро: місце — за порядком
  it("the place of a stored row does not follow gaps of line numbers", async () => {
    const id = await plant(
      { customer: "c1" },
      {
        lines: [
          { key: randomUUID(), line: "5" },
          { key: randomUUID(), line: "9", pact: "p1" },
        ],
      }
    )
    expect(await refusal(run(await update(id, { customer: "c2" })))).toEqual(
      mismatch("lines.1.pact")
    )
  })

  it("changing the condition in the row judges the unchanged reference", async () => {
    const id = randomUUID()
    const key = randomUUID()
    await run(create({}, { parts: [{ key, customer: "c1", pact: "p1" }] }, id))
    expect(
      await refusal(
        run(await update(id, {}, { parts: [{ key, customer: "c2" }] }))
      )
    ).toEqual(mismatch("parts.0.pact"))
  })

  it("a stored mismatch does not block other changes", async () => {
    const [line, part] = [randomUUID(), randomUUID()]
    const id = await plant(
      { customer: "c1", pact: "p2" },
      {
        lines: [{ key: line, line: "1", pact: "p2" }],
        parts: [{ key: part, line: "1", customer: "c1", pact: "p2" }],
      }
    )
    await run(
      await update(
        id,
        { note: "n" },
        { lines: [{ key: line }], parts: [{ key: part }] }
      )
    )
    // Стан: рядки справді хибні — зміна умови їх судить
    expect(await refusal(run(await update(id, { customer: "c3" })))).toEqual(
      mismatch("pact")
    )
  })

  // Збіг і невідповідність дають рівну відмову: інакше вона казала б, чий
  // договір, тому, хто договорів не бачить
  it.each([
    ["a matching one", "c2"],
    ["a mismatching one", "c3"],
  ])("a target the user does not see: %s", async (_, customer) => {
    const header = await plant({ customer: "c1", pact: "p2" })
    expect(
      await refusal(run(await update(header, { customer }), env.blind))
    ).toEqual(unseen("pact"))
    const rows = await plant(
      { customer: "c1" },
      { lines: [{ key: randomUUID(), line: "1", pact: "p2" }] }
    )
    expect(
      await refusal(run(await update(rows, { customer }), env.blind))
    ).toEqual(unseen("lines.pact"))
    const part = randomUUID()
    const own = await plant(
      {},
      { parts: [{ key: part, line: "1", customer: "c1", pact: "p2" }] }
    )
    expect(
      await refusal(
        run(
          await update(own, {}, { parts: [{ key: part, customer }] }),
          env.blind
        )
      )
    ).toEqual(unseen("parts.pact"))
  })

  // Ціль — сам запис: судить його новий рядок, а не той, що до запису
  it("a reference to the record itself is judged by its new row", async () => {
    const id = randomUUID()
    await env.owner.query(
      "INSERT INTO public.pact (id, org_id, owner_id, payer_id, main_id) VALUES ($1, $2, $3, $3, $1)",
      [id, env.org, env.id.c1]
    )
    const { rows } = await env.owner.query<{ v: number }>(
      "SELECT version::int AS v FROM public.pact WHERE id = $1",
      [id]
    )
    await run({
      action: "update",
      object: { kind: "Catalog", name: "Pact" },
      id,
      expectedVersion: rows[0]!.v,
      values: idsOf({ payer: "c2" }),
    } as Operation)
  })

  it("clearing the condition does not read a target the user does not see", async () => {
    const id = await plant({ customer: "c1", pact: "p2" })
    await run(await update(id, { customer: null }), env.blind)
  })

  it("of two commands, one changing the condition and one the reference, the second is refused", async () => {
    const id = randomUUID()
    await run(create({ customer: "c1", pact: null }, undefined, id))
    let written = () => {}
    let release = () => {}
    const onRow = new Promise<void>((resolve) => (written = resolve))
    const barrier = new Promise<void>((resolve) => (release = resolve))
    const holding = await runtime({
      "Document.Sale": {
        onWrite: async () => {
          written()
          await barrier
        },
      },
    })
    const expectedVersion = await versionOf(id)
    const fields = (values: Values, expectedValues: Values) =>
      ({
        action: "update",
        object: SALE,
        id,
        expectedVersion,
        values: idsOf(values),
        expectedValues: idsOf(expectedValues),
      }) as Operation
    const first = run(
      fields({ customer: "c2" }, { customer: "c1" }),
      env.writer,
      holding
    )
    try {
      await Promise.race([onRow, first])
      const second = refusal(run(fields({ pact: "p1" }, { pact: null })))
      await expect
        .poll(
          async () =>
            (
              await env.owner.query(
                "SELECT 1 FROM pg_locks w JOIN pg_stat_activity a USING (pid) WHERE NOT w.granted AND a.application_name = 'choice_test' AND a.datname = current_database()"
              )
            ).rowCount,
          { timeout: 10_000 }
        )
        .toBe(1)
      release()
      await first
      expect(await second).toEqual(mismatch("pact"))
    } finally {
      release()
      await first.catch(() => undefined)
    }
  })
})
