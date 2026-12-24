import {
  CommandFailure,
  type Batch,
  type CommandResult,
  type RuntimeCatalog,
  type MetadataRef,
  type ServerReadQuery,
  type ReadResult,
  type SessionClaims,
} from "simetra/model"
import {
  describeObject,
  describeRegister,
  summarizeObject,
  summarizeRegister,
  type AgentObjectDescription,
  type AgentObjectSummary,
  type AgentRegisterDescription,
  type AgentRegisterSummary,
} from "./describe"
import { toJson } from "./json"
import { AgentWriteRefused, agentWriteRefusal } from "./write-refusal"

/** A named object or register is not in the runtime catalog (`catalog.unknown-object`). */
export class AgentUnknownObject extends Error {
  readonly object: MetadataRef

  constructor(object: MetadataRef) {
    super("catalog.unknown-object")
    this.name = "AgentUnknownObject"
    this.object = object
  }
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
}

export interface AgentCoreOptions {
  runtime: AgentRuntime
  permissions?: AgentCorePermissions
}

/** The whole catalog in short: what `describe` answers without a name. */
export interface AgentCatalogSummary {
  objects: AgentObjectSummary[]
  registers: AgentRegisterSummary[]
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
   * Without a name: every object and register of the catalog; with an object:
   * its description; with `{ register }`, the key of a register read: the
   * description of that register.
   */
  describe(): AgentCatalogSummary
  describe(object: MetadataRef): AgentObjectDescription
  describe(target: { register: MetadataRef }): AgentRegisterDescription
  /** Reads an object or a register source under the user's rights. */
  read(session: SessionClaims, query: ServerReadQuery): Promise<unknown>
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
  function describe(
    target?: MetadataRef | { register: MetadataRef }
  ): AgentCatalogSummary | AgentObjectDescription | AgentRegisterDescription {
    const { catalog } = runtime
    const registers = catalog.registers ?? []
    if (target === undefined)
      return {
        objects: catalog.objects.map(summarizeObject),
        registers: registers.map(summarizeRegister),
      }
    if ("register" in target) {
      const { register } = target
      const found = registers.find(
        (r) => r.kind === register.kind && r.name === register.name
      )
      if (found === undefined) throw new AgentUnknownObject(register)
      return describeRegister(catalog, found)
    }
    const found = catalog.objects.find(
      (o) => o.kind === target.kind && o.name === target.name
    )
    if (found === undefined) throw new AgentUnknownObject(target)
    return describeObject(catalog, found)
  }
  return {
    describe,
    async read(session, query) {
      const result: ReadResult = await runtime.read(session, query)
      return toJson(result)
    },
    async execute(session, batch) {
      const refusal = agentWriteRefusal(runtime.catalog, batch, {
        rightsWrite,
      })
      if (refusal !== undefined) throw new AgentWriteRefused(refusal.object)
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
