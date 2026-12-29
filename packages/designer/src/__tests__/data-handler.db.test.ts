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
  SIGNAL_OUTBOX,
  catalogIndex,
  defineObjectModule,
  operationToWire,
  quoteIdent,
  type DiagnosticRecord,
  type MetadataRef,
  type ObjectModule,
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
  GAUGE_TABLE,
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
const GAUGE_LOG: MetadataRef = { kind: "Catalog", name: "GaugeLog" }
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
    values: { description: "Gauge", org: env.org },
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
  const version = created.operations[0]!.row!.version as number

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

  // ADR-0172: наявність `requestId` не розрізняє відмову за правом і відсутній
  // рядок — обидві відповіді й обидві події однакові після нормалізації полів,
  // що різняться за задумом.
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
      values: { description: "Gauge", org: env.org },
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

// Епоха, у якій клієнт дістав `expectedVersion` (`docs/architecture/server-command.md`
// «Кроки команди», крок 7). DB-рівень: чуже значення під тим самим номером,
// відкат фаз і сигналу та скидання епохи дає лише Postgres.
describe("data handler: the epoch of expectedVersion", () => {
  const target = heldEnv()
  let env: Env

  beforeAll(async () => {
    env = await target.open()
  }, 120_000)
  afterAll(() => target.close(), 60_000)

  const OUTBOX = `${quoteIdent(SIGNAL_OUTBOX.schema)}.${quoteIdent(SIGNAL_OUTBOX.name)}`
  const FORMS = ["operation", "batch"] as const
  type Form = (typeof FORMS)[number]

  const stored = async (id: string) =>
    (
      await env.owner.query<{ reading: number; version: number }>(
        `SELECT reading::int AS reading, version::int AS version FROM public.${GAUGE_TABLE} WHERE id = $1`,
        [id]
      )
    ).rows[0]

  /** Кількість сигналів в outbox — читає власник. */
  const signals = async () =>
    (
      await env.owner.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${OUTBOX}`
      )
    ).rows[0]!.n

  /** Обробник над рантаймом з `beforeWrite` і лічильником `afterCommit`. */
  async function handlerWithHook() {
    const ran = { beforeWrite: 0, afterCommit: 0 }
    const module = defineObjectModule({
      beforeWrite: ({ draft }) => {
        ran.beforeWrite++
        return draft
      },
      onWrite: ({ ctx }) => {
        ctx.afterCommit(() => {
          ran.afterCommit++
        })
      },
    })
    const runtime = await createCommandRuntime({
      database: fromPgPool(env.pool),
      catalog: env.catalog,
      objectModules: { "Catalog.Gauge": module as ObjectModule<object> },
    })
    const handler = createDataHandler(runtime)
    const index = catalogIndex(env.catalog.objects)
    const send = (operations: Operation[], form: Form, extra: object = {}) => {
      const wire = operations.map((operation) => {
        const mapped = operationToWire(index, operation)
        if (!mapped.ok) throw new Error(`unmapped: ${JSON.stringify(mapped)}`)
        return mapped.value
      })
      const kernels = Object.fromEntries(
        [GAUGE, GAUGE_LOG].map((ref) => {
          const entry = index.byRef.get(`${ref.kind}.${ref.name}`)!
          return [entry.id, entry.kernelHash]
        })
      )
      return handler(
        env.session,
        {
          subject: env.session.sub,
          request: {
            type: "run",
            ...(form === "batch" ? { batch: wire } : { operation: wire[0] }),
            kernels,
            ...extra,
          },
        },
        { secFetchSite: "same-origin", expectedOrigin: "https://app.example" }
      )
    }
    return { runtime, send, ran }
  }

  /**
   * Рядок, прочитаний у старій епосі, і база після відновлення: нова епоха, а
   * під тим самим номером версії — чуже значення. Звичайний запис підняв би
   * номер, тож значення міняє власник з вимкненим тригером версії.
   */
  async function restored() {
    const { runtime, send, ran } = await handlerWithHook()
    const id = randomUUID()
    const created = await runtime.run(env.session, {
      action: "create",
      object: GAUGE,
      id,
      values: { description: "Gauge", org: env.org, reading: 1 },
    })
    const version = created.operations[0]!.writtenVersion!
    const epoch = created.epoch!
    await env.owner.query("SELECT simetra.reset_row_version_epoch()")
    await env.owner.query("BEGIN")
    try {
      await env.owner.query(
        `ALTER TABLE public.${GAUGE_TABLE} DISABLE TRIGGER USER`
      )
      await env.owner.query(
        `UPDATE public.${GAUGE_TABLE} SET reading = 77 WHERE id = $1`,
        [id]
      )
      await env.owner.query(
        `ALTER TABLE public.${GAUGE_TABLE} ENABLE TRIGGER USER`
      )
      await env.owner.query("COMMIT")
    } catch (error) {
      await env.owner.query("ROLLBACK")
      throw error
    }
    const { rows } = await env.owner.query<{ epoch: string }>(
      "SELECT simetra.row_version_epoch() AS epoch"
    )
    const current = rows[0]!.epoch
    // Стан, про який кейс: інша епоха, той самий номер, чуже значення.
    expect(current).not.toBe(epoch)
    expect(await stored(id)).toEqual({ reading: 77, version })
    ran.beforeWrite = 0
    ran.afterCommit = 0
    const update: Operation = {
      action: "update",
      object: GAUGE,
      id,
      expectedVersion: version,
      values: { reading: 2 },
    }
    return { send, ran, id, version, epoch, current, update }
  }

  const refusalOf = (
    response: Awaited<ReturnType<ReturnType<typeof createDataHandler>>>
  ) => {
    if (response.ok) throw new Error("the command succeeded")
    return response.error
  }
  const objectId = (ref: MetadataRef) =>
    catalogIndex(env.catalog.objects).byRef.get(`${ref.kind}.${ref.name}`)!.id

  it.each(FORMS)(
    "%s: a foreign epoch with an equal version is refused, the row, afterCommit and signals stay untouched",
    async (form) => {
      const { send, ran, id, version, epoch, current, update } =
        await restored()
      const before = await signals()
      const refused = await send([update], form, { versionEpoch: epoch })
      // Стан — перед кодом відмови: звірка після `COMMIT` дала б той самий код
      // над уже записаним рядком. Хук виконано, тож відмова стоїть після фаз.
      expect({
        row: await stored(id),
        ran: { ...ran },
        signals: await signals(),
      }).toEqual({
        row: { reading: 77, version },
        ran: { beforeWrite: 1, afterCommit: 0 },
        signals: before,
      })
      expect(refusalOf(refused)).toEqual({
        code: "command.conflict",
        reason: "version",
        object: objectId(GAUGE),
        fate: "not_applied",
      })

      // Контроль: та сама команда з епохою бази проходить, і тоді є і дія, і
      // сигнал — інакше їхня відсутність вище нічого не доводила б.
      const passed = await send([update], form, { versionEpoch: current })
      expect(passed.ok, JSON.stringify(passed)).toBe(true)
      expect((await stored(id))!.reading).toBe(2)
      expect(ran).toEqual({ beforeWrite: 2, afterCommit: 1 })
      expect(await signals()).toBeGreaterThan(before)
    }
  )

  it.each(FORMS)(
    "%s: without the field only the number is compared",
    async (form) => {
      const { send, id, update } = await restored()
      const response = await send([update], form)
      expect(response.ok, JSON.stringify(response)).toBe(true)
      expect((await stored(id))!.reading).toBe(2)
    }
  )

  // Різні номери судить ядро, до звірки епохи; його номер — нової епохи.
  it.each(FORMS)(
    "%s: a foreign epoch with another version is the conflict of the kernel, the row stays untouched",
    async (form) => {
      const { send, ran, id, version, epoch, update } = await restored()
      const refused = await send(
        [{ ...update, expectedVersion: version + 1 } as Operation],
        form,
        { versionEpoch: epoch }
      )
      expect(await stored(id)).toEqual({ reading: 77, version })
      // Чужу версію судить замок, ще до хука.
      expect(ran).toEqual({ beforeWrite: 0, afterCommit: 0 })
      expect(refusalOf(refused)).toEqual({
        code: "command.conflict",
        reason: "version",
        object: objectId(GAUGE),
        currentVersion: version,
        fate: "not_applied",
      })
    }
  )

  it("create alone passes with a foreign epoch; with an update after it the batch is refused", async () => {
    const { send, id, version, epoch, update } = await restored()
    const create = (): Operation & { id: string } => ({
      action: "create",
      object: GAUGE_LOG,
      id: randomUUID(),
      values: { description: "Log", org: env.org },
    })
    const exists = async (log: string) =>
      (
        await env.owner.query("SELECT 1 FROM public.gauge_log WHERE id = $1", [
          log,
        ])
      ).rowCount === 1
    for (const form of FORMS) {
      const alone = create()
      const response = await send([alone], form, { versionEpoch: epoch })
      expect(response.ok, JSON.stringify(response)).toBe(true)
      expect(await exists(alone.id)).toBe(true)
    }
    const first = create()
    const refused = await send([first, update], "batch", {
      versionEpoch: epoch,
    })
    // Об'єкт — операції з `expectedVersion`, а не першої в пакеті.
    expect(refusalOf(refused)).toEqual({
      code: "command.conflict",
      reason: "version",
      object: objectId(GAUGE),
      fate: "not_applied",
    })
    expect(await exists(first.id)).toBe(false)
    expect(await stored(id)).toEqual({ reading: 77, version })
  })

  it.each(FORMS)("%s: a malformed epoch is command.invalid", async (form) => {
    const { send, ran, id, version, epoch, update } = await restored()
    for (const versionEpoch of [epoch.slice(1), "not-hex"]) {
      const refused = await send([update], form, { versionEpoch })
      expect(refusalOf(refused)).toMatchObject({
        code: "command.invalid",
        fate: "not_applied",
      })
    }
    expect(ran.beforeWrite).toBe(0)
    expect(await stored(id)).toEqual({ reading: 77, version })
  })
})
