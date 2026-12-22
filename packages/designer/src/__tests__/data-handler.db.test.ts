import { randomUUID } from "node:crypto"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  applyChanges,
  buildRuntimeCatalog,
  compile,
  renameElement,
  type CompiledModel,
} from "simetra/compiler"
import {
  PLATFORM_ROLES,
  catalogIndex,
  operationToWire,
  type DiagnosticRecord,
  type MetadataRef,
  type Operation,
  type RuntimeCatalog,
  type SessionClaims,
} from "simetra/model"
import {
  createCommandRuntime,
  createDataHandler,
  fromPgPool,
  readRoleOf,
} from "simetra/server"
import {
  policyDomain,
  profileLayer,
  runtimeValuesLayer,
} from "../../../simetra/test/support"
import {
  heldResource,
  seedMarker,
  seedRuntimeActor,
  withModelTarget,
  withRuntimeLogin,
  sessionOf,
} from "./support/db"

/**
 * Обробник конверта (`simetra/server`) над тінню рушія: форма передачі старої
 * вкладки не називає колонки рядка ТЧ, що з'явилась пізніше. Збереження її
 * значення при заміні рядків ТЧ вирішує `sectionLines` ядра в Postgres —
 * порт-фейк unit-тесту цього не доводить. Модель одна (поточна): стара
 * вкладка — це запит без колонки `note`.
 */

const GAUGE: MetadataRef = { kind: "Catalog", name: "Gauge" }
const REQUEST_ROLE = readRoleOf()!

interface Env {
  catalog: RuntimeCatalog
  /** Каталог клієнта: до перейменування, якщо кейс його робить. */
  client: RuntimeCatalog
  owner: pg.Client
  pool: pg.Pool
  org: string
  session: SessionClaims
}

/** Тінь з бажаним станом застосування, засів і роль входу команд і запиту. */
const heldEnv = (renameQty = false) =>
  heldResource<Env>(async (use) => {
    const files = policyDomain(runtimeValuesLayer(), profileLayer())
    const result = await compile(files)
    expect(result.diagnostics).toEqual([])
    const model: CompiledModel = result.model!
    // Перейменування реквізиту ТЧ не змінює схеми бази: тінь будується з
    // моделі до нього, а сервер працює з каталогом після нього.
    let served = model
    if (renameQty) {
      const renamed = await renameElement(files, {
        target: { ...GAUGE, element: ["lines", "qty"] },
        newName: "amount",
      })
      expect(renamed.ok).toBe(true)
      const next = await compile(applyChanges(files, renamed.changes))
      expect(next.diagnostics).toEqual([])
      served = next.model!
    }
    await withModelTarget(model, async (url) => {
      const owner = new pg.Client({ connectionString: url })
      await owner.connect()
      try {
        await seedMarker(owner, buildRuntimeCatalog(served))
        const actor = await seedRuntimeActor(owner)
        await withRuntimeLogin(
          url,
          [PLATFORM_ROLES.command, REQUEST_ROLE],
          async (login) => {
            const pool = new pg.Pool({ connectionString: login })
            try {
              await use({
                catalog: buildRuntimeCatalog(served),
                client: buildRuntimeCatalog(model),
                owner,
                pool,
                org: actor.org,
                session: sessionOf(actor.user),
              })
            } finally {
              await pool.end()
            }
          },
          "runtime_cmd"
        )
      } finally {
        await owner.end()
      }
    })
  })

/**
 * Запит старої вкладки (каталог `client`) на сервері з каталогом `catalog`:
 * ТЧ без колонки `note`, значення ядро зберігає. Імена реквізитів ТЧ беруться
 * з обох каталогів, а форма передачі тримається на колонках.
 */
async function updateKeepsColumn(env: Env) {
  const runtime = await createCommandRuntime({
    database: fromPgPool(env.pool),
    catalog: env.catalog,
  })
  const id = randomUUID()
  const kept = randomUUID()
  const added = randomUUID()
  const created = await runtime.run(env.session, {
    action: "create",
    object: GAUGE,
    id,
    values: { org: env.org },
    tabularSections: {
      lines: [
        {
          ref: kept,
          [lineQty(env.catalog)]: "1",
          note: "first",
        },
      ],
    },
  })
  const version = created.rows[0]!.version as number

  // Запит старої вкладки: рядки ТЧ без колонки `note`.
  const index = catalogIndex(env.client.objects)
  const entry = index.byRef.get(`${GAUGE.kind}.${GAUGE.name}`)!
  const qty = lineQty(env.client)
  const update: Operation = {
    action: "update",
    object: GAUGE,
    id,
    expectedVersion: version,
    values: {},
    tabularSections: {
      lines: [
        { ref: kept, [qty]: "2" },
        { ref: added, [qty]: "3" },
      ],
    },
  }
  const wire = operationToWire(index, update)
  if (!wire.ok) throw new Error(`unmapped: ${JSON.stringify(wire)}`)
  const handler = createDataHandler(runtime)
  const response = await handler(
    env.session,
    {
      subject: env.session.sub,
      request: {
        type: "run",
        operation: wire.value,
        kernels: { [entry.id]: entry.kernelHash },
      },
    },
    { secFetchSite: "same-origin", expectedOrigin: "https://app.example" }
  )
  expect(response.ok, JSON.stringify(response)).toBe(true)

  const { rows } = await env.owner.query(
    "SELECT id, qty::text AS qty, note FROM public.gauge_lines WHERE parent_id = $1 ORDER BY line_number",
    [id]
  )
  expect(rows).toEqual([
    { id: kept, qty: "2.0000000000", note: "first" },
    { id: added, qty: "3.0000000000", note: null },
  ])
}

