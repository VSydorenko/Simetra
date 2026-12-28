import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Client } from "@modelcontextprotocol/client"
import { InMemoryTransport } from "@modelcontextprotocol/server"
import pg from "pg"
import {
  buildRuntimeCatalog,
  compile,
  type CompiledModel,
} from "simetra/compiler"
import {
  RIGHTS_CLIENT_SNAPSHOT_FUNCTION_NAME,
  ROW_VERSION_EPOCH_FUNCTION_NAME,
  causeOf,
  diagnosticEventSchema,
  type DiagnosticEvent,
  type RuntimeCatalog,
} from "simetra/model"
import type { CommandDatabase } from "simetra/server"
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest"
import {
  acceptDebt,
  fakeDatabase,
  GAUGE_LOG_FILE,
  policyDomain,
  runtimeValuesLayer,
  type Answer,
} from "../../../simetra/test/support"
import { renderResult } from "../cli/render"
import { DataGuardRefusal } from "../io/data-guard-refusal"
import { dataResource, dataSession, withData } from "../io/data"
import { createMcpServer } from "../mcp/server"
import {
  dataCommandTool,
  dataReadTool,
  createRuntimeDiagnostics,
  summarizeData,
  warningsFor,
  withCreateIds,
  withCreateScopes,
} from "../tools/data-tools"
import { invoke } from "../tools/invoke"
import type { DataResource, InvokeOptions } from "../tools/types"
import { TOOL_PIPELINE } from "./helpers/budget"
import { fillingProject } from "./helpers/filling-project"
import { withObjectModule } from "./helpers/object-module"

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const runtimeDiagnostics = createRuntimeDiagnostics()

const AS = "00000000-0000-4000-8000-0000000000a1"
const AGENT = "00000000-0000-4000-8000-0000000000a2"
const ID = "00000000-0000-4000-8000-00000000d001"
const ORG = "00000000-0000-4000-8000-00000000d0a0"
const GAUGE = { kind: "Catalog", name: "Gauge" } as const
const LOG = { kind: "Catalog", name: "GaugeLog" } as const
const ASSIGNMENTS = { kind: "Catalog", name: "OrgRoleAssignments" } as const
/** Більше за `Number.MAX_SAFE_INTEGER`: число JSON його спотворило б. */
const BIG = "9007199254740993"
/** Ім'я входу в тексті помилки бази: не мусить потрапити у вивід. */
const MARKER = "login_marker_7f3e"

let root: string
let dir: string
let model: CompiledModel

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "simetra-data-tools-"))
  dir = join(root, "metadata")
  // `GaugeLog` — з модулем: об'єкт, який designer відмовляє писати
  const files = await acceptDebt(
    withObjectModule(policyDomain(runtimeValuesLayer()), GAUGE_LOG_FILE)
  )
  for (const [path, content] of files) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), content)
  }
  const compiled = await compile(files)
  expect(compiled.diagnostics).toEqual([])
  model = compiled.model!
}, 60_000)

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** Тека з файлами `files` під `root/<name>`. */
async function metadataDir(
  name: string,
  files: ReadonlyMap<string, string>
): Promise<string> {
  const at = join(root, name, "metadata")
  for (const [path, content] of files) {
    await mkdir(dirname(join(at, path)), { recursive: true })
    await writeFile(join(at, path), content)
  }
  return at
}

/** Відповіді бази рантайму: звірка проходить, ядро віддає рядок `Gauge`. */
function answer(
  text: string,
  applied: RuntimeCatalog = buildRuntimeCatalog(model)
): Answer {
  if (text.includes("applied_runtime_catalog"))
    return { rows: [{ applied: JSON.stringify({ catalog: applied }) }] }
  // Факти про схему й функцію каталогу: база застосована.
  if (text.includes("AS function_exists"))
    return { rows: [{ schema_exists: "t", function_exists: "t" }] }
  // Факти ролі входу рантайму — раніше за членство: той самий `pg_has_role`
  // у тексті; роль входу без жодного привілею.
  if (text.includes("AS provider_login"))
    return {
      rows: [
        {
          owner: "f",
          superuser: "f",
          bypassrls: "f",
          createrole: "f",
          server_files: "f",
          read_all_data: "f",
          write_all_data: "f",
          database_owner: "f",
          provider_login: "f",
          service: "f",
        },
      ],
    }
  if (text.includes("pg_has_role")) return { rows: [{ member: "t" }] }
  // Оператор епохи читання й команди: база з рядком епохи. Без нього команда
  // відкочується (`docs/architecture/client-write.md` «Версія рядка»).
  if (text.includes(ROW_VERSION_EPOCH_FUNCTION_NAME))
    return { rows: [{ epoch: "e".repeat(64) }] }
  // Знімок прав користувача без членства: скоупу, який можна взяти, немає.
  if (text.includes(RIGHTS_CLIENT_SNAPSHOT_FUNCTION_NAME))
    return {
      rows: [
        {
          snapshot: JSON.stringify({
            userId: AS,
            scopeSets: [],
            rights: [],
            members: [],
            heldContainers: [],
            dimensionValues: [],
          }),
        },
      ],
    }
  if (text.includes("current_user_id")) return { rows: [{ user_id: AS }] }
  const row = JSON.stringify({ id: ID, version: 2, counter: BIG, org_id: ORG })
  if (text.includes(" AS row FROM ")) return { rows: [{ row }] }
  if (text.endsWith("AS r")) return { rows: [{ r: row }] }
  return {}
}

