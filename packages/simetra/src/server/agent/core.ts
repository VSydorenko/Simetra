import {
  CommandFailure,
  KIND_REGISTRY,
  metadataRefSchema,
  reportRef,
  type Batch,
  type CommandResult,
  type RuntimeCatalog,
  type RuntimeObject,
  type MetadataRef,
  type ServerReadQuery,
  type ReadResult,
  type ReportResult,
  type ReportRequestSettings,
  type RuntimeReport,
  type SessionClaims,
} from "simetra/model"
import {
  describeObject,
  describeRegister,
  describeReport,
  summarizeObject,
  summarizeRegister,
  summarizeReport,
  type AgentObjectDescription,
  type AgentObjectSummary,
  type AgentRegisterDescription,
  type AgentRegisterSummary,
  type AgentReportDescription,
  type AgentReportSummary,
} from "./describe"
import { toJson } from "./json"
import { AgentWriteRefused, agentWriteRefusal } from "./write-refusal"

/** A named object, register or report is not in the runtime catalog (`catalog.unknown-object`). */
export class AgentUnknownObject extends Error {
  readonly object: MetadataRef

  constructor(object: MetadataRef) {
    super("catalog.unknown-object")
    this.name = "AgentUnknownObject"
    this.object = object
  }
}

// Об'єкт, чиї рядки роль закрила для `act`, агентові не існує: жоден його
// інструмент не відрізняє його від невідомого імені.
const closedToAgent = (object: RuntimeObject): boolean =>
  KIND_REGISTRY[object.kind].closedToAct?.(object) === true

const agentObjects = (catalog: RuntimeCatalog): RuntimeObject[] =>
  catalog.objects.filter((o) => !closedToAgent(o))

/**
 * Чи називає сирий вхід (запит читання чи операція) закритий агентові
 * об'єкт. Нерозбірний вхід — ні: його відмовляє рантайм.
 */
function namesClosed(catalog: RuntimeCatalog, input: unknown): boolean {
  try {
    const { object, action } = input as { object?: unknown; action?: unknown }
    // `write` шукає ціль серед регістрів: ім'я закритого об'єкта рантайм
    // відмовляє там так само, як невідоме, і своєю формою.
    if (action === "write") return false
    const ref = metadataRefSchema.safeParse(object)
    return (
      ref.success &&
      catalog.objects.some(
        (o) =>
          o.kind === ref.data.kind &&
          o.name === ref.data.name &&
          closedToAgent(o)
      )
    )
  } catch {
    return false
  }
}

// Та сама відмова, що рантайм дає на невідомий об'єкт читання й пакета
// (`command.invalid` на `object`): інша видала б, що такий об'єкт є.
// Операцію пакета рантайм називає її номером: `<n>.object`. Порядок ключів
// теж його: агент бачить відмову текстом JSON.
const unknownObjectFailure = (operation?: number): CommandFailure =>
  new CommandFailure({
    code: "command.invalid",
    path: operation === undefined ? "object" : `${operation}.object`,
    pathKind: "structural",
    ...(operation === undefined ? {} : { fate: "not_applied" }),
  })

function reportOf(catalog: RuntimeCatalog, ref: MetadataRef): RuntimeReport {
  const found = catalog.reports?.find((r) => {
    const { kind, name } = reportRef(r)
    return kind === ref.kind && name === ref.name
  })
  if (found === undefined) throw new AgentUnknownObject(ref)
  return found
}

export interface AgentCorePermissions {
  /**
   * Permission to write rights: rights catalogs and a scope root with a
   * creator. The rights journal records only the user, not the agent (`act`),
   * so a rights change made by an agent looks like a change made by the user.
   * Keep it off until the journal records the agent (#388).
   */
  rightsWrite?: boolean
}

// Структурна межа замість імпорту `CommandRuntime`: зона чистоти T3 не пускає
// `../` з теки каталогу. Що `CommandRuntime` її задовольняє, закріплює
// перевірка типів у `server/index.ts`. З пакета не експортується.
/** What the catalog needs from a command runtime. */
export interface AgentRuntime {
  readonly catalog: RuntimeCatalog
  run(
    session: SessionClaims,
    input: readonly Batch[number][]
  ): Promise<CommandResult>
  read(session: SessionClaims, query: ServerReadQuery): Promise<ReadResult>
  report(
    session: SessionClaims,
    request: { report: string; settings: ReportRequestSettings }
  ): Promise<ReportResult>
}

export interface AgentCoreOptions {
  runtime: AgentRuntime
  permissions?: AgentCorePermissions
}

