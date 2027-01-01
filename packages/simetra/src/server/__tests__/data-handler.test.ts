import {
  BATCH_MAX,
  CommandFailure,
  LIMIT_REASONS,
  TABULAR_LINES_MAX,
  catalogIndex,
  dataResponseSchema,
  runResponseSchema,
  diagnosticEventSchema,
  pathFromWire,
  pathToWire,
  runtimeCatalogSchema,
  READ_BATCH_MAX,
  RESPONSE_BUDGET_BYTES,
  rightsValueSchema,
  versionValueSchema,
  wireReadPartsResultSchema,
  wireReadResultSchema,
  type CommandError,
  type DataResponse,
  type ObjectModule,
  type RuntimeCatalog,
} from "simetra/model"
import { describe, expect, it, vi } from "vitest"
import { checkCompatibility } from "../compatibility"
import { createDataHandler as createRawHandler } from "../data-handler"
import { prepareInput } from "../phase"
import type { RequestOrigin } from "../origin"
import type { CommandRuntime } from "../runtime"
import {
  COMPANY,
  ID,
  OTHER,
  REGION,
  attributeOf,
  client,
  commandObject,
  link,
  region,
  sample,
} from "./fixtures"
import {
  HARNESS_EPOCH,
  fieldSave,
  session,
  setup,
  type Override,
} from "./harness"
import { fullSink, recordsOf } from "./diagnostics-support"
import { handlerRecorder, viewKeeping } from "./handler-recorder"
import {
  REGISTER_ID,
  doc,
  otherDoc,
  registerCatalog,
  PRICES_ID,
  TAGS_ID,
  prices,
  stock,
  tags,
  writeCatalog,
} from "./register-fixtures"

// Справжня звірка; кейс «`unknown` після звірки» підміняє один виклик.
vi.mock("../compatibility", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../compatibility")>()
  return { ...actual, checkCompatibility: vi.fn(actual.checkCompatibility) }
})

/**
 * Обробник конверта (`docs/architecture/data-read.md` «Конверт і обробник») над
 * справжнім рантаймом і порт-фейком бази: лічильники викликів рантайму й порту
 * показують, що відмова кроків 0–3 не доходить ні до перекладу, ні до бази.
 */

const handlerCatalog: RuntimeCatalog = runtimeCatalogSchema.parse({
  format: 1,
  sortLanguage: "en-US",
  timezone: "UTC",
  platformVersion: "0.0.0-test",
  scopeKinds: false,
  snapshotHash: "hash-1",
  rightsSnapshot: true,
  objects: [client, region, link, sample],
})
const HASH = handlerCatalog.snapshotHash

const SECTION = sample.tabularSections[0]!.id
const UNKNOWN = "00000000-0000-4000-8000-0000000000ee"
const KERNELS = {
  [client.id]: client.kernelHash,
  [link.id]: link.kernelHash,
  [sample.id]: sample.kernelHash,
}
const HTTP: RequestOrigin = {
  secFetchSite: "same-origin",
  origin: "https://app.example",
  expectedOrigin: "https://app.example",
}
const IN_PROCESS: RequestOrigin = { inProcess: true }
const SUBJECT = session.sub

const envelope = (request: unknown, subject: unknown = SUBJECT) => ({
  subject,
  request,
})
const runOf = (operation: object, kernels: object = KERNELS) =>
  envelope({ type: "run", operation, kernels })
const batchOf = (batch: object[], kernels: object = KERNELS) =>
  envelope({ type: "run", batch, kernels })
const readItems = (items: unknown[]) => envelope({ type: "read", items })
const queryPart = (query: object) => ({
  type: "query",
  query: { object: region.id, limit: 10, ...query },
})
const readOf = (query: object) => readItems([queryPart(query)])
const samplePart = (query: object) => queryPart({ object: sample.id, ...query })
const VERSION_PART = { type: "version" }

const createClient = {
  action: "create",
  object: client.id,
  id: ID,
  values: { code: "A", company_id: COMPANY },
}
const deleteLink = {
  action: "delete",
  object: link.id,
  id: ID,
  expectedVersion: 1,
}

/** Рядок читання `region` у відповіді бази — для кейсу успішного читання. */
const regionRows: Override = (text) =>
  text.includes('"public"."region" t')
    ? { rows: [{ row: JSON.stringify({ id: ID, version: 2, code: "R" }) }] }
    : undefined

const SNAPSHOT = {
  userId: null,
  scopeSets: [],
  rights: [],
  members: [],
  heldContainers: [],
  dimensionValues: [],
}
/** Відповідь функції знімка прав — для кейсів частини `rights`. */
const rightsAnswer: Override = (text, params) =>
  text.includes("rights_client_snapshot")
    ? { rows: [{ snapshot: JSON.stringify(SNAPSHOT) }] }
    : regionRows(text, params)

/** Лічильник викликів рантайму поверх справжнього: «порт не викликано». */
function counted(runtime: CommandRuntime) {
  const calls = { run: 0, read: 0, readParts: 0 }
  let current = runtime
  const wrapped: CommandRuntime = {
    catalog: runtime.catalog,
    // Вид на виклик — той самий дубль: підміни й лічильники не губляться, а
    // виклики йдуть у вид, що несе `requestId`.
    withRequest: (context) => {
      current = runtime.withRequest(context)
      return wrapped
    },
    run: (...args) => {
      calls.run++
      return current.run(...args)
    },
    read: (...args) => {
      calls.read++
      return current.read(...args)
    },
    readParts: (...args) => {
      calls.readParts++
      return current.readParts(...args)
    },
    report: (...args) => current.report(...args),
    fill: (...args) => current.fill(...args),
    rightsSnapshot: (...args) => current.rightsSnapshot(...args),
    authorizeChannels: (...args) => current.authorizeChannels(...args),
    checkUpload: (...args) => current.checkUpload(...args),
    attachFile: (...args) => current.attachFile(...args),
    reconcileFiles: (store, options) => runtime.reconcileFiles(store, options),
    bindFileStore: (store) => runtime.bindFileStore(store),
    rebindFileStore: (store) => runtime.rebindFileStore(store),
    acceptInvitation: (...args) => current.acceptInvitation(...args),
    workspaces: (...args) => current.workspaces(...args),
    principalEnroll: (...args) => current.principalEnroll(...args),
    principalSession: (...args) => current.principalSession(...args),
    systemSession: (...args) => current.systemSession(...args),
    principalKeys: (...args) => current.principalKeys(...args),
  }
  return { runtime: wrapped, calls }
}

/** Тип запиту з сирого конверта тесту; вхід, що кидає при читанні, — не запис. */
function isRunRequest(request: unknown): boolean {
  try {
    return (
      (request as { request?: { type?: unknown } } | null)?.request?.type ===
      "run"
    )
  } catch {
    return false
  }
}

/**
 * Обробник під тестом: кожна відповідь проходить схему за типом запиту —
 * `run` схемою відповіді запису (помилка без `fate` не пройде), решта —
 * схемою читання (поле `fate` не пройде).
 */
function createDataHandler(...args: Parameters<typeof createRawHandler>) {
  const handle = createRawHandler(...args)
  return async (...call: Parameters<typeof handle>): Promise<DataResponse> => {
    const response = await handle(...call)
    const schema = isRunRequest(call[1])
      ? runResponseSchema
      : dataResponseSchema
    expect(schema.parse(response)).toStrictEqual(response)
    return response
  }
}

async function harness(
  override?: Override,
  objectModules?: Record<string, ObjectModule<object>>
) {
  const { db, runtime } = await setup(override, {
    catalog: handlerCatalog,
    ...(objectModules === undefined ? {} : { objectModules }),
  })
  const { runtime: wrapped, calls } = counted(runtime)
  const log = handlerRecorder()
  const handle = createDataHandler(wrapped, { diagnostics: log.diagnostics })
  return { db, calls, log, handle, runtime: wrapped }
}

/** Відповідь несе `serverHash` каталогу (схему судить обгортка обробника). */
function checkedResponse(response: DataResponse): DataResponse {
  expect(response.serverHash).toBe(HASH)
  return response
}

const errorOf = (response: DataResponse) => {
  checkedResponse(response)
  if (response.ok)
    throw new Error(`expected a failure: ${JSON.stringify(response)}`)
  return response.error
}

const valueOf = (response: DataResponse) => {
  checkedResponse(response)
  if (!response.ok)
    throw new Error(`expected a value: ${JSON.stringify(response.error)}`)
  return response.value
}

/** Елементи відповіді `read`: значення кожної частини чи її помилка. */
const itemsOf = (response: DataResponse) =>
  wireReadPartsResultSchema.parse(valueOf(response)).items

/** Значення єдиної частини відповіді `read`. */
const partValueOf = (response: DataResponse) => {
  const [item] = itemsOf(response)
  if (item?.ok !== true)
    throw new Error(`expected a part value: ${JSON.stringify(item)}`)
  return item.value
}

/** Помилка єдиної частини відповіді `read`. */
const partErrorOf = (response: DataResponse) => {
  const [item] = itemsOf(response)
  if (item?.ok !== false)
    throw new Error(`expected a part error: ${JSON.stringify(item)}`)
  return item.error
}

/** Значення, будь-яке читання якого кидає. */
function revoked(): object {
  const { proxy, revoke } = Proxy.revocable({}, {})
  revoke()
  return proxy
}