/** Ресурс даних-заглушка над порт-фейком: рахує `open` і `close`. */
function stubData(
  o: {
    agent?: string
    open?: () => Promise<never>
    script?: (text: string) => Answer
  } = {}
) {
  const fake = fakeDatabase({
    query: (text) => (o.script ?? ((t) => answer(t)))(text),
  })
  const counts = { open: 0, close: 0 }
  const resource: DataResource = {
    describe: "localhost:54322/app",
    as: AS,
    ...(o.agent === undefined ? {} : { agent: o.agent }),
    async open() {
      counts.open++
      if (o.open !== undefined) return o.open()
      return {
        database: fake.database as CommandDatabase,
        session: dataSession({
          as: AS,
          ...(o.agent === undefined ? {} : { agent: o.agent }),
        }),
        close: async () => {
          counts.close++
        },
      }
    },
  }
  return { resource, counts, calls: fake.calls }
}

const options = (data: DataResource): InvokeOptions => ({
  dir,
  readOnly: false,
  allowDatabaseWrite: false,
  allowDataWrite: true,
  dryRun: false,
  confirmed: false,
  channel: "mcp",
  data,
})

const updateGauge = {
  action: "update",
  object: GAUGE,
  id: ID,
  expectedVersion: 1,
}
const readGauge = { query: { object: GAUGE, id: ID } }

// Та сама умова, що в інструментів агента: без `expected` запис мовчки стер би
// чужу правку.
it.each(["merge", "replace"])(
  "data-command: a register write with mode %s without expected never opens the data",
  async (mode) => {
    const data = stubData()
    const outcome = await invoke(
      dataCommandTool,
      {
        operations: [
          updateGauge,
          {
            action: "write",
            object: { kind: "InformationRegister", name: "Rates" },
            mode,
            filter: {},
            records: [],
          },
        ],
      },
      options(data.resource)
    )
    expect(outcome).toMatchObject({ ok: false })
    expect(JSON.stringify(outcome)).toContain(
      "operations.1.expected: expected-required: "
    )
    expect(data.counts.open).toBe(0)
  }
)

const clients: Client[] = []
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()))
})

async function callMcp(
  data: DataResource | undefined,
  name: string,
  args: Record<string, unknown>,
  at = dir,
  launch: { fullDatabaseErrors?: boolean } = {}
) {
  const server = createMcpServer({
    dir: at,
    readOnly: false,
    allowDataWrite: true,
    ...launch,
    ...(data === undefined ? {} : { data }),
  })
  const [clientEnd, serverEnd] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "test", version: "0.0.0" })
  clients.push(client)
  await server.connect(serverEnd)
  await client.connect(clientEnd)
  const r = await client.callTool({ name, arguments: args })
  return {
    isError: r.isError === true,
    structured: r.structuredContent as Record<string, unknown>,
    text: (r.content as { text?: string }[]).map((c) => c.text ?? "").join(""),
    raw: JSON.stringify(r),
  }
}

/**
 * Копія теки, де `Gauge` і `Region` мають по атрибуту із зарезервованим
 * словом у фізичному імені: компіляція успішна, а попередження — по одному
 * на кожен файл (`physical.reserved-word`).
 */
async function warningDir(): Promise<{
  dir: string
  catalog: RuntimeCatalog
}> {
  const files = new Map(
    await acceptDebt(
      withObjectModule(policyDomain(runtimeValuesLayer()), GAUGE_LOG_FILE)
    )
  )
  for (const path of [
    "catalogs/Gauge/Gauge.meta.json",
    "catalogs/Region/Region.meta.json",
  ]) {
    const meta = JSON.parse(files.get(path)!) as {
      attributes?: Record<string, unknown>[]
    }
    meta.attributes ??= []
    meta.attributes.push({
      id: `00000000-0000-4000-8000-00000000c0${path.length}`,
      name: "check",
      physicalName: "check",
      type: "Integer",
    })
    files.set(path, JSON.stringify(meta))
  }
  const warned = await metadataDir("warned", files)
  const compiled = await compile(files)
  expect(compiled.ok).toBe(true)
  return { dir: warned, catalog: buildRuntimeCatalog(compiled.model!) }
}

describe("warningsFor", () => {
  it("keeps only warnings of the files of the named objects", async () => {
    const files = await acceptDebt(
      withObjectModule(policyDomain(runtimeValuesLayer()), GAUGE_LOG_FILE)
    )
    const compiled = await compile(files)
    const model = compiled.model!
    const warn = (file: string) => ({
      code: "physical.reserved-word" as const,
      severity: "warning" as const,
      file,
      pointer: "",
      message: file,
    })
    const gauge = "catalogs/Gauge/Gauge.meta.json"
    const region = "catalogs/Region/Region.meta.json"
    const all = [
      warn(gauge),
      warn(region),
      { ...warn(gauge), severity: "error" as const },
    ]
    expect(warningsFor(model, all, [GAUGE]).map((d) => d.file)).toEqual([gauge])
    expect(
      warningsFor(model, all, [{ kind: "Catalog", name: "Region" }]).map(
        (d) => d.file
      )
    ).toEqual([region])
    expect(
      warningsFor(model, all, [{ kind: "Catalog", name: "Nope" }])
    ).toEqual([])
  })
})