/** The whole catalog in short: what `describe` answers without a name. */
export interface AgentCatalogSummary {
  objects: AgentObjectSummary[]
  registers: AgentRegisterSummary[]
  reports: AgentReportSummary[]
}

/**
 * The core of the agent tool catalog: data in JSON form, with no presentation
 * limits. It calls only the command runtime methods; there is no other path to
 * the database. A refusal is the runtime's `CommandFailure`, the guard's
 * `AgentWriteRefused` or `AgentUnknownObject`; a failure after `run`
 * returned is `command.internal` with `fate: "applied"`.
 */
export interface AgentCore {
  /**
   * Without a name: every object, register and report of the catalog; with an
   * object: its description; with `{ register }`, the key of a register read:
   * the description of that register, with `write` when it can be written; with `{ report }`: of that report.
   */
  describe(): AgentCatalogSummary
  describe(object: MetadataRef): AgentObjectDescription
  describe(target: { register: MetadataRef }): AgentRegisterDescription
  describe(target: { report: MetadataRef }): AgentReportDescription
  /** Reads an object or a register source under the user's rights. */
  read(session: SessionClaims, query: ServerReadQuery): Promise<unknown>
  /** Forms a report under the user's rights; the settings are full, by `id`. */
  report(
    session: SessionClaims,
    report: MetadataRef,
    settings: ReportRequestSettings
  ): Promise<unknown>
  /** Runs a batch of one or more objects; every verb goes through this one point. */
  execute(session: SessionClaims, batch: Batch): Promise<unknown>
}

export function createAgentCore(options: AgentCoreOptions): AgentCore {
  const { runtime } = options
  // Дозволи беруться тут, а не на виклик: шляху запису повз запобіжник на
  // об'єкті каталогу немає.
  const rightsWrite = options.permissions?.rightsWrite === true
  function describe(): AgentCatalogSummary
  function describe(object: MetadataRef): AgentObjectDescription
  function describe(target: { register: MetadataRef }): AgentRegisterDescription
  function describe(target: { report: MetadataRef }): AgentReportDescription
  function describe(
    target?: MetadataRef | { register: MetadataRef } | { report: MetadataRef }
  ):
    | AgentCatalogSummary
    | AgentObjectDescription
    | AgentRegisterDescription
    | AgentReportDescription {
    const { catalog } = runtime
    const registers = catalog.registers ?? []
    if (target === undefined)
      return {
        objects: agentObjects(catalog).map(summarizeObject),
        registers: registers.map(summarizeRegister),
        reports: (catalog.reports ?? []).map(summarizeReport),
      }
    if ("report" in target)
      return describeReport(catalog, reportOf(catalog, target.report))
    if ("register" in target) {
      const { register } = target
      const found = registers.find(
        (r) => r.kind === register.kind && r.name === register.name
      )
      if (found === undefined) throw new AgentUnknownObject(register)
      return describeRegister(catalog, found)
    }
    const found = agentObjects(catalog).find(
      (o) => o.kind === target.kind && o.name === target.name
    )
    if (found === undefined) throw new AgentUnknownObject(target)
    return describeObject(catalog, found)
  }
  return {
    describe,
    async report(session, report, settings) {
      const { id } = reportOf(runtime.catalog, report)
      return toJson(await runtime.report(session, { report: id, settings }))
    },
    async read(session, query) {
      if (namesClosed(runtime.catalog, query)) throw unknownObjectFailure()
      const result: ReadResult = await runtime.read(session, query)
      return toJson(result)
    },
    async execute(session, batch) {
      const refusal = agentWriteRefusal(runtime.catalog, batch, {
        rightsWrite,
      })
      if (refusal !== undefined) throw new AgentWriteRefused(refusal.object)
      // Після запобіжника: він судить дію раніше за каталог, тож на невідоме
      // ім'я відповідає сам, і закритий об'єкт мусить дістати те саме.
      const closed = Array.isArray(batch)
        ? batch.findIndex((op) => namesClosed(runtime.catalog, op))
        : -1
      if (closed !== -1) throw unknownObjectFailure(closed)
      const result: CommandResult = await runtime.run(session, batch)
      // `run` повернув значення: запис стоїть, тож виняток далі — `applied`
      // (спека журналу «Сервер» §5.3), інакше агент повторив би пакет і дав
      // другий корінь. Текст винятку не йде: він може нести значення даних.
      try {
        return toJson(result)
      } catch {
        throw new CommandFailure({ code: "command.internal", fate: "applied" })
      }
    },
  }
}