describe("createDataHandler: steps 0–3 never reach the runtime or the port", () => {
  const tabular = Array.from({ length: TABULAR_LINES_MAX + 1 }, () => ({}))
  const overflowing = {
    action: "create",
    object: sample.id,
    id: ID,
    tabularSections: { [SECTION]: tabular },
  }
  const HOSTILE = ["nope", '"code"', "public.code", "code;", "ctid"]

  it.each<[string, unknown, RequestOrigin, object]>([
    // Крок 0: походження перевіряється раніше за конверт.
    [
      "чужий сайт на невалідному конверті — forbidden, не invalid",
      { garbage: true },
      { secFetchSite: "cross-site", expectedOrigin: "https://app.example" },
      { code: "command.forbidden", reason: LIMIT_REASONS.origin },
    ],
    [
      "inProcess + run — forbidden",
      runOf(createClient),
      IN_PROCESS,
      {
        fate: "not_applied",
        code: "command.forbidden",
        reason: LIMIT_REASONS.origin,
      },
    ],
    [
      "без заголовків — forbidden",
      readOf({}),
      { expectedOrigin: "https://app.example" },
      { code: "command.forbidden", reason: LIMIT_REASONS.origin },
    ],
    // Крок 1: конверт.
    [
      "невалідний конверт — invalid",
      { subject: SUBJECT },
      HTTP,
      { code: "command.invalid", path: "request", pathKind: "structural" },
    ],
    [
      "без subject",
      { request: { type: "read", items: [VERSION_PART] } },
      HTTP,
      { code: "command.invalid", path: "subject", pathKind: "structural" },
    ],
    [
      "вхід, що кидає при читанні — invalid без path",
      revoked(),
      HTTP,
      { code: "command.invalid" },
    ],
    [
      "пакет понад BATCH_MAX — batch-too-large без path",
      batchOf(Array.from({ length: BATCH_MAX + 1 }, () => deleteLink)),
      HTTP,
      {
        fate: "not_applied",
        code: "command.invalid",
        reason: LIMIT_REASONS.batchTooLarge,
      },
    ],
    [
      "ТЧ понад межу — <id ТЧ> з object",
      runOf(overflowing),
      HTTP,
      {
        fate: "not_applied",
        code: "command.invalid",
        reason: LIMIT_REASONS.tabularTooLarge,
        path: SECTION,
        pathKind: "attribute",
        object: sample.id,
      },
    ],
    [
      "ТЧ понад межу в пакеті — без індексу пакета, object операції",
      batchOf([deleteLink, overflowing]),
      HTTP,
      {
        fate: "not_applied",
        code: "command.invalid",
        reason: LIMIT_REASONS.tabularTooLarge,
        path: SECTION,
        pathKind: "attribute",
        object: sample.id,
      },
    ],
    [
      "delete без expectedVersion — шлях від операції, з object",
      runOf({ action: "delete", object: link.id, id: ID }),
      HTTP,
      {
        fate: "not_applied",
        code: "command.invalid",
        path: "expectedVersion",
        pathKind: "structural",
        object: link.id,
      },
    ],
    [
      "пакет: шлях без batch.<i>, object операції за індексом",
      batchOf([deleteLink, { action: "delete", object: client.id, id: ID }]),
      HTTP,
      {
        fate: "not_applied",
        code: "command.invalid",
        path: "expectedVersion",
        pathKind: "structural",
        object: client.id,
      },
    ],
    [
      "object не UUID — без object",
      runOf({
        action: "delete",
        object: "Catalog.Link",
        id: ID,
        expectedVersion: 1,
      }),
      HTTP,
      {
        fate: "not_applied",
        code: "command.invalid",
        path: "object",
        pathKind: "structural",
      },
    ],
    // Старий запит — нове розгортання: вкладка перезавантажується (без шимів).
    [
      "окремий запит version — stale-client",
      envelope({ type: "version" }),
      HTTP,
      { code: "command.stale-client" },
    ],
    [
      "read з query замість items — stale-client",
      envelope({ type: "read", query: { object: region.id, limit: 10 } }),
      HTTP,
      { code: "command.stale-client" },
    ],
    [
      "невідомий тип запиту — stale-client",
      envelope({ type: "receipt" }),
      HTTP,
      { code: "command.stale-client" },
    ],
    [
      "read понад READ_BATCH_MAX частин — batch-too-large без path",
      readItems(Array.from({ length: READ_BATCH_MAX + 1 }, () => VERSION_PART)),
      HTTP,
      { code: "command.invalid", reason: LIMIT_REASONS.batchTooLarge },
    ],
    [
      "read без частин — invalid",
      readItems([]),
      HTTP,
      { code: "command.invalid", path: "items", pathKind: "structural" },
    ],
    // Крок 2: сесія.
    [
      "subject ≠ sub сесії — session-changed до звірки",
      // Запит ще й несумісний: відмова сесії йде раніше за звірку.
      { ...runOf({ ...createClient, object: UNKNOWN }, {}), subject: "user-2" },
      HTTP,
      {
        fate: "not_applied",
        code: "command.unauthenticated",
        reason: LIMIT_REASONS.sessionChanged,
      },
    ],
    [
      "read: subject ≠ sub — відмова всього запиту",
      { ...readItems([VERSION_PART, queryPart({})]), subject: "user-2" },
      HTTP,
      {
        code: "command.unauthenticated",
        reason: LIMIT_REASONS.sessionChanged,
      },
    ],
    // Крок 3: звірка сумісності.
    [
      "невідомий UUID об'єкта",
      runOf({ ...createClient, object: UNKNOWN }),
      HTTP,
      { fate: "not_applied", code: "command.stale-client", object: UNKNOWN },
    ],
    [
      "операція без запису в kernels",
      runOf(createClient, {}),
      HTTP,
      { fate: "not_applied", code: "command.stale-client", object: client.id },
    ],
    [
      "пакет з однією несумісною операцією — відмова цілком",
      batchOf([deleteLink, createClient], { [link.id]: link.kernelHash }),
      HTTP,
      { fate: "not_applied", code: "command.stale-client", object: client.id },
    ],
    ...HOSTILE.map((name): [string, unknown, RequestOrigin, object] => [
      `run: вороже ім'я ${name}`,
      runOf({ ...createClient, values: { [name]: "x" } }),
      HTTP,
      { fate: "not_applied", code: "command.stale-client", object: client.id },
    ]),
  ])("%s", async (_, request, origin, expected) => {
    const { db, calls, handle } = await harness()
    expect(errorOf(await handle(session, request, origin))).toStrictEqual(
      expected
    )
    expect(calls).toStrictEqual({ run: 0, read: 0, readParts: 0 })
    expect(db.calls).toStrictEqual([])
  })

  // Відмова частини — лише цій частині: відповідь `ok`, частина з помилкою.
  it.each<[string, unknown, object]>([
    [
      "читання: шлях від запиту, з object",
      queryPart({ limit: 0 }),
      {
        code: "command.invalid",
        path: "limit",
        pathKind: "structural",
        object: region.id,
      },
    ],
    [
      "known у формі, що його не бере — known-form",
      {
        type: "query",
        query: {
          object: region.id,
          count: true,
          known: { epoch: "a".repeat(64), keys: [], versions: [] },
        },
      },
      {
        code: "command.invalid",
        reason: "known-form",
        path: "known",
        pathKind: "structural",
        object: region.id,
      },
    ],
    [
      "частина без query",
      { type: "query" },
      { code: "command.invalid", path: "query", pathKind: "structural" },
    ],
    ["частина не об'єкт", "version", { code: "command.invalid" }],
    ["частина, що кидає при читанні", revoked(), { code: "command.invalid" }],
    ...HOSTILE.map((name): [string, unknown, object] => [
      `read where: вороже ім'я ${name}`,
      samplePart({ where: { attribute: name, op: "eq", value: "x" } }),
      { code: "command.stale-client", object: sample.id },
    ]),
    [
      "read where: колонка мітки пари",
      samplePart({
        where: { attribute: "subject_type", op: "eq", value: "x" },
      }),
      { code: "command.stale-client", object: sample.id },
    ],
    [
      "read orderBy: колонка мітки пари",
      samplePart({
        orderBy: [{ attribute: "subject_type", direction: "asc" }],
      }),
      { code: "command.stale-client", object: sample.id },
    ],
    [
      "read include: колонка мітки пари",
      samplePart({ include: ["subject_type"] }),
      { code: "command.stale-client", object: sample.id },
    ],
    [
      "невідомий UUID об'єкта частини",
      queryPart({ object: UNKNOWN }),
      { code: "command.stale-client", object: UNKNOWN },
    ],
  ])("частина: %s", async (_, part, expected) => {
    const { db, calls, handle } = await harness()
    const response = await handle(session, readItems([part]), HTTP)
    expect(itemsOf(response)).toStrictEqual([{ ok: false, error: expected }])
    expect(calls).toStrictEqual({ run: 0, read: 0, readParts: 0 })
    expect(db.calls).toStrictEqual([])
  })

  it.each<[string, unknown]>([
    ["без sub", { role: "simetra_user" }],
    ["порожній sub", { sub: "" }],
    ["сесія, що кидає", revoked()],
  ])("невалідна сесія (%s) — unauthenticated", async (_, claims) => {
    const { db, calls, handle } = await harness()
    const response = await handle(
      claims as typeof session,
      runOf(createClient),
      HTTP
    )
    expect(errorOf(response)).toStrictEqual({
      code: "command.unauthenticated",
      fate: "not_applied",
    })
    expect(calls).toStrictEqual({ run: 0, read: 0, readParts: 0 })
    expect(db.calls).toStrictEqual([])
  })

  it("re-checks the parsed type against inProcess: a type swapped after step 0 is forbidden", async () => {
    const { db, calls, handle } = await harness()
    let reads = 0
    // Перше читання (крок 0) бачить `read`, розбір конверта — уже `run`.
    const request = {
      operation: createClient,
      kernels: KERNELS,
      get type() {
        return reads++ === 0 ? "read" : "run"
      },
    }
    const response = await handle(session, envelope(request), IN_PROCESS)
    expect(reads).toBeGreaterThan(1)
    // Розібраний запит — запис, тож відмова повторної звірки несе долю.
    expect(errorOf(response)).toStrictEqual({
      code: "command.forbidden",
      reason: LIMIT_REASONS.origin,
      fate: "not_applied",
    })
    expect(calls).toStrictEqual({ run: 0, read: 0, readParts: 0 })
    expect(db.calls).toStrictEqual([])
  })

  it("without the origin argument does not compile and is forbidden at runtime", async () => {
    const { calls, handle } = await harness()
    // @ts-expect-error походження — обов'язковий аргумент обробника
    const response = await handle(session, readItems([VERSION_PART]))
    expect(errorOf(response)).toStrictEqual({
      code: "command.forbidden",
      reason: LIMIT_REASONS.origin,
    })
    expect(calls).toStrictEqual({ run: 0, read: 0, readParts: 0 })
  })
})