describe("warnings of a successful data call", TOOL_PIPELINE, () => {
  it("names the object of the read and no other object", async () => {
    const warned = await warningDir()
    const { resource } = stubData({
      script: (text) => answer(text, warned.catalog),
    })
    const r = await invoke(dataReadTool, readGauge, {
      ...options(resource),
      dir: warned.dir,
    })
    expect(r.ok).toBe(true)
    expect(r.diagnostics.map((d) => [d.code, d.file])).toEqual([
      ["physical.reserved-word", "catalogs/Gauge/Gauge.meta.json"],
    ])
  })

  it("shows the warnings in the CLI text and the MCP content", async () => {
    // Зведення без звіту ховало б попередження від того, хто читає лише текст
    const warned = await warningDir()
    const { resource } = stubData({
      script: (text) => answer(text, warned.catalog),
    })
    const r = await invoke(dataReadTool, readGauge, {
      ...options(resource),
      dir: warned.dir,
    })
    const { stdout } = renderResult(dataReadTool, r, {
      dir: warned.dir,
      locale: "en",
      format: "text",
    })
    expect(stdout).toContain("data-read: 1 row")
    expect(stdout).toContain("physical.reserved-word")
    const mcp = await callMcp(resource, "data-read", readGauge, warned.dir)
    expect(mcp.text).toContain("physical.reserved-word")
  })

  it("names the objects of the batch and no other object", async () => {
    const warned = await warningDir()
    const { resource } = stubData({
      script: (text) => answer(text, warned.catalog),
    })
    const r = await invoke(
      dataCommandTool,
      { operations: [updateGauge] },
      { ...options(resource), dir: warned.dir }
    )
    expect(r.diagnostics.length).toBeGreaterThan(0)
    expect([...new Set(r.diagnostics.map((d) => d.file))]).toEqual([
      "catalogs/Gauge/Gauge.meta.json",
    ])
  })
})

// Designer не вантажить коду застосунку: оголошена подія `filling` не заважає
// ні старту, ні читанню.
describe("a project with a declared event", TOOL_PIPELINE, () => {
  it("is read without its object modules", async () => {
    const files = await fillingProject()
    const compiled = await compile(files)
    const catalog = buildRuntimeCatalog(compiled.model!)
    expect(catalog.objects.find((o) => o.name === "Gauge")?.filling).toEqual({})
    const { resource } = stubData({ script: (text) => answer(text, catalog) })
    const r = await invoke(dataReadTool, readGauge, {
      ...options(resource),
      dir: await metadataDir("filling", files),
    })
    expect(r.diagnostics).toEqual([])
    expect(r).toMatchObject({ ok: true })
  })
})

// `id` і скоуп нового рядка `data-command` підставляє сам (спека designer §3.2): людина
// з одним скоупом не шукає ні UUID, ні значення скоупу.
describe("create defaults", () => {
  const ROOT = { kind: "Catalog", name: "Organization" } as const
  const UUID =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  const orgKind = () => model.scopeKinds.find((k) => k.name === "org")!.id

  it("gives a create without id a fresh id, except a scope root", () => {
    const catalog = buildRuntimeCatalog(model)
    const [plain, given, rootCreate, update] = withCreateIds(catalog, [
      { action: "create", object: GAUGE, values: { org: ORG } },
      { action: "create", object: GAUGE, id: ID, values: { org: ORG } },
      { action: "create", object: ROOT },
      updateGauge as never,
    ])
    expect(plain).toMatchObject({ id: expect.stringMatching(UUID) })
    expect(given).toMatchObject({ id: ID })
    // Id кореня генерує T3 і відмовляє на переданий
    expect(rootCreate).not.toHaveProperty("id")
    expect(update).toEqual(updateGauge)
  })

  it("takes the only scope of the user for a create without it", async () => {
    const catalog = buildRuntimeCatalog(model)
    const other = "00000000-0000-4000-8000-00000000d0b0"
    const result = await withCreateScopes(
      model,
      catalog,
      [{ action: "create", object: GAUGE, id: ID }],
      async () => [
        { scopeKind: orgKind(), scope: ORG },
        // Членство іншого виду до цього скоупу не стосується
        { scopeKind: "00000000-0000-4000-8000-0000000000ff", scope: other },
      ]
    )
    expect(result).toEqual({
      operations: [
        { action: "create", object: GAUGE, id: ID, values: { org: ORG } },
      ],
    })
  })

  it.each([
    ["no scope", 0],
    ["two scopes", 2],
  ])(
    "refuses a create without scope when the user has %s",
    async (_, count) => {
      const catalog = buildRuntimeCatalog(model)
      const scopes = [ORG, "00000000-0000-4000-8000-00000000d0b0"].slice(
        0,
        count
      )
      const result = await withCreateScopes(
        model,
        catalog,
        [
          { action: "create", object: GAUGE, id: ID, values: { org: ORG } },
          { action: "create", object: GAUGE, id: ID },
        ],
        async () => scopes.map((scope) => ({ scopeKind: orgKind(), scope }))
      )
      expect(result).toEqual({
        diagnostic: expect.objectContaining({
          code: "data.scope-unspecified",
          severity: "error",
          pointer: "/operations/1/values",
          params: {
            object: "Catalog Gauge",
            scopeKind: "org",
            attribute: "org",
            scopes: count,
          },
        }),
      })
    }
  )

  it("does not ask for the scopes when every create names its scope", async () => {
    const catalog = buildRuntimeCatalog(model)
    const operations = [
      {
        action: "create" as const,
        object: GAUGE,
        id: ID,
        values: { org: ORG },
      },
      { action: "create" as const, object: ROOT },
    ]
    const result = await withCreateScopes(model, catalog, operations, () => {
      throw new Error("scopes read without need")
    })
    expect(result).toEqual({ operations })
  })
})