/** Логічне ім'я реквізиту `qty` ТЧ `lines` у каталозі. */
function lineQty(catalog: RuntimeCatalog): string {
  const object = catalogIndex(catalog.objects).byRef.get(
    `${GAUGE.kind}.${GAUGE.name}`
  )!
  const lines = object.tabularSections.find((s) => s.name === "lines")!
  return lines.attributes.find((a) => a.column === "qty")!.name
}

describe("data handler over the engine target", () => {
  const target = heldEnv()
  let env: Env

  beforeAll(async () => {
    env = await target.open()
  }, 120_000)
  afterAll(() => target.close(), 60_000)

  it("an update with full section lines in wire form keeps the column the request does not name", () =>
    updateKeepsColumn(env))
})

describe("data handler after renaming a section attribute", () => {
  const target = heldEnv(true)
  let env: Env

  beforeAll(async () => {
    env = await target.open()
  }, 120_000)
  afterAll(() => target.close(), 60_000)

  it("the wire form of the old tab is unchanged: the same update keeps the column, the server sees the new name", async () => {
    expect(lineQty(env.client)).toBe("qty")
    expect(lineQty(env.catalog)).toBe("amount")
    await updateKeepsColumn(env)
  })
})

describe("data handler: no-right and a missing row look alike", () => {
  const target = heldEnv()
  let env: Env

  beforeAll(async () => {
    env = await target.open()
  }, 120_000)
  afterAll(() => target.close(), 60_000)

  // `docs/architecture/rights.md` «Політики запису й ядро команди»: наявність
  // `requestId` не розрізняє відмову за правом і відсутній рядок — обидві
  // відповіді й обидві події однакові після нормалізації полів, що різняться за
  // задумом.
  it("an update of a foreign row and of a missing id give the same response and event", async () => {
    const runtime = await createCommandRuntime({
      database: fromPgPool(env.pool),
      catalog: env.catalog,
    })
    const id = randomUUID()
    await runtime.run(env.session, {
      action: "create",
      object: GAUGE,
      id,
      values: { org: env.org },
    })
    const stranger = sessionOf((await seedRuntimeActor(env.owner)).user)

    const records: DiagnosticRecord[] = []
    const handler = createDataHandler(runtime, {
      diagnostics: (batch) => {
        records.push(...batch)
      },
    })
    const index = catalogIndex(env.catalog.objects)
    const entry = index.byRef.get(`${GAUGE.kind}.${GAUGE.name}`)!
    const attempt = async (target: string) => {
      const update: Operation = {
        action: "update",
        object: GAUGE,
        id: target,
        expectedVersion: 1,
        values: {},
      }
      const wire = operationToWire(index, update)
      if (!wire.ok) throw new Error(`unmapped: ${JSON.stringify(wire)}`)
      const requestId = randomUUID()
      const response = await handler(
        stranger,
        {
          subject: stranger.sub,
          request: {
            type: "run",
            operation: wire.value,
            kernels: { [entry.id]: entry.kernelHash },
          },
        },
        { secFetchSite: "same-origin", expectedOrigin: "https://app.example" },
        { requestId }
      )
      const event = records
        .map((r) => r.event)
        .find((e) => e.name === "data.request" && e.requestId === requestId)
      expect(event, "a data.request of the call").toBeDefined()
      expect(response.requestId).toBe(requestId)
      // Поля, що різняться за задумом, у порівняння не йдуть.
      const without = (value: object, drop: string[]) =>
        Object.fromEntries(
          Object.entries(value).filter(([key]) => !drop.includes(key))
        )
      return {
        response: without(response, ["requestId"]),
        event: without(event!, ["eventId", "time", "durationMs", "requestId"]),
      }
    }
    const foreign = await attempt(id)
    const missing = await attempt(randomUUID())
    expect(foreign.response.ok).toBe(false)
    expect(foreign).toEqual(missing)
  })
})