describe("createDataHandler: steps 4–6", () => {
  it("a version part — the runtime catalog, without the runtime or the port", async () => {
    const { db, calls, handle } = await harness()
    const response = await handle(
      session,
      readItems([VERSION_PART]),
      IN_PROCESS
    )
    // Без частин `query` транзакції немає: епохи теж.
    expect(valueOf(response)).toMatchObject({ epoch: null })
    expect(versionValueSchema.parse(partValueOf(response))).toStrictEqual({
      snapshotHash: HASH,
      objects: {
        [client.id]: client.kernelHash,
        [region.id]: region.kernelHash,
        [link.id]: link.kernelHash,
        [sample.id]: sample.kernelHash,
      },
    })
    expect(calls).toStrictEqual({ run: 0, read: 0, readParts: 0 })
    expect(db.calls).toStrictEqual([])
  })

  it("the rights part alone under inProcess opens the transaction and returns the snapshot", async () => {
    const { db, calls, handle } = await harness(rightsAnswer)
    const response = await handle(
      session,
      readItems([{ type: "rights" }]),
      IN_PROCESS
    )
    expect(valueOf(response)).toMatchObject({ epoch: HARNESS_EPOCH })
    expect(rightsValueSchema.parse(partValueOf(response))).toMatchObject({
      snapshot: SNAPSHOT,
    })
    expect(calls.readParts).toBe(1)
    expect(db.calls).toContainEqual(
      expect.objectContaining({
        text: expect.stringContaining("rights_client_snapshot"),
      })
    )
  })

  it("a duplicate rights part refuses the whole request with command.invalid", async () => {
    const { db, calls, handle } = await harness(rightsAnswer)
    const response = await handle(
      session,
      readItems([{ type: "rights" }, queryPart({}), { type: "rights" }]),
      HTTP
    )
    expect(errorOf(response)).toMatchObject({ code: "command.invalid" })
    expect(calls).toStrictEqual({ run: 0, read: 0, readParts: 0 })
    expect(db.calls).toStrictEqual([])
  })

  it("a type flipped between the envelope and the part parse still gives one rights part per request", async () => {
    const { db, calls, handle } = await harness(rightsAnswer)
    // Конверт читає `type` один раз, розбір частини — далі: геттер першого
    // читання каже `version`, решти — `rights`.
    const flipping = () => {
      let reads = 0
      return {
        get type() {
          return reads++ === 0 ? "version" : "rights"
        },
      }
    }
    const response = await handle(
      session,
      readItems([flipping(), flipping()]),
      HTTP
    )
    expect(errorOf(response)).toMatchObject({ code: "command.invalid" })
    expect(calls.readParts).toBe(0)
    expect(db.calls).toStrictEqual([])
  })

  it("COMMIT answered ROLLBACK refuses every part: the batch refusal outranks the decided parts", async () => {
    // Відповідь діє лише на читання пакета: створення рантайму теж має `COMMIT`.
    let armed = false
    const { db, handle } = await harness((text, params) =>
      armed && text === "COMMIT"
        ? { command: "ROLLBACK" }
        : regionRows(text, params)
    )
    armed = true
    const items = itemsOf(await handle(session, readOf({}), IN_PROCESS))
    expect(items).toStrictEqual([
      { ok: false, error: { code: "command.internal" } },
    ])
    expect(db.calls.at(-1)).toStrictEqual({ release: true })
  })

  it("read under inProcess returns wire rows", async () => {
    const { calls, handle } = await harness(regionRows)
    const value = valueOf(await handle(session, readOf({}), IN_PROCESS))
    expect(value).toStrictEqual({
      epoch: HARNESS_EPOCH,
      items: [
        { ok: true, value: { rows: [{ id: ID, version: "2", code: "R" }] } },
      ],
    })
    expect(calls).toStrictEqual({ run: 0, read: 0, readParts: 1 })
  })

  it("parts in request order: a refused part, a version and a read — one runtime call", async () => {
    const { calls, handle, runtime } = await harness(rightsAnswer)
    const readParts = vi.spyOn(runtime, "readParts")
    const items = itemsOf(
      await handle(
        session,
        readItems([
          queryPart({ limit: 0 }),
          VERSION_PART,
          { type: "rights" },
          queryPart({}),
          { type: "future" },
        ]),
        HTTP
      )
    )
    expect(items[0]).toStrictEqual({
      ok: false,
      error: {
        code: "command.invalid",
        path: "limit",
        pathKind: "structural",
        object: region.id,
      },
    })
    expect(items[1]).toMatchObject({ ok: true, value: { snapshotHash: HASH } })
    expect(items[2]).toMatchObject({
      ok: true,
      value: { snapshot: SNAPSHOT },
    })
    expect(items[3]).toStrictEqual({
      ok: true,
      value: { rows: [{ id: ID, version: "2", code: "R" }] },
    })
    // Невідомий тип частини — новіший клієнт: відмова лише їй, не stale-client.
    expect(items[4]).toMatchObject({
      ok: false,
      error: { code: "command.invalid" },
    })
    expect(calls.readParts).toBe(1)
    // У рантайм ідуть лише частини `rights` і `query`, останній — без `known`.
    expect(readParts.mock.calls[0]![1]).toStrictEqual([
      { type: "rights" },
      {
        type: "query",
        query: { object: { kind: "Catalog", name: "Region" }, limit: 10 },
      },
    ])
  })

  it("a stale part fails alone; the other part reads", async () => {
    const { handle } = await harness(regionRows)
    const items = itemsOf(
      await handle(
        session,
        readItems([
          samplePart({ where: { attribute: "ctid", op: "isNull" } }),
          queryPart({}),
        ]),
        HTTP
      )
    )
    expect(items).toStrictEqual([
      { ok: false, error: { code: "command.stale-client", object: sample.id } },
      { ok: true, value: { rows: [{ id: ID, version: "2", code: "R" }] } },
    ])
  })

  it("known goes to the runtime beside the logical query", async () => {
    const { handle, runtime } = await harness()
    const readParts = vi.spyOn(runtime, "readParts")
    const known = { epoch: "a".repeat(64), keys: [ID], versions: ["2"] }
    itemsOf(
      await handle(
        session,
        readItems([
          { type: "query", query: { object: region.id, limit: 10, known } },
        ]),
        HTTP
      )
    )
    expect(readParts.mock.calls[0]![1]).toStrictEqual([
      {
        type: "query",
        query: { object: { kind: "Catalog", name: "Region" }, limit: 10 },
        known,
      },
    ])
  })

  it("over READ_BATCH_STATEMENTS_MAX statements — batch-too-large before the database", async () => {
    // Дві різні цілі `include` — два оператори понад запит частини: у
    // каталозі обробника `backup` веде на `client`, а не на `region`.
    const wide = {
      ...link,
      attributes: link.attributes.map((a) =>
        a.name === "backup"
          ? { ...a, ref: { ...a.ref!, object: client.id } }
          : a
      ),
    }
    const { db, runtime } = await setup(undefined, {
      catalog: runtimeCatalogSchema.parse({
        ...handlerCatalog,
        objects: [client, region, wide, sample],
      }),
    })
    const handle = createDataHandler(runtime)
    // Частина — до трьох операторів; 11 × 3 > READ_BATCH_STATEMENTS_MAX.
    const part = queryPart({
      object: link.id,
      include: ["region_id", "backup_id"],
    })
    const response = await handle(
      session,
      readItems(Array.from({ length: 11 }, () => part)),
      HTTP
    )
    expect(errorOf(response)).toStrictEqual({
      code: "command.invalid",
      reason: LIMIT_REASONS.batchTooLarge,
    })
    expect(db.calls).toStrictEqual([])
  })

  // Рядки по ~1,5 МіБ: два вміщуються в бюджет відповіді, три — ні.
  const bigRegionRows =
    (n: number): Override =>
    (text) =>
      text.includes('"public"."region" t')
        ? {
            rows: Array.from({ length: n }, (_, i) => ({
              row: JSON.stringify({
                id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
                version: 1,
                code: "x".repeat(1_500_000),
              }),
            })),
          }
        : undefined

  it("a page over the response budget is a strict prefix with more", async () => {
    const { handle } = await harness(bigRegionRows(3))
    const value = wireReadResultSchema.parse(
      partValueOf(await handle(session, readOf({}), IN_PROCESS))
    )
    if (!("rows" in value)) throw new Error("expected rows")
    expect(value.more).toBe(true)
    expect(value.rows.length).toBeGreaterThan(0)
    expect(value.rows.length).toBeLessThan(3)
  })

  it("a key read over the response budget is response-too-large with serverHash", async () => {
    const { handle } = await harness(bigRegionRows(3))
    const ids = [1, 2, 3].map(
      (i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`
    )
    const response = await handle(
      session,
      readOf({ where: { attribute: "id", op: "in", value: ids } }),
      IN_PROCESS
    )
    expect(partErrorOf(response)).toMatchObject({
      code: "command.invalid",
      reason: LIMIT_REASONS.responseTooLarge,
    })
    expect(response.serverHash).toBe(HASH)
  })

  // Картки `region` за id: рядок заданого розміру для кожного id.
  const sizedCards =
    (sizes: Record<string, number>): Override =>
    (text, params) => {
      if (!text.includes('"public"."region" t')) return undefined
      const id = Object.keys(sizes).find((key) => params.includes(key))
      if (id === undefined) return undefined
      return {
        rows: [
          {
            row: JSON.stringify({
              id,
              version: 1,
              code: "x".repeat(sizes[id]!),
            }),
          },
        ],
      }
    }
  const cardId = (n: number) =>
    `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
  const cardPart = (n: number) => ({
    type: "query",
    query: { object: region.id, id: cardId(n) },
  })
  const sentFor = (db: { calls: unknown[] }, n: number) =>
    db.calls.some(
      (call) =>
        typeof call === "object" &&
        call !== null &&
        "params" in call &&
        (call.params as unknown[]).includes(cardId(n))
    )
  const BATCH_BUDGET = { code: "command.unavailable", reason: "batch-budget" }

  it("a part over the remaining budget that fits alone — batch-budget; the next part does not run", async () => {
    const { db, handle } = await harness(
      sizedCards({
        [cardId(1)]: 3_000_000,
        [cardId(2)]: 2_000_000,
        [cardId(3)]: 10,
      })
    )
    const items = itemsOf(
      await handle(session, readItems([1, 2, 3].map(cardPart)), HTTP)
    )
    expect(items[0]).toMatchObject({ ok: true })
    expect(items.slice(1)).toStrictEqual([
      { ok: false, error: BATCH_BUDGET },
      { ok: false, error: BATCH_BUDGET },
    ])
    // Друга частина виконана один раз і відкинута; третьої порт не бачив.
    expect(sentFor(db, 2)).toBe(true)
    expect(sentFor(db, 3)).toBe(false)
  })

  it("a part that does not fit even alone — response-too-large; the next part runs", async () => {
    const { db, handle } = await harness(
      sizedCards({ [cardId(1)]: 5_000_000, [cardId(2)]: 10 })
    )
    const items = itemsOf(
      await handle(session, readItems([1, 2].map(cardPart)), HTTP)
    )
    expect(items[0]).toStrictEqual({
      ok: false,
      error: {
        code: "command.invalid",
        reason: LIMIT_REASONS.responseTooLarge,
      },
    })
    expect(items[1]).toMatchObject({ ok: true })
    expect(sentFor(db, 2)).toBe(true)
  })

  it("a batch [small, too large, small]: two values and one response-too-large, within the budget", async () => {
    const { handle } = await harness(
      sizedCards({
        [cardId(1)]: 1_900_000,
        [cardId(2)]: 5_000_000,
        [cardId(3)]: 1_900_000,
      })
    )
    const response = await handle(
      session,
      readItems([1, 2, 3].map(cardPart)),
      HTTP
    )
    const items = itemsOf(response)
    expect(items.map((item) => item.ok)).toEqual([true, false, true])
    expect(items[1]).toStrictEqual({
      ok: false,
      error: {
        code: "command.invalid",
        reason: LIMIT_REASONS.responseTooLarge,
      },
    })
    // `finish` мірює всю відповідь: оверфлоу однієї частини бюджет не рве.
    expect(
      new TextEncoder().encode(JSON.stringify(response)).length
    ).toBeLessThanOrEqual(RESPONSE_BUDGET_BYTES)
  })

  it("a runtime that ignores overflow still yields batch-budget, never the rows", async () => {
    const { runtime } = await harness(
      sizedCards({
        [cardId(1)]: 3_000_000,
        [cardId(2)]: 2_000_000,
        [cardId(3)]: 10,
      })
    )
    // Рантайм без `fit`: виконує всі частини й повертає всі рядки.
    const handle = createDataHandler(
      viewKeeping(runtime, {
        readParts: (claims, parts) => runtime.readParts(claims, parts),
      })
    )
    const response = await handle(
      session,
      readItems([1, 2, 3].map(cardPart)),
      HTTP
    )
    expect(itemsOf(response).slice(1)).toStrictEqual([
      { ok: false, error: BATCH_BUDGET },
      { ok: false, error: BATCH_BUDGET },
    ])
  })

  it("a run result over the response budget has changes and omits the rows", async () => {
    const { handle } = await harness((text) =>
      text.endsWith("AS r")
        ? {
            rows: [
              {
                r: JSON.stringify({
                  id: ID,
                  version: 1,
                  code: "A",
                  company_id: COMPANY,
                  extra: "x".repeat(5 * 1024 * 1024),
                }),
              },
            ],
          }
        : undefined
    )
    const value = valueOf(await handle(session, runOf(createClient), HTTP))
    expect(value).toMatchObject({ rowsOmitted: true, changes: [{ id: ID }] })
    const { operations } = value as { operations: object[] }
    expect(operations).toStrictEqual([
      { previousVersion: null, writtenVersion: 1 },
    ])
  })

  it("run returns wire rows and changes; the call is fullTabularArrays", async () => {
    const { calls, handle, runtime } = await harness()
    const run = vi.spyOn(runtime, "run")
    const value = valueOf(await handle(session, runOf(createClient), HTTP))
    expect(run.mock.calls[0]?.[2]).toStrictEqual({ fullTabularArrays: true })
    expect(value).toStrictEqual({
      operations: [
        {
          row: { id: ID, version: "1", code: "A", company_id: COMPANY },
          previousVersion: null,
          writtenVersion: 1,
        },
      ],
      changes: [
        expect.objectContaining({
          object: client.id,
          id: ID,
          operation: "create",
        }),
      ],
      epoch: HARNESS_EPOCH,
    })
    expect(calls.run).toBe(1)
  })

  it.each([
    ["operation", { operation: deleteLink }],
    ["batch", { batch: [deleteLink] }],
  ])("passes versionEpoch of a run with %s to the runtime", async (_, body) => {
    const { handle, runtime } = await harness()
    const run = vi.spyOn(runtime, "run")
    const versionEpoch = "c".repeat(64)
    const request = { type: "run", ...body, kernels: KERNELS, versionEpoch }
    const error = errorOf(await handle(session, envelope(request), HTTP))
    expect(run.mock.calls[0]?.[2]).toStrictEqual({
      fullTabularArrays: true,
      versionEpoch,
    })
    expect(error).toStrictEqual({
      code: "command.conflict",
      reason: "version",
      object: link.id,
      fate: "not_applied",
    })
  })

  it.each([
    ["operation", { operation: deleteLink }],
    ["batch", { batch: [deleteLink] }],
  ])(
    "refuses a malformed versionEpoch of a run with %s before the runtime",
    async (_, body) => {
      const { calls, handle } = await harness()
      const request = {
        type: "run",
        ...body,
        kernels: KERNELS,
        versionEpoch: "not-hex",
      }
      const error = errorOf(await handle(session, envelope(request), HTTP))
      expect(error).toMatchObject({
        code: "command.invalid",
        fate: "not_applied",
      })
      expect(calls.run).toBe(0)
    }
  )

  it("does not reconcile ctx.run phases: a hook writes an object outside kernels", async () => {
    const modules = {
      "Catalog.Client": {
        async onWrite({ ctx }) {
          await ctx.run({
            action: "create",
            object: REGION,
            id: OTHER,
            values: { code: "R" },
          })
        },
      } satisfies ObjectModule<object>,
    }
    const regionCore: Override = (text) =>
      text.includes("region_save")
        ? {
            rows: [{ r: JSON.stringify({ id: OTHER, version: 1, code: "R" }) }],
          }
        : undefined
    const { handle } = await harness(regionCore, modules)
    // `kernels` без `region`: фазу хука будує сервер своїм каталогом.
    const value = valueOf(
      await handle(
        session,
        runOf(createClient, { [client.id]: client.kernelHash }),
        HTTP
      )
    ) as { changes: { object: string }[] }
    expect(value.changes.map((c) => c.object)).toStrictEqual([
      client.id,
      region.id,
    ])
  })

  it("a filter by a lazy attribute is command.invalid of the part, not stale-client", async () => {
    const { db, handle } = await harness()
    const error = partErrorOf(
      await handle(
        session,
        readOf({
          object: link.id,
          where: { attribute: "archive_id", op: "eq", value: ID },
        }),
        HTTP
      )
    )
    expect(error).toMatchObject({
      code: "command.invalid",
      reason: "lazy",
      object: link.id,
    })
    expect(db.calls).toStrictEqual([])
  })

  it("a mapping refusal is errorToWire with the object, before the runtime", async () => {
    const { calls, handle } = await harness()
    const error = errorOf(
      await handle(
        session,
        runOf({
          action: "create",
          object: sample.id,
          id: ID,
          values: { status_col: "bogus" },
        }),
        HTTP
      )
    )
    expect(error).toStrictEqual({
      code: "command.invalid",
      path: "status_col",
      pathKind: "attribute",
      object: sample.id,
      fate: "not_applied",
    })
    expect(calls).toStrictEqual({ run: 0, read: 0, readParts: 0 })
  })

  it("a CommandFailure is an error value with physical fields", async () => {
    const { handle } = await harness()
    const error = errorOf(
      await handle(
        session,
        runOf({
          action: "create",
          object: link.id,
          id: ID,
          values: { region_id: "not-a-uuid" },
        }),
        HTTP
      )
    )
    expect(error).toMatchObject({
      code: "command.invalid",
      path: "region_id",
      pathKind: "attribute",
      object: link.id,
    })
  })

  it("an unknown name from the mapping after the check is command.internal and logged", async () => {
    vi.mocked(checkCompatibility).mockReturnValueOnce(undefined)
    const { calls, handle, log } = await harness()
    const error = errorOf(
      await handle(
        session,
        runOf({ ...createClient, values: { ctid: "x" } }),
        HTTP
      )
    )
    // Дефект мапінгу до виклику методу: запису не було.
    expect(error).toStrictEqual({
      code: "command.internal",
      fate: "not_applied",
    })
    expect(log.causes()).toHaveLength(1)
    expect(calls).toStrictEqual({ run: 0, read: 0, readParts: 0 })
  })

  const SECRET = "relation secret_table does not exist"
  // Доля внутрішньої помилки запису — за етапом: відмова методу без поля
  // (чужий рантайм) — `unknown`, виняток після значення методу — `applied`.
  it.each<[string, Partial<CommandRuntime>, unknown, object]>([
    [
      "readParts throws a plain Error",
      { readParts: () => Promise.reject(new Error(SECRET)) },
      readOf({}),
      {},
    ],
    [
      "a part error with a field outside the wire error",
      {
        readParts: () =>
          Promise.resolve({
            epoch: null,
            items: [
              {
                ok: false,
                error: {
                  code: "command.rejected",
                  message: SECRET as never,
                },
              },
            ],
          }),
      },
      readOf({}),
      {},
    ],
    [
      "readParts returns a part without an outcome",
      { readParts: () => Promise.resolve({ epoch: null, items: [] }) },
      readOf({}),
      {},
    ],
    [
      "run throws a plain Error",
      { run: () => Promise.reject(new Error(SECRET)) },
      runOf(createClient),
      { fate: "unknown" },
    ],
    [
      "run elements do not match the operations",
      {
        run: () =>
          Promise.resolve({
            operations: [],
            changes: [],
            epoch: HARNESS_EPOCH,
          }),
      },
      runOf(createClient),
      { fate: "applied" },
    ],
    [
      "a CommandFailure with a field outside the wire error",
      {
        run: () =>
          Promise.reject(
            new CommandFailure({
              code: "command.rejected",
              text: SECRET,
            } as never)
          ),
      },
      runOf(createClient),
      { fate: "unknown" },
    ],
  ])(
    "%s — command.internal without text, logged",
    async (_, fake, request, fate) => {
      const { runtime } = await harness()
      const log = handlerRecorder()
      const handle = createDataHandler(viewKeeping(runtime, fake), {
        diagnostics: log.diagnostics,
      })
      const response = await handle(session, request, HTTP)
      expect(errorOf(response)).toStrictEqual({
        code: "command.internal",
        ...fate,
      })
      expect(JSON.stringify(response)).not.toContain("secret")
      expect(log.causes()).toHaveLength(1)
    }
  )

  // Виняток `withRequest` — до `handle`, метод не викликано: конверт запису
  // несе `not_applied` (позиція доводить, що виклику не було), читання — без
  // поля. Обидва рядки разом тримають і долю, і умову «це запис».
  it.each<[string, unknown, object]>([
    ["a write", runOf(createClient), { fate: "not_applied" }],
    ["a read", readOf({}), {}],
  ])(
    "withRequest that throws on %s is command.internal before the call",
    async (_, request, fate) => {
      const { runtime, calls } = await harness()
      const log = handlerRecorder()
      const handle = createDataHandler(
        {
          ...runtime,
          withRequest: () => {
            throw new Error(SECRET)
          },
        },
        { diagnostics: log.diagnostics }
      )
      const response = await handle(session, request, HTTP)
      expect(errorOf(response)).toStrictEqual({
        code: "command.internal",
        ...fate,
      })
      expect(calls).toStrictEqual({ run: 0, read: 0, readParts: 0 })
      expect(log.causes()).toHaveLength(1)
    }
  )

  // `create` зафіксовано, кодування рядка відповіді падає — помилка несе
  // `applied`, тож клієнт не повторить запис (серверна половина; клієнтська —
  // `write-fate-state.test.ts`).
  it("a committed create whose row fails to encode is command.internal with fate applied", async () => {
    const { runtime, db } = await harness()
    const log = handlerRecorder()
    const handle = createDataHandler(
      viewKeeping(runtime, {
        run: async (...args) => {
          const result = await runtime.run(...args)
          return {
            ...result,
            operations: result.operations.map((item) => ({
              ...item,
              row: { ...item.row, version: "not a number" },
            })),
          }
        },
      }),
      { diagnostics: log.diagnostics }
    )
    const response = await handle(session, runOf(createClient), HTTP)
    expect(db.calls).toContainEqual(expect.objectContaining({ text: "COMMIT" }))
    expect(errorOf(response)).toStrictEqual({
      code: "command.internal",
      fate: "applied",
    })
    expect(log.causes()).toHaveLength(1)
  })

  // Правило безпеки (журнал «Сервер» §5.3): запит уже передано методу — відмову, долі якої не прочитати,
  // обробник не робить `not_applied`.
  it.each<[string, () => unknown, string]>([
    ["a revoked Proxy", revoked, "command.internal"],
    [
      "a CommandFailure whose fate is not a write fate",
      () =>
        new CommandFailure({
          code: "command.unavailable",
          fate: "maybe" as never,
        }),
      "command.unavailable",
    ],
    [
      "a CommandFailure whose fate getter throws",
      () =>
        new CommandFailure(
          Object.defineProperty({ code: "command.unavailable" }, "fate", {
            get() {
              throw new Error("getter")
            },
            enumerable: true,
          }) as never
        ),
      "command.internal",
    ],
  ])("a run rejected with %s is fate unknown", async (_, make, code) => {
    const { runtime } = await harness()
    const handle = createDataHandler(
      viewKeeping(runtime, { run: () => Promise.reject(make()) })
    )
    expect(
      errorOf(await handle(session, runOf(createClient), HTTP))
    ).toStrictEqual({ code, fate: "unknown" })
  })

  it.each(["applied", "not_applied", "unknown"] as const)(
    "the fate %s of a refusal of the runtime crosses the wire as is",
    async (fate) => {
      const { runtime } = await harness()
      const handle = createDataHandler(
        viewKeeping(runtime, {
          run: () =>
            Promise.reject(
              new CommandFailure({ code: "command.unavailable", fate })
            ),
        })
      )
      expect(
        errorOf(await handle(session, runOf(createClient), HTTP))
      ).toStrictEqual({ code: "command.unavailable", fate })
    }
  )

  it("version is frozen: a caller that mutates it does not change later responses", async () => {
    const { handle } = await harness()
    // Значення частини — той самий об'єкт, що віддає обробник у процесі.
    const firstOf = async () => {
      const response = await handle(
        session,
        readItems([VERSION_PART]),
        IN_PROCESS
      )
      if (!response.ok) throw new Error("expected a value")
      return (response.value as { items: { value: unknown }[] }).items[0]!
        .value as { objects: Record<string, string> }
    }
    const first = await firstOf()
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first.objects)).toBe(true)
    const second = await firstOf()
    expect(second).toStrictEqual(first)
  })

  const RUN_EPOCH = "e".repeat(64)

  it("encodes only the header of a run row: a section line the codec refuses does not fail a committed run", async () => {
    const { runtime } = await harness()
    // Рядок, який рантайм повернув би після `COMMIT`, з рядком ТЧ, номер
    // якого не ціле число: кодек його відхилив би (`WireEncodeError`).
    const row = {
      ref: ID,
      version: 1,
      code: "A",
      tabularSections: { lines: [{ ref: OTHER, lineNumber: 1.5 }] },
    }
    const log = handlerRecorder()
    const handle = createDataHandler(
      viewKeeping(runtime, {
        run: () =>
          Promise.resolve({
            operations: [{ row, previousVersion: null, writtenVersion: 1 }],
            changes: [],
            epoch: RUN_EPOCH,
          }),
      }),
      { diagnostics: log.diagnostics }
    )
    const value = valueOf(
      await handle(
        session,
        runOf({ action: "create", object: sample.id, id: ID }),
        HTTP
      )
    )
    expect(value).toStrictEqual({
      operations: [
        {
          row: { id: ID, version: "1", code_col: "A" },
          previousVersion: null,
          writtenVersion: 1,
        },
      ],
      changes: [],
      epoch: RUN_EPOCH,
    })
    expect(log.causes()).toHaveLength(0)
  })

  // Маркер з позицією поза `known` кодек відхиляє: дефект сервера.
  it("a part value the codec rejects stops the parts and logs the codec error", async () => {
    const { runtime } = await harness()
    const log = handlerRecorder()
    let verdict: string | undefined
    const handle = createDataHandler(
      viewKeeping(runtime, {
        readParts: (_claims, _parts, options) => {
          const value = { rows: [{ known: -1 }] }
          verdict = options?.fit?.(0, value)
          return Promise.resolve({ epoch: null, items: [{ ok: true, value }] })
        },
      }),
      { diagnostics: log.diagnostics }
    )
    const response = await handle(session, readOf({}), HTTP)
    expect(errorOf(response)).toStrictEqual({ code: "command.internal" })
    expect(verdict).toBe("overflow")
    expect(log.causes()).toEqual([
      expect.objectContaining({ kind: "exception", name: "WireEncodeError" }),
    ])
  })

  it("logs to console.error by default", async () => {
    const { runtime } = await harness()
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const failure = new Error(SECRET)
    const handle = createDataHandler(
      viewKeeping(runtime, { readParts: () => Promise.reject(failure) })
    )
    expect(errorOf(await handle(session, readOf({}), HTTP))).toStrictEqual({
      code: "command.internal",
    })
    // Приймач за замовчуванням: подія одним рядком JSON, без причини й тексту.
    expect(spy).toHaveBeenCalledOnce()
    const line = String(spy.mock.calls[0]?.[0])
    expect(JSON.parse(line)).toMatchObject({
      name: "data.request",
      outcome: "failed",
      code: "command.internal",
    })
    expect(line).not.toContain(SECRET)
    spy.mockRestore()
  })
})

/**
 * Шлях відмови схеми однаковий в обох шарах (читання даних «Дві форми»): перший
 * сегмент шляху ТЧ — сама ТЧ (без структурного `tabularSections`), а
 * операцію пакета називає `object`, не індекс. Шлях конверта мапиться назад
 * у логічний записом T0 (`pathFromWire`). Поля рядка ТЧ схема не перевіряє
 * (рядок — `record`): їх шлях дає перевірка значень, не ця відмова.
 */
describe("schema refusal paths: the logical layer and the envelope agree", () => {
  const SAMPLE = { kind: "Catalog", name: "Sample" }
  const logicalUpdate = { action: "update", object: SAMPLE, id: ID }
  const wireUpdate = { action: "update", object: sample.id, id: ID }
  const logicalCreate = (lines: unknown[]) => ({
    action: "create",
    object: SAMPLE,
    id: ID,
    tabularSections: { lines },
  })
  const wireCreate = (lines: unknown[]) => ({
    action: "create",
    object: sample.id,
    id: ID,
    tabularSections: { [SECTION]: lines },
  })
  // Версія в `update` необов'язкова, тож відмову за відсутнім полем шапки дає
  // `delete`, де вона обов'язкова.
  const logicalNoVersion = { ...logicalUpdate, action: "delete" }
  const wireNoVersion = { ...wireUpdate, action: "delete" }
  const logicalDelete = {
    ...logicalUpdate,
    action: "delete",
    expectedVersion: 1,
  }
  const wireDelete = { ...wireUpdate, action: "delete", expectedVersion: 1 }

  const logicalRefusal = (input: unknown): CommandError | undefined => {
    try {
      prepareInput(handlerCatalog, input)
    } catch (e) {
      if (e instanceof CommandFailure) return e.error
      throw e
    }
    return undefined
  }

  it.each<[string, unknown, object, string]>([
    [
      "a header field",
      logicalNoVersion,
      runOf(wireNoVersion),
      "expectedVersion",
    ],
    [
      "a tabular line",
      logicalCreate([{}, 1]),
      runOf(wireCreate([{}, 1])),
      "lines.1",
    ],
    [
      "a header field of the second batch operation",
      [logicalDelete, logicalNoVersion],
      batchOf([wireDelete, wireNoVersion]),
      "expectedVersion",
    ],
    [
      "a tabular line of the second batch operation",
      [logicalDelete, logicalCreate([{}, 1])],
      batchOf([wireDelete, wireCreate([{}, 1])]),
      "lines.1",
    ],
  ])("%s", async (_, logical, wire, path) => {
    expect(logicalRefusal(logical)).toMatchObject({
      code: "command.invalid",
      path,
      pathKind: "structural",
    })
    const { handle } = await harness()
    const refusal = errorOf(await handle(session, wire, HTTP))
    // Структурний шлях на дроті — той самий, що й логічний: мапер його не
    // змінює в жоден бік.
    expect(refusal).toMatchObject({
      code: "command.invalid",
      object: sample.id,
      path,
      pathKind: "structural",
    })
    const index = catalogIndex(handlerCatalog.objects)
    expect(pathFromWire(index, sample.id, "structural", path)).toBe(path)
    expect(pathToWire(index, sample.id, "structural", path)).toBe(path)
  })

  // Хибний ключ запису `tabularSections` (не UUID ТЧ) зберігає сегмент:
  // без нього шлях `nope` виглядав би полем шапки.
  it.each<[string, object, string]>([
    [
      "a section key that is not a UUID",
      { ...wireUpdate, expectedVersion: 1, tabularSections: { nope: [{}] } },
      "tabularSections.nope",
    ],
  ])("envelope: %s", async (_, operation, path) => {
    const { handle } = await harness()
    expect(
      errorOf(await handle(session, runOf(operation), HTTP))
    ).toMatchObject({ code: "command.invalid", path, pathKind: "structural" })
  })

  // Без `object` операцію пакета називає лише індекс: шлях його зберігає.
  const NOPE = { kind: "Catalog", name: "Nope" }
  it.each<[string, unknown, string]>([
    [
      "an unknown object and a bad field",
      [logicalDelete, { ...logicalNoVersion, object: NOPE }],
      "1.expectedVersion",
    ],
    [
      "an object that is not a reference and a bad field",
      [logicalDelete, { ...logicalUpdate, object: "Catalog.Nope" }],
      "1.object",
    ],
    [
      // Перша операція проходить каталог: до другої відмова доходить лише так.
      "an unknown object of a valid operation",
      [
        { ...logicalDelete, object: { kind: "Catalog", name: "Link" } },
        { ...logicalDelete, object: NOPE },
      ],
      "1.object",
    ],
  ])("logical: %s keeps the operation index", (_, input, path) => {
    expect(logicalRefusal(input)).toStrictEqual({
      code: "command.invalid",
      path,
      pathKind: "structural",
    })
  })

  it.each<[string, object, string]>([
    [
      "an object that is not a UUID and a bad field",
      batchOf([wireDelete, { ...wireUpdate, object: "Catalog.Link" }]),
      "1.object",
    ],
    [
      "an object that is not a UUID and a bad tabular line",
      batchOf([wireDelete, { ...wireCreate([{}, 1]), object: "Catalog.Link" }]),
      "1.object",
    ],
  ])("envelope: %s keeps the operation index", async (_, wire, path) => {
    const { handle } = await harness()
    expect(errorOf(await handle(session, wire, HTTP))).toStrictEqual({
      code: "command.invalid",
      path,
      pathKind: "structural",
      fate: "not_applied",
    })
  })
})

describe("CommandRuntime.catalog", () => {
  const frozenDeep = (value: unknown, seen = new Set<unknown>()): boolean => {
    if (value === null || typeof value !== "object" || seen.has(value)) {
      return true
    }
    seen.add(value)
    return (
      Object.isFrozen(value) &&
      Object.values(value).every((v) => frozenDeep(v, seen))
    )
  }

  it("is the parsed catalog, deep-frozen, the runtime's own copy", async () => {
    const { runtime } = await harness()
    expect(runtime.catalog).toStrictEqual(handlerCatalog)
    expect(runtime.catalog).not.toBe(handlerCatalog)
    expect(frozenDeep(runtime.catalog)).toBe(true)
    expect(Object.isFrozen(handlerCatalog)).toBe(false)
  })
})

/**
 * База CAS за полями у формі передачі (спека П4 §6.4, §6.9): після мапінгу вона
 * проходить ту саму перевірку, що й логічна, і доходить до ядра третім
 * аргументом фізичними колонками; вада форми — `command.invalid` без
 * жодного оператора бази.
 */
describe("expectedValues in wire form", () => {
  const linkUpdate = (fields: object) => ({
    action: "update",
    object: link.id,
    id: ID,
    expectedVersion: 2,
    ...fields,
  })
  const linkCore: Override = (text) =>
    text.includes("link_save")
      ? {
          rows: [
            {
              r: fieldSave(
                JSON.stringify({ id: ID, version: 8, code: "L" }),
                7
              ),
            },
          ],
        }
      : undefined

  it("reaches the kernel as p_expected_values by physical columns", async () => {
    const { db, handle } = await harness(linkCore)
    const value = valueOf(
      await handle(
        session,
        runOf(
          linkUpdate({
            values: { region_id: OTHER },
            expectedValues: { region_id: ID },
          })
        ),
        HTTP
      )
    )
    // Версія під замком ядра доходить до дроту, а не версія клієнта.
    expect(value).toMatchObject({
      operations: [{ previousVersion: 7, writtenVersion: 8 }],
    })
    expect(db.calls).toContainEqual({
      text: 'SELECT "public"."link_save"($1::jsonb, $2::bigint, $3::jsonb) AS r',
      params: [
        JSON.stringify({ id: ID, region_id: OTHER }),
        "2",
        JSON.stringify({ region_id: ID }),
      ],
    })
  })

  it.each<[string, object]>([
    [
      "keys other than those of values",
      { values: { region_id: OTHER }, expectedValues: { code: "a" } },
    ],
    ["an empty object", { values: {}, expectedValues: {} }],
    [
      "tabular sections",
      {
        values: { region_id: OTHER },
        expectedValues: { region_id: ID },
        tabularSections: {},
      },
    ],
  ])("refuses %s before the database", async (_, fields) => {
    const { db, handle } = await harness(linkCore)
    expect(
      errorOf(await handle(session, runOf(linkUpdate(fields)), HTTP))
    ).toMatchObject({
      code: "command.invalid",
      path: "expectedValues",
      pathKind: "structural",
      object: link.id,
    })
    expect(db.calls).toStrictEqual([])
  })

  it("refuses a bad base value on its wire path before the database", async () => {
    const { db, handle } = await harness(linkCore)
    expect(
      errorOf(
        await handle(
          session,
          runOf(
            linkUpdate({
              values: { region_id: OTHER },
              expectedValues: { region_id: "not-a-uuid" },
            })
          ),
          HTTP
        )
      )
    ).toStrictEqual({
      code: "command.invalid",
      fate: "not_applied",
      path: "expectedValues.region_id",
      pathKind: "expectedValues",
      object: link.id,
    })
    expect(db.calls).toStrictEqual([])
  })
})

describe("createDataHandler: a register read (регістри «Серверне читання»)", () => {
  const registerHarness = async (override?: Override) => {
    const { db, runtime } = await setup(override, { catalog: registerCatalog })
    const log = handlerRecorder()
    const handle = createDataHandler(runtime, { diagnostics: log.diagnostics })
    return { db, handle, log }
  }
  const registerPart = (query: object) => ({
    type: "query",
    query: { register: REGISTER_ID, limit: 10, ...query },
  })
  const BALANCE = '"public"."stock_balance"('

  it("a version part carries the readHash of every register", async () => {
    const { handle } = await registerHarness()
    const response = await handle(
      session,
      readItems([VERSION_PART]),
      IN_PROCESS
    )
    expect(versionValueSchema.parse(partValueOf(response))).toMatchObject({
      registers: { [REGISTER_ID]: stock.readHash },
    })
  })

  it("a wire query reaches the builder in logical form; rows come back by physical columns", async () => {
    const { db, handle } = await registerHarness((text) =>
      text.includes(BALANCE)
        ? {
            rows: [
              {
                row: JSON.stringify({
                  org_id: OTHER,
                  item_id: ID,
                  qty: "9007199254740993.5",
                }),
              },
            ],
          }
        : undefined
    )
    const response = await handle(
      session,
      readItems([
        registerPart({
          source: {
            virtualTable: "balance",
            at: "2026-03-01T10:00:00Z",
            recorder: { object: doc.id, id: ID },
          },
          where: { attribute: "item_id", op: "eq", value: ID },
          orderBy: [{ attribute: "qty", direction: "desc" }],
        }),
      ]),
      IN_PROCESS
    )
    expect(partValueOf(response)).toStrictEqual({
      rows: [{ org_id: OTHER, item_id: ID, qty: "9007199254740993.5" }],
    })
    const call = db.calls.find(
      (c) => "text" in c && c.text.includes(BALANCE)
    ) as { text: string; params: unknown[] } | undefined
    expect(call?.params).toEqual([
      "2026-03-01T10:00:00Z",
      "doc",
      ID,
      null,
      ID,
      "10",
    ])
    expect(call?.text).toContain(
      `WHERE t."item_id" = $5::uuid ORDER BY t."qty" DESC, t."org_id", t."item_id"`
    )
  })

  it("a refusal of the builder names the register by its UUID on the wire", async () => {
    const { db, handle, log } = await registerHarness()
    const response = await handle(
      session,
      readItems([
        registerPart({
          source: {
            virtualTable: "balance",
            at: "2026-03-01T10:00:00Z",
            recorder: { object: otherDoc.id, id: ID },
          },
        }),
      ]),
      IN_PROCESS
    )
    expect(log.causes()).toHaveLength(0)
    expect(itemsOf(response)).toStrictEqual([
      {
        ok: false,
        error: {
          code: "command.invalid",
          object: REGISTER_ID,
          path: "source.recorder.object",
          pathKind: "structural",
        },
      },
    ])
    expect(db.calls.some((c) => "text" in c && c.text.includes("stock"))).toBe(
      false
    )
  })

  // Мапінг назвав би невідомий UUID документа `unknown` — після звірки це
  // дефект (`command.internal`); звірка ловить його сама, як застарілий клієнт.
  it("a recorder document UUID outside the catalog is stale-client before the runtime", async () => {
    const { db, handle } = await registerHarness()
    const response = await handle(
      session,
      readItems([
        registerPart({
          source: {
            virtualTable: "balance",
            at: "2026-03-01T10:00:00Z",
            recorder: { object: UNKNOWN, id: ID },
          },
        }),
      ]),
      IN_PROCESS
    )
    expect(itemsOf(response)).toStrictEqual([
      {
        ok: false,
        error: { code: "command.stale-client", object: REGISTER_ID },
      },
    ])
    expect(db.calls).toStrictEqual([])
  })

  it("a register read of an unknown register UUID is stale-client before the runtime", async () => {
    const { db, handle } = await registerHarness()
    const response = await handle(
      session,
      readItems([
        {
          type: "query",
          query: { register: UNKNOWN, source: "movements", limit: 10 },
        },
      ]),
      IN_PROCESS
    )
    expect(itemsOf(response)).toStrictEqual([
      { ok: false, error: { code: "command.stale-client", object: UNKNOWN } },
    ])
    expect(db.calls).toStrictEqual([])
  })
})

/**
 * `requestId` у кожній відповіді й подія `data.request` (Р-Ж3-3): відповідь,
 * подія й виклики рантайму одного запиту несуть той самий id; подія без
 * значень, приймач поза результатом.
 */
describe("createDataHandler: requestId and the data.request event", () => {
  const CONTEXT = { requestId: "host-request-1" }
  const CROSS_SITE: RequestOrigin = {
    secFetchSite: "cross-site",
    origin: "https://evil.example",
    expectedOrigin: "https://app.example",
  }
  const UUID_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

  /** Обробник над справжнім рантаймом і приймачем-збирачем події. */
  async function recorded(fake: Partial<CommandRuntime> = {}) {
    const sink = handlerRecorder()
    const { runtime } = await harness()
    const handle = createDataHandler(viewKeeping(runtime, fake), {
      diagnostics: sink.diagnostics,
    })
    return { handle, sink }
  }

  const failing = (error: unknown): Partial<CommandRuntime> => ({
    run: () => Promise.reject(error),
  })

  it.each<
    [string, Partial<CommandRuntime>, unknown, RequestOrigin, unknown, string]
  >([
    ["success", {}, runOf(createClient), HTTP, session, "ok"],
    ["origin refusal", {}, runOf(createClient), CROSS_SITE, session, "refused"],
    ["invalid envelope", {}, "garbage", HTTP, session, "refused"],
    ["unauthenticated", {}, runOf(createClient), HTTP, {}, "refused"],
    [
      "stale client",
      {},
      envelope({ type: "future" }),
      HTTP,
      session,
      "refused",
    ],
    [
      "a CommandFailure of the runtime",
      failing(new CommandFailure({ code: "command.rejected" })),
      runOf(createClient),
      HTTP,
      session,
      "refused",
    ],
    [
      "command.internal of the outer catch",
      failing(new Error("boom")),
      runOf(createClient),
      HTTP,
      session,
      "failed",
    ],
  ])(
    "%s: the response, the event and its outcome share the requestId",
    async (_, fake, request, origin, claims, outcome) => {
      const { handle, sink } = await recorded(fake)
      const response = await handle(claims as never, request, origin, CONTEXT)
      expect(response.requestId).toBe(CONTEXT.requestId)
      const events = sink.events()
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        requestId: CONTEXT.requestId,
        outcome,
      })
      expect(events[0]).not.toHaveProperty("callId")
    }
  )

  it("both branches of the response carry the requestId, also a missing row and a refused one alike", async () => {
    const { handle } = await recorded()
    const ok = await handle(session, runOf(createClient), HTTP, CONTEXT)
    const refused = await handle(session, "garbage", HTTP, CONTEXT)
    expect(ok).toMatchObject({ ok: true, requestId: CONTEXT.requestId })
    expect(refused).toMatchObject({ ok: false, requestId: CONTEXT.requestId })
  })

  it("a partly failed read stays ok in the event", async () => {
    const { handle, sink } = await recorded()
    const response = await handle(
      session,
      readItems([
        samplePart({ where: { attribute: "ctid", op: "isNull" } }),
        VERSION_PART,
      ]),
      HTTP,
      CONTEXT
    )
    expect(response.ok).toBe(true)
    expect(sink.events()[0]).toMatchObject({ outcome: "ok" })
  })

  it.each<[string, unknown]>([
    ["a space", "a b"],
    ["a line break", "a\nb"],
    ["over 64 characters", "x".repeat(65)],
    ["not a string", 42],
    [
      "a throwing getter",
      {
        get requestId(): string {
          throw new Error("getter")
        },
      },
    ],
  ])(
    "an invalid host requestId (%s) is replaced by a UUID everywhere",
    async (_, bad) => {
      const { handle, sink } = await recorded()
      const context = typeof bad === "object" ? bad : { requestId: bad }
      const response = await handle(
        session,
        runOf(createClient),
        HTTP,
        context as never
      )
      expect(response.requestId).toMatch(UUID_PATTERN)
      expect(sink.events()[0]!.requestId).toBe(response.requestId)
      if (typeof bad === "string") {
        expect(JSON.stringify([response, sink.records])).not.toContain(bad)
      }
    }
  )

  it("without a context the handler makes its own UUID per call", async () => {
    const { handle } = await recorded()
    const first = await handle(session, runOf(createClient), HTTP)
    const second = await handle(session, runOf(createClient), HTTP)
    expect(first.requestId).toMatch(UUID_PATTERN)
    expect(second.requestId).not.toBe(first.requestId)
  })

  it("every runtime.call of the request carries the requestId of the response and the event", async () => {
    const runtimeLog = fullSink()
    const sink = handlerRecorder()
    const { runtime } = await setup(undefined, {
      catalog: handlerCatalog,
      diagnostics: runtimeLog,
    })
    // Подія запуску рантайму має власний requestId й не належить запиту.
    runtimeLog.mockClear()
    const handle = createDataHandler(runtime, { diagnostics: sink.diagnostics })
    const response = await handle(session, runOf(createClient), HTTP, CONTEXT)
    const calls = recordsOf(runtimeLog)
      .map((r) => r.event)
      .filter((e) => e.name === "runtime.call")
    // Набір подій методу непорожній: порожнє порівняння нічого не довело б.
    expect(calls.length).toBeGreaterThan(0)
    for (const event of calls) {
      expect(event.requestId).toBe(response.requestId)
    }
    expect(sink.events()[0]!.requestId).toBe(response.requestId)
  })

  it.each<[string, () => (records: readonly unknown[]) => unknown]>([
    [
      "throws",
      () => () => {
        throw new Error("sink down")
      },
    ],
    ["rejects", () => () => Promise.reject(new Error("sink down"))],
    ["never settles", () => () => new Promise(() => undefined)],
  ])("a sink that %s changes nothing in the response", async (_, make) => {
    const { runtime } = await harness()
    const received = vi.fn(make())
    const handle = createDataHandler(runtime, {
      diagnostics: received as never,
    })
    // Таймер у секунду, менший за тайм-аут vitest: обгортка, що чекає приймач,
    // дає червоний assert, а не зависання тесту; запас — проти хибного червоного під навантаженням.
    const outcome = await Promise.race([
      handle(session, runOf(createClient), HTTP, CONTEXT),
      new Promise<"waited">((resolve) => setTimeout(resolve, 1000, "waited")),
    ])
    expect(outcome).not.toBe("waited")
    expect(received).toHaveBeenCalledTimes(1)
    expect(outcome).toMatchObject({ ok: true, requestId: CONTEXT.requestId })
  })

  it("the text of a defect is only in the cause, never in the event or the response", async () => {
    const MARKER = "row-value-marker-7731"
    const { handle, sink } = await recorded(failing(new Error(MARKER)))
    const response = await handle(session, runOf(createClient), HTTP, CONTEXT)
    expect(JSON.stringify(response)).not.toContain(MARKER)
    const [record] = sink.records
    expect(diagnosticEventSchema.parse(record!.event)).toBeDefined()
    expect(JSON.stringify(record!.event)).not.toContain(MARKER)
    expect(record!.cause).toMatchObject({ message: MARKER })
    expect(record!.event).toMatchObject({
      code: "command.internal",
      outcome: "failed",
      severity: "error",
    })
  })

  it("the actor comes from the checked claims, never from the envelope subject", async () => {
    const { handle, sink } = await recorded()
    const sub = "00000000-0000-4000-8000-0000000000bb"
    const other = "00000000-0000-4000-8000-0000000000aa"
    await handle(
      { ...session, sub },
      envelope(
        { type: "run", operation: createClient, kernels: KERNELS },
        other
      ),
      HTTP,
      CONTEXT
    )
    const event = sink.events()[0]!
    expect(event).toMatchObject({ code: "command.unauthenticated" })
    expect(event.actor).toMatchObject({ userId: sub })
    expect(JSON.stringify(event)).not.toContain(other)
  })

  it.each<[string, unknown, RequestOrigin, unknown]>([
    ["origin refusal", runOf(createClient), CROSS_SITE, session],
    ["invalid envelope", "garbage", HTTP, session],
    ["unauthenticated claims", runOf(createClient), HTTP, {}],
  ])(
    "a refusal before the claims check (%s) has no actor",
    async (_, request, origin, claims) => {
      const { handle, sink } = await recorded()
      await handle(claims as never, request, origin, CONTEXT)
      expect(sink.events()[0]).not.toHaveProperty("actor")
    }
  )

  it("a handler called inside a hook goes to the batch of the outer call, not to its own sink", async () => {
    const runtimeLog = fullSink()
    const sink = handlerRecorder()
    const nested: { handle?: ReturnType<typeof createDataHandler> } = {}
    const { runtime } = await setup(undefined, {
      catalog: handlerCatalog,
      diagnostics: runtimeLog,
      objectModules: {
        "Catalog.Client": {
          beforeWrite: async ({ draft }) => {
            // Відмова походження: до рантайму не доходить, подія — одна.
            await nested.handle!(
              session,
              runOf(createClient),
              CROSS_SITE,
              CONTEXT
            )
            expect(sink.records).toHaveLength(0)
            return draft
          },
        },
      },
    })
    runtimeLog.mockClear()
    nested.handle = createDataHandler(runtime, {
      diagnostics: sink.diagnostics,
    })
    await runtime.withRequest({ requestId: "outer-1" }).run(session, {
      action: "create",
      object: { kind: "Catalog", name: "Client" },
      id: ID,
      values: { code: "A", company: COMPANY },
    })
    // Приймач обробника не кликано: запис пішов пакетом зовнішнього виклику.
    expect(sink.records).toHaveLength(0)
    const names = recordsOf(runtimeLog).map((r) => r.event.name)
    expect(names).toContain("data.request")
    expect(names.at(-1)).toBe("runtime.call")
    expect(names.indexOf("data.request")).toBeLessThan(
      names.indexOf("runtime.call")
    )
  })
})