// Кожен виклик компілює домен прав — бюджет `TOOL_PIPELINE`
describe("summarizeData", () => {
  it.each([
    [{ rows: [{}, {}] }, "data-read: 2 rows"],
    [{ count: 1 }, "data-read: 1 row counted"],
    [{ groups: [{ key: {}, count: 7 }] }, "data-read: 1 group"],
    [
      {
        groups: [
          { key: { status: "open" }, count: 2 },
          { key: { status: null }, count: 1 },
        ],
      },
      "data-read: 2 groups",
    ],
    [
      { count: 10_000, capped: true as const },
      "data-read: over 10000 rows counted",
    ],
    [
      {
        error: { code: "command.invalid" as const, reason: "lazy" },
        requestId: ID,
      },
      "data-read: command.invalid: lazy",
    ],
  ])("summarizes %j", (data, text) => {
    expect(summarizeData("data-read", data)).toBe(text)
  })

  it("a register write is told, though it gives no change", () => {
    const write = { row: null, previousVersion: null, writtenVersion: null }
    expect(
      summarizeData("data-command", {
        result: { operations: [write], epoch: null, changes: [] },
      })
    ).toBe("data-command: 0 changes, 1 register write")
  })

  // Id нового рядка — і переданий, і згенерований designer-ом чи T3 — людина
  // бачить у тексті, а не лише в JSON
  it("names the id of every created row", () => {
    expect(
      summarizeData("data-command", {
        result: {
          operations: [{ row: {}, previousVersion: null, writtenVersion: 1 }],
          epoch: null,
          changes: [
            { object: GAUGE, id: ID, version: 1, operation: "create" },
            { object: LOG, id: ORG, version: 3, operation: "update" },
          ],
        },
      })
    ).toBe(`data-command: 2 changes\ncreated Catalog Gauge ${ID}`)
  })
})