describe("write of a register through the handler", () => {
  const SCOPE = { org_id: COMPANY, period_at: "2026-03-05T10:00:00Z" }
  const wireWrite = (rest: object = {}) => ({
    action: "write",
    object: PRICES_ID,
    mode: "merge",
    filter: SCOPE,
    records: [{ channel_code: "web", price_value: "1.50" }],
    expected: [],
    ...rest,
  })
  // Зміна ключа: `replace` старого й запис нового.
  const rekey = [wireWrite({ mode: "replace", records: [] }), wireWrite()]
  const failing = (n: number, fields: object): Override =>
    (() => {
      let seen = 0
      return (text: string) =>
        !text.includes("prices_write")
          ? undefined
          : seen++ === n
            ? { error: Object.assign(new Error("db"), fields) }
            : { rows: [{ r: "" }] }
    })()
  const WRITE_KERNELS = {
    [PRICES_ID]: prices.kernelHash,
    [TAGS_ID]: tags.kernelHash,
  }
  const send = async (override: Override, input: object[] | object) => {
    const { runtime } = await setup(override, { catalog: writeCatalog })
    return createDataHandler(runtime, {
      diagnostics: handlerRecorder().diagnostics,
    })(
      session,
      Array.isArray(input)
        ? batchOf(input as object[], WRITE_KERNELS)
        : runOf(input, WRITE_KERNELS),
      HTTP
    )
  }
  const refused = async (fields: object) => {
    const response = await send(failing(1, fields), rekey)
    if (response.ok) throw new Error("expected a failure")
    return response.error
  }

  it("answers null rows and no changes", async () => {
    const response = await send(failing(-1, {}), rekey)
    const empty = { row: null, previousVersion: null, writtenVersion: null }
    expect(response).toMatchObject({
      ok: true,
      value: { operations: [empty, empty], changes: [] },
    })
  })

  it("a conflict of the second operation names it and the register", async () => {
    expect(
      await refused({
        code: "P0001",
        message: "command.conflict",
        detail: "fields",
      })
    ).toStrictEqual({
      code: "command.conflict",
      reason: "fields",
      object: PRICES_ID,
      operation: "write",
      operationIndex: 1,
      fate: "not_applied",
    })
  })

  // Форма читає номер завжди, а не лише коли операцій кілька.
  it("a conflict of a single operation has the index 0", async () => {
    const response = await send(
      failing(0, {
        code: "P0001",
        message: "command.conflict",
        detail: "fields",
      }),
      wireWrite()
    )
    expect(response).toMatchObject({
      ok: false,
      error: {
        code: "command.conflict",
        object: PRICES_ID,
        operationIndex: 0,
      },
    })
  })

  // Ці відмови стаються до рантайму: номер операції ставить сам обробник.
  const many = Array.from({ length: TABULAR_LINES_MAX + 1 }, () => ({}))
  it.each<[string, object, object]>([
    [
      "no expected",
      { expected: undefined },
      { reason: "expected-required", path: "expected" },
    ],
    ["an unknown mode", { mode: "upsert" }, { path: "mode" }],
    // `undefined` — поля у відмові немає: винна сама операція.
    [
      "a key the operation does not have",
      { expectedVersion: 1 },
      { path: undefined, pathKind: undefined },
    ],
    [
      "too many records",
      { records: many },
      { reason: "tabular-too-large", path: "records" },
    ],
    [
      "too many expected",
      { expected: many },
      { reason: "tabular-too-large", path: "expected" },
    ],
    [
      "an unknown label of a pair",
      { records: [{ source_type: "nobody", source_id: OTHER }] },
      { path: "records.0.source_id", pathKind: "record" },
    ],
  ])("%s: names the operation, alone and in a batch", async (_, bad, error) => {
    const errorOf = async (input: object) => {
      const response = await send(failing(-1, {}), input)
      if (response.ok) throw new Error("expected a failure")
      return response.error
    }
    const told = {
      code: "command.invalid",
      pathKind: "structural",
      object: PRICES_ID,
      fate: "not_applied",
      ...error,
    }
    expect(await errorOf(wireWrite(bad))).toEqual({
      ...told,
      operationIndex: 0,
    })
    expect(await errorOf([rekey[0]!, wireWrite(bad)])).toEqual({
      ...told,
      operationIndex: 1,
    })
  })

  it("takes an empty record when the key is whole in filter", async () => {
    const response = await send(
      (text) =>
        text.includes("tags_write") ? { rows: [{ r: "" }] } : undefined,
      {
        action: "write",
        object: TAGS_ID,
        mode: "merge",
        filter: { org_id: COMPANY, channel_code: "web" },
        records: [{}],
        expected: [{}],
      }
    )
    expect(response).toMatchObject({ ok: true })
  })

  it.each([
    ["records.0.source_type", "records.0.source_id"],
    ["records.0.period_at", "filter.period_at"],
  ])("DETAIL %s goes as the path %s in columns", async (detail, path) => {
    expect(
      await refused({ code: "22023", message: "command.invalid", detail })
    ).toStrictEqual({
      code: "command.invalid",
      path,
      pathKind: "record",
      object: PRICES_ID,
      operation: "write",
      operationIndex: 1,
      fate: "not_applied",
    })
  })

  it.each([
    [
      { code: "23502", table: "prices", column: "price_value" },
      {
        code: "command.constraint",
        kind: "notNull",
        attributes: ["price_value"],
      },
    ],
    [
      { code: "23503", table: "prices", constraint: "prices_source_fkey" },
      { code: "command.invalid", attributes: ["source_id"] },
    ],
  ])("constraint %j goes in columns, without a path", async (raw, error) => {
    expect(await refused(raw)).toStrictEqual({
      ...error,
      object: PRICES_ID,
      operation: "write",
      operationIndex: 1,
      fate: "not_applied",
    })
  })
})

describe("createDataHandler: a list ordered and filtered through a reference", () => {
  const STEP = "00000000-0000-4000-8000-0000000007"
  const text = (n: number, name: string) => ({
    ...attributeOf("code"),
    ...{ id: `${STEP}${n}`, name, column: name, castType: "text" },
  })
  const refTo = (n: number, name: string, object: string) => ({
    ...text(n, name),
    ...{ column: `${name}_id`, type: "Ref" as const },
    ...{ pgType: "uuid", castType: "uuid" },
    ref: { object, constraint: `${name}_fkey` },
  })
  const target = commandObject({
    ...{ name: "Target", table: "target" },
    attributes: [text(11, "title")],
  })
  const deal = commandObject({
    ...{ name: "Deal", table: "deal" },
    attributes: [refTo(21, "client", target.id)],
  })
  const catalog = runtimeCatalogSchema.parse({
    ...handlerCatalog,
    objects: [target, deal],
  })
  const PATH = `${STEP}21/${STEP}11`
  const dealRows: Override = (sql) =>
    sql.includes('"public"."deal" t')
      ? {
          rows: [
            {
              row: JSON.stringify({ id: ID, version: 2, client_id: OTHER }),
              cells: JSON.stringify({
                // Колонки клітинок звуться коротко, ознаки — шляхом.
                values: { f0: null },
                hidden: { "client.title": true },
              }),
            },
          ],
        }
      : undefined
  const read = async (query: object) => {
    const { runtime } = await setup(dealRows, { catalog })
    const handle = createDataHandler(runtime)
    return handle(session, readOf({ object: deal.id, ...query }), HTTP)
  }
  const ordered = (attribute: string) => ({
    limit: 5,
    orderBy: [{ attribute, direction: "asc" }],
  })

  it("answers the cells beside the rows, keyed by the ids of the path", async () => {
    const response = await read(ordered(PATH))
    expect(partValueOf(response)).toStrictEqual({
      rows: [{ id: ID, version: "2", client_id: OTHER }],
      cells: [{ values: { [PATH]: null }, hidden: [PATH] }],
    })
  })

  it("takes isHidden on a path through the envelope", async () => {
    const where = { attribute: PATH, op: "isHidden" }
    expect(partValueOf(await read({ limit: 5, where }))).toMatchObject({
      cells: [{ hidden: [PATH] }],
    })
  })

  // Крок після значення звірка сумісності пропускає: відмову каже запит, а не
  // `command.internal` перекладу.
  it("refuses a path that leads to no field as command.invalid", async () => {
    const response = await read(ordered(`${PATH}/${STEP}11`))
    expect(partErrorOf(response)).toStrictEqual({
      code: "command.invalid",
      object: deal.id,
      path: "orderBy.0.attribute",
      pathKind: "structural",
      reason: LIMIT_REASONS.fieldPath,
    })
  })
})