describe("data tools", TOOL_PIPELINE, () => {
  it("refuses a batch with an object module before opening the data", async () => {
    const stub = stubData()
    const r = await invoke(
      dataCommandTool,
      { operations: [updateGauge, { ...updateGauge, object: LOG }] },
      options(stub.resource)
    )
    expect(r.ok).toBe(false)
    // Відмова політики подій не має, але `requestId` несе так само
    expect(r.data).toEqual({
      error: { code: "command.invalid", reason: "object-module", object: LOG },
      requestId: expect.stringMatching(UUID_V4),
    })
    expect(stub.counts.open).toBe(0)
  })

  it("refuses a rights catalog without the rights flag before opening the data", async () => {
    const stub = stubData()
    const r = await invoke(
      dataCommandTool,
      { operations: [{ action: "create", object: ASSIGNMENTS, id: ID }] },
      { ...options(stub.resource), launchArgs: ["simetra", "mcp"] }
    )
    expect(r.refusal?.reason).toBe("rights-write-disabled")
    expect(r.refusal?.message).toContain("--allow-rights-write")
    expect(stub.counts.open).toBe(0)
  })

  // Р-ПМ1-10: провізія вмикає права службового користувача — лише в
  // застосунку, за жодних прапорців.
  it.each([{ allowRightsWrite: false }, { allowRightsWrite: true }])(
    "refuses provisionPrincipal before compiling and opening the data: %j",
    async (flags) => {
      const stub = stubData()
      const r = await invoke(
        dataCommandTool,
        {
          operations: [
            {
              action: "provisionPrincipal",
              object: { kind: "Catalog", name: "Users" },
              id: ID,
              kind: "system",
              description: "Robot",
            },
          ],
        },
        { ...options(stub.resource), ...flags }
      )
      expect(r).toMatchObject({ ok: false, refusal: { reason: "refused" } })
      expect(r.refusal!.message).toContain("provisionPrincipal")
      expect(r).not.toHaveProperty("data")
      expect(stub.counts.open).toBe(0)
    }
  )

  // Спека ключів §5.3: ключ принципала ліг би в результат, який читає
  // модель, — ні видачі, ні відкликання за жодних прапорців.
  it.each([
    ["issuePrincipalKey", { allowRightsWrite: false }],
    ["issuePrincipalKey", { allowRightsWrite: true }],
    ["revokePrincipalKey", { allowRightsWrite: false }],
    ["revokePrincipalKey", { allowRightsWrite: true }],
  ] as const)(
    "refuses %s before compiling and opening the data: %j",
    async (action, flags) => {
      const stub = stubData()
      const r = await invoke(
        dataCommandTool,
        {
          operations: [
            {
              action,
              object: { kind: "Catalog", name: "Users" },
              id: ID,
            },
          ],
        },
        { ...options(stub.resource), ...flags }
      )
      expect(r).toMatchObject({ ok: false, refusal: { reason: "refused" } })
      expect(r.refusal!.message).toContain(action)
      expect(r).not.toHaveProperty("data")
      expect(stub.counts.open).toBe(0)
    }
  )

  // Скоуп не вибрано: діагностика замість даних, і жоден оператор команди
  // до бази не доходить — пакет не виконано.
  it("refuses a create without scope when the user has none, before the command", async () => {
    const stub = stubData()
    const r = await invoke(
      dataCommandTool,
      { operations: [{ action: "create", object: GAUGE }] },
      options(stub.resource)
    )
    expect(r.ok).toBe(false)
    expect(r.data).toBeUndefined()
    expect(r.diagnostics.map((d) => [d.code, d.params])).toEqual([
      [
        "data.scope-unspecified",
        {
          object: "Catalog Gauge",
          scopeKind: "org",
          attribute: "org",
          scopes: 0,
        },
      ],
    ])
    const texts = stub.calls.flatMap((c) => ("text" in c ? [c.text] : []))
    expect(
      texts.some((t) => t.includes(RIGHTS_CLIENT_SNAPSHOT_FUNCTION_NAME))
    ).toBe(true)
    expect(texts.some((t) => t.endsWith("AS r"))).toBe(false)
    expect(stub.counts).toEqual({ open: 1, close: 1 })
  })

  it("MCP data-command checks tabular arrays strictly", async () => {
    const stub = stubData()
    const mcp = await callMcp(stub.resource, "data-command", {
      operations: [{ ...updateGauge, tabularSections: { lines: [] } }],
    })
    expect(mcp.isError).toBe(false)
    // Сувора перевірка типова: без опції `fullTabularArrays` рантайм шле
    // оператор перевірки ТЧ перед ядром.
    expect(
      stub.calls.some((c) => "text" in c && c.text.includes(" AS missing "))
    ).toBe(true)
  })

  it("MCP refuses a rights catalog without --allow-rights-write", async () => {
    const stub = stubData()
    const mcp = await callMcp(stub.resource, "data-command", {
      operations: [{ action: "create", object: ASSIGNMENTS, id: ID }],
    })
    expect(mcp.isError).toBe(true)
    expect(mcp.structured.refusal).toEqual({ reason: "rights-write-disabled" })
    expect(stub.counts.open).toBe(0)
  })

  it("gives a guard refusal a stable reason and detail", async () => {
    const stub = stubData({
      open: () => Promise.reject(new DataGuardRefusal("not-development")),
    })
    const r = await invoke(dataReadTool, readGauge, options(stub.resource))
    expect(r.refusal).toMatchObject({
      reason: "data-guard",
      detail: "not-development",
    })
    const mcp = await callMcp(stub.resource, "data-read", readGauge)
    expect(mcp.isError).toBe(true)
    expect(mcp.structured.refusal).toEqual({
      reason: "data-guard",
      detail: "not-development",
    })
  })

  it("closes the data session on success and on a runtime failure", async () => {
    const ok = stubData()
    const r = await invoke(dataReadTool, readGauge, options(ok.resource))
    expect(r.ok).toBe(true)
    expect(ok.counts).toEqual({ open: 1, close: 1 })

    const stale = stubData({
      script: (text) =>
        text.includes("applied_runtime_catalog")
          ? // База без жодного об'єкта моделі: каталог хоста несумісний.
            answer(text, { ...buildRuntimeCatalog(model), objects: [] })
          : answer(text),
    })
    const failed = await invoke(
      dataReadTool,
      readGauge,
      options(stale.resource)
    )
    expect(failed.ok).toBe(false)
    expect(failed.data).toMatchObject({
      error: { code: "command.model-mismatch" },
    })
    expect(stale.counts).toEqual({ open: 1, close: 1 })
  })

  it("shows the diagnostics of broken metadata over MCP", async () => {
    const broken = await mkdtemp(join(tmpdir(), "simetra-data-broken-"))
    try {
      await writeFile(join(broken, "project.meta.json"), "{")
      const stub = stubData()
      const mcp = await callMcp(stub.resource, "data-read", readGauge, broken)
      expect(mcp.isError).toBe(true)
      expect(
        (mcp.structured.diagnostics as { code: string }[]).length
      ).toBeGreaterThan(0)
      expect(mcp.text).toContain("project.meta.json")
      expect(stub.counts.open).toBe(0)
    } finally {
      await rm(broken, { recursive: true, force: true })
    }
  })

  it("reports a failed guard query by address and code only", async () => {
    const failure = Object.assign(
      new Error(`permission denied for user ${MARKER}`),
      { code: "XX000" }
    )
    fakePool(() => {
      throw failure
    })
    const resource = dataResource(
      { APP_DATA: `postgresql://${MARKER}:pw@127.0.0.1:54322/app` },
      { urlEnv: "APP_DATA", as: AS }
    )!
    const mcp = await callMcp(resource, "data-read", readGauge)
    expect(mcp.isError).toBe(true)
    expect(mcp.structured.diagnostics).toMatchObject([
      {
        code: "database.failed",
        params: { database: "127.0.0.1:54322/app", sqlstate: "XX000" },
      },
    ])
    expect(mcp.raw).not.toContain(MARKER)
  })

  it("withData passes a guard refusal through unclassified", async () => {
    const refusal = new DataGuardRefusal("login-refused")
    const stub = stubData({ open: () => Promise.reject(refusal) })
    await expect(
      withData(stub.resource, () => Promise.resolve(1))
    ).rejects.toBe(refusal)
  })

  describe("withData when closing the session fails", () => {
    // Збій закриття пулу після закоміченої команди не підміняє результат і
    // помилку `fn`: команда вже відбулася, а текст бази назовні не йде
    const closing = new Error(`terminating connection for ${MARKER}`)
    const failingClose: DataResource = {
      describe: "localhost:54322/app",
      as: AS,
      open: () =>
        Promise.resolve({
          database: fakeDatabase({ query: (t) => answer(t) })
            .database as CommandDatabase,
          session: dataSession({ as: AS }),
          close: () => Promise.reject(closing),
        }),
    }

    it("returns the result of fn and logs the failure without its text", async () => {
      const write = vi.spyOn(process.stderr, "write").mockReturnValue(true)
      await expect(
        withData(failingClose, () => Promise.resolve(42))
      ).resolves.toBe(42)
      const out = write.mock.calls.map((c) => String(c[0])).join("")
      expect(out).toContain("closing the data session failed")
      expect(out).not.toContain(MARKER)
    })

    it("rethrows the error of fn, not the closing one", async () => {
      vi.spyOn(process.stderr, "write").mockReturnValue(true)
      const refusal = new DataGuardRefusal("not-development")
      await expect(
        withData(failingClose, () => Promise.reject(refusal))
      ).rejects.toBe(refusal)
    })
  })

  it("the runtime sink keeps a table name with a line break on one line", () => {
    const write = vi.spyOn(process.stderr, "write").mockReturnValue(true)
    const error = Object.assign(new Error("boom"), {
      code: "23505",
      table: "gauge\nsimetra: forged line",
    })
    const event = runtimeEvent({
      name: "runtime.database-error",
      database: { sqlstate: "23505", table: error.table },
    })
    runtimeDiagnostics([{ event, cause: causeOf(error) }])
    const out = write.mock.calls.map((c) => String(c[0])).join("")
    const lines = out.split("\n").filter((line) => line !== "")
    expect(lines).toHaveLength(1)
    // Рядок — подія цілком, без причини бази.
    expect(JSON.parse(lines[0]!)).toEqual(event)
  })

  it("the runtime sink adds name and message of a hook exception, one line per event", () => {
    const write = vi.spyOn(process.stderr, "write").mockReturnValue(true)
    const hook = runtimeEvent({
      name: "runtime.hook-error",
      attempt: 1,
      object: "00000000-0000-4000-8000-000000000002",
      phase: 0,
    })
    const late = runtimeEvent({ name: "runtime.late-action", attempt: 1 })
    runtimeDiagnostics([
      { event: hook, cause: causeOf(new TypeError("hook broke")) },
      { event: late },
    ])
    const lines = write.mock.calls.map((c) => String(c[0]))
    expect(lines.every((line) => line.endsWith("\n"))).toBe(true)
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      { ...hook, cause: { name: "TypeError", message: "hook broke" } },
      late,
    ])
  })

  it("the runtime sink adds name and message of an internal-error exception, never database text", () => {
    const write = vi.spyOn(process.stderr, "write").mockReturnValue(true)
    const internal = runtimeEvent({
      name: "runtime.internal-error",
      attempt: 1,
    })
    runtimeDiagnostics([
      { event: internal, cause: causeOf(new RangeError("shell broke")) },
    ])
    const lines = write.mock.calls.map((c) => String(c[0]))
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]!) as unknown).toEqual({
      ...internal,
      cause: { name: "RangeError", message: "shell broke" },
    })
    write.mockClear()
    const dbError = Object.assign(new Error("Key (name)=(secret) exists"), {
      code: "23505",
      detail: "Key (name)=(secret) already exists.",
    })
    runtimeDiagnostics([{ event: internal, cause: causeOf(dbError) }])
    const out = write.mock.calls.map((c) => String(c[0])).join("")
    expect(out).not.toContain("secret")
  })

  it("the runtime sink prints no cause for a hook-error whose cause is a database error", () => {
    const write = vi.spyOn(process.stderr, "write").mockReturnValue(true)
    const hook = runtimeEvent({
      name: "runtime.hook-error",
      attempt: 1,
      object: "00000000-0000-4000-8000-000000000002",
      phase: 0,
    })
    const error = Object.assign(
      new Error("Key (name)=(secret) already exists"),
      {
        code: "23505",
      }
    )
    runtimeDiagnostics([{ event: hook, cause: causeOf(error) }])
    const lines = write.mock.calls.map((c) => String(c[0]))
    expect(lines).toHaveLength(1)
    expect(lines[0]).not.toContain("secret")
    expect(JSON.parse(lines[0]!) as unknown).toEqual(hook)
  })

  it.each([
    [{ development: false }, "not-development"],
    [{ rolbypassrls: true }, "login-refused"],
  ])(
    "the real resource ends the pool on a guard refusal (%o)",
    async (facts, detail) => {
      const events = fakePool(() => ({ rows: [{ ...SAFE_FACTS, ...facts }] }))
      const resource = dataResource(
        { APP_DATA: "postgresql://u:p@127.0.0.1:54322/app" },
        { urlEnv: "APP_DATA", as: AS }
      )!
      const error: unknown = await resource.open().catch((e: unknown) => e)
      expect((error as DataGuardRefusal).detail).toBe(detail)
      // Клієнт звільнено до закриття пулу, а відмова — після обох
      expect(events).toEqual(["release", "end"])
    }
  )

  it("the real resource opens a new pool and checks the guards on every open", async () => {
    // Ознака бази може зникнути між викликами: перший `open` її бачить,
    // другий — ні, і відмова мусить прийти саме з другого
    const answers = [SAFE_FACTS, { ...SAFE_FACTS, development: false }]
    let queries = 0
    fakePool(() => ({ rows: [answers[queries++]] }))
    const resource = dataResource(
      { APP_DATA: "postgresql://u:p@127.0.0.1:54322/app" },
      { urlEnv: "APP_DATA", as: AS }
    )!
    const first = await resource.open()
    await first.close()
    const error: unknown = await resource.open().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DataGuardRefusal)
    expect((error as DataGuardRefusal).detail).toBe("not-development")
    expect(vi.mocked(pg.Pool)).toHaveBeenCalledTimes(2)
    expect(queries).toBe(2)
  })

  it("returns BigInt values as decimal strings", async () => {
    const stub = stubData()
    const r = await invoke(
      dataCommandTool,
      { operations: [updateGauge] },
      options(stub.resource)
    )
    expect(r.ok).toBe(true)
    expect(r.data).toMatchObject({
      result: {
        operations: [{ row: { counter: BIG } }],
        changes: [{ version: 2 }],
      },
    })
    const mcp = await callMcp(stubData().resource, "data-read", readGauge)
    expect(mcp.isError).toBe(false)
    expect(mcp.structured.rows).toMatchObject([{ counter: BIG }])
    expect(mcp.text).toContain("1 row")
  })

  it("acts as the user and names the agent in act", async () => {
    const stub = stubData({ agent: AGENT })
    const r = await invoke(dataReadTool, readGauge, options(stub.resource))
    expect(r.ok).toBe(true)
    const claims = stub.calls.find(
      (c) => "text" in c && c.text.includes("request.jwt.claims")
    )
    if (claims === undefined || !("params" in claims))
      throw new Error("no claims statement")
    const sent = JSON.parse(String(claims.params[0])) as Record<string, unknown>
    expect(sent).toMatchObject({ sub: AS, act: { sub: AGENT } })
  })

  // Шлях рантайму до stderr: SQLSTATE і таблицю кладе T3 з помилки драйвера,
  // текст і `detail` бази на stderr не йдуть.
  it("a runtime database error reaches stderr through the sink with its SQLSTATE and no database text", async () => {
    const write = vi.spyOn(process.stderr, "write").mockReturnValue(true)
    const refused = Object.assign(new Error(`internal error near ${MARKER}`), {
      code: "XX000",
      table: "gauge",
      detail: `Key (code)=(${MARKER}) is odd.`,
    })
    const { resource } = stubData({
      script: (text) =>
        text.includes(" AS row ") ? { error: refused } : answer(text),
    })
    const r = await invoke(dataReadTool, readGauge, options(resource))
    expect(r.ok).toBe(false)
    const lines = write.mock.calls
      .map((c) => String(c[0]))
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as DiagnosticEvent)
    // Подія завершення йде тим самим приймачем: старт — `ok`, читання — `failed`.
    expect(lines).toEqual([
      expect.objectContaining({ name: "runtime.call", method: "start" }),
      expect.objectContaining({
        name: "runtime.database-error",
        database: { sqlstate: "XX000", table: "gauge" },
      }),
      expect.objectContaining({
        name: "runtime.call",
        method: "read",
        outcome: "failed",
        code: "command.internal",
      }),
    ])
    expect(write.mock.calls.map((c) => String(c[0])).join("")).not.toContain(
      MARKER
    )
  })

  /** Рядки stderr, що є подіями рантайму: JSON з `name`. */
  const eventsOf = (write: { mock: { calls: unknown[][] } }) =>
    write.mock.calls
      .map((c) => String(c[0]))
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as DiagnosticEvent)

  it("a failed start carries the requestId of its start events", async () => {
    const write = vi.spyOn(process.stderr, "write").mockReturnValue(true)
    const stale = stubData({
      script: (text) =>
        text.includes("applied_runtime_catalog")
          ? answer(text, { ...buildRuntimeCatalog(model), objects: [] })
          : answer(text),
    })
    const r = await invoke(dataReadTool, readGauge, options(stale.resource))
    const requestId = (r.data as { requestId: string }).requestId
    expect(requestId).toMatch(UUID_V4)
    expect(r.data).toMatchObject({ error: { code: "command.model-mismatch" } })
    const starts = eventsOf(write).filter(
      (e) => e.name === "runtime.call" && e.method === "start"
    )
    // Порожній набір довів би рівність нічого
    expect(starts.length).toBeGreaterThan(0)
    expect(starts.map((e) => e.requestId)).toEqual(starts.map(() => requestId))
  })

  it.each([
    ["data-read", dataReadTool, readGauge],
    [
      "data-command",
      dataCommandTool,
      { operations: [{ ...updateGauge, values: { reading: 1 } }] },
    ],
  ])(
    "%s: the requestId of a runtime error is the requestId of every event of the call",
    async (_name, tool, input) => {
      const write = vi.spyOn(process.stderr, "write").mockReturnValue(true)
      const refused = Object.assign(new Error("boom"), {
        code: "XX000",
        table: "gauge",
      })
      const { resource } = stubData({
        script: (text) =>
          text.includes(" AS row ") ||
          text.includes(ROW_VERSION_EPOCH_FUNCTION_NAME)
            ? { error: refused }
            : answer(text),
      })
      const r = await invoke(
        tool as typeof dataReadTool,
        input,
        options(resource)
      )
      expect(r.ok).toBe(false)
      const requestId = (r.data as { requestId: string }).requestId
      expect(requestId).toMatch(UUID_V4)
      const calls = eventsOf(write).filter((e) => e.name === "runtime.call")
      expect(calls.length).toBeGreaterThan(1)
      expect(calls.map((e) => e.requestId)).toEqual(calls.map(() => requestId))
    }
  )

  it("every call mints its own requestId", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true)
    const ids = new Set<string>()
    for (let i = 0; i < 2; i++) {
      const { resource } = stubData({
        script: (text) =>
          text.includes("applied_runtime_catalog")
            ? answer(text, { ...buildRuntimeCatalog(model), objects: [] })
            : answer(text),
      })
      const r = await invoke(dataReadTool, readGauge, options(resource))
      ids.add((r.data as { requestId: string }).requestId)
    }
    expect(ids.size).toBe(2)
  })

  // І-Ж3-8: причина бази — лише в stderr і лише з прапорцем; у результат
  // інструмента не йде ніколи
  describe("--full-database-errors", () => {
    const dbError = () =>
      Object.assign(new Error(`insert failed near ${MARKER}`), {
        code: "23505",
        table: "gauge",
        detail: `Key (code)=(${MARKER}) already exists.`,
      })
    const failing = () =>
      stubData({
        script: (text) =>
          text.includes(" AS row ") ||
          text.includes(ROW_VERSION_EPOCH_FUNCTION_NAME)
            ? { error: dbError() }
            : answer(text),
      })
    const tools = [
      ["data-read", dataReadTool, readGauge],
      [
        "data-command",
        dataCommandTool,
        { operations: [{ ...updateGauge, values: { reading: 1 } }] },
      ],
    ] as const

    it.each(tools)(
      "%s: without the flag stderr has no database text; with it the whole cause; the result never",
      async (_name, tool, input) => {
        const run = async (fullDatabaseErrors: boolean | undefined) => {
          const write = vi.spyOn(process.stderr, "write").mockReturnValue(true)
          const r = await invoke(tool as typeof dataReadTool, input, {
            ...options(failing().resource),
            ...(fullDatabaseErrors === undefined ? {} : { fullDatabaseErrors }),
          })
          const out = write.mock.calls.map((c) => String(c[0])).join("")
          write.mockRestore()
          return { out, result: JSON.stringify(r) }
        }
        for (const flag of [undefined, false]) {
          const off = await run(flag)
          expect(off.out).toContain("23505")
          expect(off.out).not.toContain(MARKER)
          expect(off.result).not.toContain(MARKER)
        }
        const on = await run(true)
        expect(on.out).toContain(`Key (code)=(${MARKER}) already exists.`)
        expect(on.result).not.toContain(MARKER)
      }
    )

    it.each(tools)(
      "%s: the MCP launch flag reaches the tool, and the result stays without the cause",
      async (name, _tool, input) => {
        const run = async (fullDatabaseErrors: boolean) => {
          const write = vi.spyOn(process.stderr, "write").mockReturnValue(true)
          const r = await callMcp(
            failing().resource,
            name,
            input as Record<string, unknown>,
            dir,
            { fullDatabaseErrors }
          )
          const out = write.mock.calls.map((c) => String(c[0])).join("")
          write.mockRestore()
          return { out, result: r.raw }
        }
        const off = await run(false)
        expect(off.out).not.toContain(MARKER)
        const on = await run(true)
        expect(on.out).toContain(MARKER)
        expect(on.result).not.toContain(MARKER)
      }
    )

    it("the sink prints the whole cause only for a database error", () => {
      const write = vi.spyOn(process.stderr, "write").mockReturnValue(true)
      const sink = createRuntimeDiagnostics({ fullDatabaseErrors: true })
      const event = runtimeEvent({
        name: "runtime.database-error",
        database: { sqlstate: "23505" },
      })
      const hook = runtimeEvent({
        name: "runtime.hook-error",
        attempt: 1,
        object: "00000000-0000-4000-8000-000000000002",
        phase: 0,
      })
      sink([
        { event, cause: causeOf(dbError()) },
        { event: hook, cause: causeOf(dbError()) },
      ])
      const lines = write.mock.calls.map(
        (c) => JSON.parse(String(c[0])) as Record<string, unknown>
      )
      expect(lines[0]).toMatchObject({
        cause: { kind: "database", sqlstate: "23505" },
      })
      expect(JSON.stringify(lines[0])).toContain(MARKER)
      // Причина збою хука й тут не друкується
      expect(JSON.stringify(lines[1])).not.toContain(MARKER)
    })
  })

  it("the runtime sink writes no database text", () => {
    const write = vi.spyOn(process.stderr, "write").mockReturnValue(true)
    const error = Object.assign(
      new Error(`password authentication failed for user ${MARKER}`),
      { code: "28P01", detail: `Key (login)=(${MARKER}) exists.` }
    )
    runtimeDiagnostics([
      {
        event: runtimeEvent({
          name: "runtime.database-error",
          database: { sqlstate: "28P01" },
        }),
        cause: causeOf(error),
      },
    ])
    const out = write.mock.calls.map((c) => String(c[0])).join("")
    expect(out).toContain("28P01")
    expect(out).not.toContain(MARKER)
  })
})

/** Подія рантайму для приймача designer: загальні поля й поля за іменем. */
function runtimeEvent(fields: Partial<DiagnosticEvent>): DiagnosticEvent {
  return diagnosticEventSchema.parse({
    schema: 1,
    eventId: "00000000-0000-4000-8000-000000000001",
    time: "2026-12-18T10:00:00.000Z",
    severity: "error",
    source: "server",
    callId: "00000000-0000-4000-8000-000000000003",
    ...fields,
  })
}

/** Факти безпечної ролі входу на базі розробника. */
const SAFE_FACTS = {
  rolsuper: false,
  rolbypassrls: false,
  command: true,
  migrator: false,
  service: false,
  development: true,
}

/**
 * `pg.Pool` справжнього `dataResource` — фейк: запит фактів відповідає
 * `facts` (чи кидає), запит ознаки бази — полем `development` того самого
 * рядка, а журнал подій фіксує порядок `release` і `end`.
 */
function fakePool(facts: () => { rows: unknown[] }): string[] {
  const events: string[] = []
  let last: { development?: boolean } | undefined
  const client = {
    host: "127.0.0.1",
    on() {},
    query(text: string) {
      if (text === "BEGIN READ ONLY" || text === "COMMIT")
        return Promise.resolve({ rows: [] })
      if (text.includes("pg_db_role_setting"))
        return Promise.resolve({
          rows: [{ development: last?.development }],
        })
      try {
        const answer = facts()
        last = answer.rows[0] as typeof last
        return Promise.resolve(answer)
      } catch (error) {
        return Promise.reject(error as Error)
      }
    },
    release() {
      events.push("release")
    },
  }
  vi.spyOn(pg, "Pool").mockImplementation(function () {
    return {
      on() {},
      connect: () => Promise.resolve(client),
      end() {
        events.push("end")
        return Promise.resolve()
      },
    } as unknown as pg.Pool
  })
  return events
}
