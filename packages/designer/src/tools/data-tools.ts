import {
  buildRuntimeCatalog,
  compile,
  diagnostic,
  type CompiledModel,
  type Diagnostic,
} from "simetra/compiler"
import {
  ACT_REFUSED_ACTIONS,
  MARK_TARGETS_MAX,
  OBJECT_OPERATIONS,
  batchSchema,
  expectedRefusalOf,
  isActRefused,
  readQuerySchema,
  type ActRefusedAction,
  type Batch,
  type Change,
  type CommandError,
  type MetadataRef,
  type ReadCount,
  type RunOperationResult,
  type RuntimeCatalog,
  type SessionClaims,
  type DiagnosticSink,
  CommandFailure,
} from "simetra/model"
import {
  createAgentCore,
  createCommandRuntime,
  toJson,
  type CommandRuntime,
} from "simetra/server"
import { z } from "zod"
import { DataFailure, withData } from "../io/data"
import { readMetadataDir } from "../io/metadata-dir"
import { OBJECT_MODULE, dataPolicyRefusal } from "./data-policy"
import {
  defineTool,
  type DataResource,
  type RunOutcome,
  type ToolContext,
} from "./types"

/** Рядок результату для JSON: `bigint` — десятковим рядком, бо JSON не має `bigint`. */
export type JsonRow = Record<string, unknown>

export interface JsonCommandResult {
  /** By operation position, as in `CommandResult`. */
  operations: RunOperationResult<JsonRow>[]
  changes: Change[]
  /** Row version epoch read in the command transaction; `null` — the database has no epoch. */
  epoch: string | null
}

/**
 * A read result for JSON: rows with `bigint` as decimal strings, a count or
 * groups.
 */
export type JsonReadResult =
  | {
      rows: JsonRow[]
      included?: Record<string, JsonRow[]>
      ownerVersion?: number
    }
  | ReadCount
  | {
      groups: {
        key: JsonRow
        count: number
        sum?: Record<string, string | null>
      }[]
    }

/**
 * Помилка інструмента даних: код T3 і `requestId` виклику — той самий, що в
 * подіях stderr, тож агент і розробник зводять відповідь із журналом.
 */
export interface DataError {
  error: CommandError
  requestId: string
}
export type DataReadData = JsonReadResult | DataError
export type DataCommandData = { result: JsonCommandResult } | DataError

/**
 * Зведення результату даних для тексту MCP і CLI: кількість рядків, груп чи змін
 * або код помилки T3 з причиною — повні дані йдуть у структурований вивід.
 */
export function summarizeData(
  name: string,
  data: DataReadData | DataCommandData
): string {
  if ("error" in data && data.error.reason === OBJECT_MODULE) {
    const { object } = data.error
    const where = object === undefined ? "" : ` ${object.kind}.${object.name}`
    return (
      `${name}: ${data.error.code}: ${OBJECT_MODULE}: the object${where} has a module. ` +
      `${name} loads no modules, so its hooks would not run; markDeletion also writes the subordinate catalogs. ` +
      "Run the command through the application."
    )
  }
  if ("error" in data)
    return `${name}: ${data.error.code}${data.error.reason === undefined ? "" : `: ${data.error.reason}`}`
  const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`
  if ("count" in data)
    return `${name}: ${data.capped === true ? "over " : ""}${count(data.count, "row")} counted`
  if ("rows" in data) return `${name}: ${count(data.rows.length, "row")}`
  if ("groups" in data) return `${name}: ${count(data.groups.length, "group")}`
  // Id нового рядка людина бачить у тексті: його могли згенерувати designer
  // чи T3 (корінь скоупу), і без нього наступна команда над рядком неможлива.
  const created = data.result.changes
    .filter((c) => c.operation === "create")
    .map((c) => `created ${c.object.kind} ${c.object.name} ${c.id}`)
  // Запис регістра змін не дає: «0 changes» прочитали б як невдачу. Інших
  // операцій без рядка цей інструмент не виконує.
  const writes = data.result.operations.filter((o) => o.row === null).length
  return [
    [
      `${name}: ${count(data.result.changes.length, "change")}`,
      ...(writes === 0 ? [] : [count(writes, "register write")]),
    ].join(", "),
    ...created,
  ].join("\n")
}

/**
 * `id` для `create` без нього (спека designer §3.2): ключ рядка — UUID, і викликач не
 * мусить його вигадувати. Корінь виду скоупу лишається без `id`: його генерує
 * T3 і відмовляє на переданий; невідомий об'єкт відхилить T3.
 */
export function withCreateIds(
  catalog: RuntimeCatalog,
  batch: Batch,
  newId: () => string = () => crypto.randomUUID()
): Batch {
  return batch.map((op) => {
    if (op.action !== "create" || op.id !== undefined) return op
    const object = catalog.objects.find(
      (o) => o.kind === op.object.kind && o.name === op.object.name
    )
    if (object === undefined || object.operations?.create?.root !== undefined)
      return op
    return { ...op, id: newId() }
  })
}

/** Скоуп, членом якого є користувач: вид за id і значення скоупу. */
export interface MyScope {
  scopeKind: string
  scope: string
}

/**
 * Скоуп для `create` скоупленого об'єкта без нього (спека designer §3.2): єдиний скоуп
 * цього виду, де користувач — учасник; інакше вибір неоднозначний, і
 * designer відмовляє діагностикою, а не підставляє навмання. Скоупи
 * читаються лише тоді, коли хоч одній операції скоупу бракує.
 */
export async function withCreateScopes(
  model: CompiledModel,
  catalog: RuntimeCatalog,
  batch: Batch,
  myScopes: () => Promise<readonly MyScope[]>
): Promise<{ operations: Batch } | { diagnostic: Diagnostic }> {
  let scopes: readonly MyScope[] | undefined
  const operations: Batch = []
  for (const [index, op] of batch.entries()) {
    const object =
      op.action === "create"
        ? catalog.objects.find(
            (o) => o.kind === op.object.kind && o.name === op.object.name
          )
        : undefined
    const attribute = object?.attributes.find(
      (a) => a.column === object.scopeColumn
    )
    // Скоуп, який вставка не приймає, підставлений зламав би робочий create.
    if (
      op.action !== "create" ||
      object?.scopeKindId === undefined ||
      attribute?.insert !== true ||
      Object.hasOwn(op.values ?? {}, attribute.name)
    ) {
      operations.push(op)
      continue
    }
    scopes ??= await myScopes()
    const mine = [
      ...new Set(
        scopes
          .filter((s) => s.scopeKind === object.scopeKindId)
          .map((s) => s.scope)
      ),
    ]
    if (mine.length !== 1) {
      const kind = model.scopeKinds.find((k) => k.id === object.scopeKindId)
      return {
        diagnostic: diagnostic(
          "data.scope-unspecified",
          "",
          `/operations/${index}/values`,
          {
            object: `${op.object.kind} ${op.object.name}`,
            scopeKind: kind?.name ?? object.scopeKindId,
            attribute: attribute.name,
            scopes: mine.length,
          }
        ),
      }
    }
    operations.push({
      ...op,
      values: { ...op.values, [attribute.name]: mine[0] },
    })
  }
  return { operations }
}

/**
 * Скоупи користувача сесії зі знімка прав (`members`). Проєкт без функцій
 * прав знімка не має (`command.invalid`) — тоді скоупів немає, і рішення
 * лишається за діагностикою, а не за помилкою рантайму.
 */
async function membersOf(
  runtime: CommandRuntime,
  session: SessionClaims
): Promise<MyScope[]> {
  try {
    return (await runtime.rightsSnapshot(session)).snapshot.members
  } catch (error) {
    if (
      error instanceof CommandFailure &&
      error.error.code === "command.invalid"
    )
      return []
    throw error
  }
}

/**
 * Приймач журналу рантайму designer (спека журналу «Сервер» §5.4): stderr
 * MCP-сервера йде в журнали клієнта, stdout — канал протоколу, туди нічого.
 * Рядок JSON на подію — усі її поля (лише ідентифікатори); з причини для
 * оператора — лише `name` і `message` винятку хука чи внутрішнього винятку
 * оболонки: текст помилки бази й `detail`, де Postgres цитує значення, сюди не
 * йдуть, хіба що запуск з `--full-database-errors` (причина
 * `runtime.database-error` цілком).
 */
export function createRuntimeDiagnostics(
  options: { fullDatabaseErrors?: boolean } = {}
): DiagnosticSink {
  return (records) => {
    for (const { event, cause } of records) {
      const hook =
        (event.name === "runtime.hook-error" ||
          event.name === "runtime.internal-error") &&
        cause?.kind === "exception"
          ? { cause: { name: cause.name, message: cause.message } }
          : {}
      // Лише `--full-database-errors` і лише причина збою бази: `detail`
      // Postgres цитує значення рядка, тож за замовчуванням її тут немає.
      // У результат інструмента причина не йде ніколи — лише в stderr.
      const full =
        options.fullDatabaseErrors === true &&
        event.name === "runtime.database-error" &&
        cause?.kind === "database"
          ? { cause }
          : {}
      // `JSON.stringify` екранує перенос рядка в ідентифікаторі: подія — один рядок.
      process.stderr.write(
        `${JSON.stringify({ ...event, ...hook, ...full })}\n`
      )
    }
  }
}

function required(data: DataResource | undefined): DataResource {
  if (data === undefined)
    throw new Error("invoke passes the data resource to a data tool")
  return data
}

type Compiled =
  | { model: CompiledModel; diagnostics: Diagnostic[] }
  | { failed: RunOutcome<never, "read"> }

/**
 * Попередження компіляції, що стосуються об'єктів операції, і жодних
 * чужих: успішна модель може нести попередження про інші об'єкти проєкту, а
 * агентові по даних одного об'єкта вони лише шум. Об'єкт знаходиться за
 * файлом діагностики; невідомий об'єкт (його відхилить схема T3) нічого не
 * додає.
 */
export function warningsFor(
  model: CompiledModel,
  diagnostics: readonly Diagnostic[],
  objects: readonly MetadataRef[]
): Diagnostic[] {
  const files = new Set(
    model.objects
      .filter((x) =>
        objects.some((o) => o.kind === x.kind && o.name === x.name)
      )
      .map((x) => x.file)
  )
  return diagnostics.filter(
    (d) => d.severity === "warning" && files.has(d.file)
  )
}

/**
 * Компіляція на кожен виклик (`docs/architecture/designer.md` «Один каталог,
 * кілька режимів»): зміна теки між викликами дає нову модель, і рантайм судить
 * сумісність її каталогу із застосованим — кешу, який треба інвалідувати,
 * немає.
 */
async function compileDir(dir: string): Promise<Compiled> {
  const compiled = await compile(await readMetadataDir(dir))
  if (compiled.model === undefined)
    return {
      failed: { ok: false, changes: [], diagnostics: compiled.diagnostics },
    }
  return { model: compiled.model, diagnostics: compiled.diagnostics }
}

/**
 * Рантайм на виклик: пул ролі входу, суд сумісності каталогу, дія й закриття
 * пулу (`withData`). `CommandFailure` — відповідь T3, тож дані результату, а не
 * збій; збій бази — `database.failed` лише з адресою й кодом.
 */
async function onRuntime<D>(
  tool: string,
  ctx: ToolContext,
  model: CompiledModel,
  warnings: Diagnostic[],
  requestId: string,
  act: (runtime: CommandRuntime, session: SessionClaims) => Promise<D>
): Promise<RunOutcome<D | DataError, "read">> {
  try {
    const ran = await withData(required(ctx.data), async (s) => {
      try {
        // Відмова старту (`command.model-mismatch`) несе той самий
        // `requestId`, що й події виклику `start`: його контекст — `startRequest`.
        const runtime = await createCommandRuntime({
          database: s.database,
          catalog: buildRuntimeCatalog(model),
          // Модулі — код застосунку, designer його не вантажить.
          objectModules: "none",
          diagnostics: createRuntimeDiagnostics({
            fullDatabaseErrors: ctx.fullDatabaseErrors === true,
          }),
          startRequest: { requestId },
        })
        return {
          ok: true,
          data: await act(runtime.withRequest({ requestId }), s.session),
        }
      } catch (error) {
        if (error instanceof CommandFailure)
          return { ok: false, data: { error: error.error, requestId } }
        throw error
      }
    })
    return { ok: ran.ok, changes: [], diagnostics: warnings, data: ran.data }
  } catch (error) {
    if (error instanceof DataFailure)
      return {
        ok: false,
        changes: [],
        diagnostics: [
          diagnostic("database.failed", "", "", { tool, ...error.params }),
        ],
      }
    throw error
  }
}

export const dataReadTool = defineTool({
  name: "data-read",
  description:
    "Reads data under RLS as the user given by --as. The input schema describes every form of `query` and every register `source`; moments are ISO with a time zone. Groups cover the visible rows of all their tenants: for one tenant name the scope attribute in `where`, for a total per tenant in `groupBy`. Sums over 'movements' ignore the movement kind sign and `active`: for balances and turnovers use a virtual table. BigInt values come as decimal strings. A runtime error comes as data.error with a code.",
  input: z.strictObject({ query: readQuerySchema }),
  files: "read",
  database: "none",
  data: "read",
  destructive: false,
  async run(ctx, input): Promise<RunOutcome<DataReadData, "read">> {
    const requestId = crypto.randomUUID()
    const compiled = await compileDir(ctx.dir)
    if ("failed" in compiled) return compiled.failed
    return onRuntime(
      "data-read",
      ctx,
      compiled.model,
      warningsFor(compiled.model, compiled.diagnostics, [
        "register" in input.query ? input.query.register : input.query.object,
      ]),
      requestId,
      async (rt, session) =>
        (await createAgentCore({ runtime: rt }).read(
          session,
          input.query
        )) as JsonReadResult
    )
  },
  present: {
    structure: (data) => toJson(data) as Record<string, unknown>,
    // Попередження про об'єкти операції — після зведення, як звіт інших
    // інструментів
    text: (data, v) =>
      data === undefined
        ? undefined
        : [
            summarizeData("data-read", data),
            ...(v.diagnostics.length > 0 ? [v.report] : []),
          ].join("\n"),
  },
})

/**
 * The refusal of `data-command` for every action an agent never runs
 * (`ACT_REFUSED_ACTIONS`).
 */
// `Record` за типом набору T0: нова дія там без тексту відмови тут не
// збирається, тож мовчки пройти через designer вона не може.
// Секрет запрошення й ключ принципала лягли б у результат, який читає модель
// (спека запрошень §4, крок 2; спека ключів §5.3); провізія — запис прав, який
// вмикає права принципала (спека принципалів §5.2, Р-ПМ1-10).
const PRINCIPAL_KEY_REFUSAL =
  "data-command never runs issuePrincipalKey or revokePrincipalKey: a principal key would reach the model. Manage principal keys in the application."
const DATA_COMMAND_REFUSALS: Readonly<Record<ActRefusedAction, string>> = {
  issueInvitation:
    "data-command never runs issueInvitation: the secret would reach the model. Issue invitations in the application.",
  provisionPrincipal:
    "data-command never runs provisionPrincipal: a service user enables rights. Provision service users in the application.",
  issuePrincipalKey: PRINCIPAL_KEY_REFUSAL,
  revokePrincipalKey: PRINCIPAL_KEY_REFUSAL,
}

// Перелік опису — з T0: нова операція з'являється в ньому сама.
const COMMAND_ACTIONS = OBJECT_OPERATIONS.filter(
  (action) => !isActRefused(action)
)

export const dataCommandTool = defineTool({
  name: "data-command",
  description: `Change application data of the development database as the user given by --as, with that user's rights: a batch of operations in one transaction, in the order given; the actions are ${COMMAND_ACTIONS.join(", ")}. The input schema says when expectedVersion may be omitted. markDeletion applies to every subordinate row too (children in the hierarchy, rows it owns): \`changes\` lists them, and one refused row refuses the call; one call marks at most ${MARK_TARGETS_MAX} subordinate rows, all operations together; on reason subordinates-too-many mark in parts, one call per part, from the bottom up. Unmarking is not a full undo: it does not restore publication and also clears marks set separately on subordinate rows. A create without id gets a fresh one; without its scope it takes the user's only scope of that kind. A tabular section array in update replaces the section: every existing row must be in the array or in deleteIds. Rights catalogs and create of a scope root whose creator gets a role need --allow-rights-write; objects with a module are refused (run the command through the application), for such a root also when its membership catalog has one, for markDeletion also when a subordinate catalog has one. BigInt values may be passed as decimal strings. Each result row has the shape of a read card: the tabular sections the operation wrote come under tabularSections. A runtime error comes as data.error with a code.`,
  input: z
    .strictObject({ operations: batchSchema })
    // Правило агента: `merge` і `replace` кажуть, що бачив автор. Сама
    // `batchSchema` його не має: код застосунку пише й без `expected`.
    .superRefine(({ operations }, ctx) => {
      operations.forEach((op, i) => {
        const refusal =
          op.action === "write" ? expectedRefusalOf(op) : undefined
        if (refusal !== undefined)
          ctx.addIssue({
            code: "custom",
            path: ["operations", i, "expected"],
            message: refusal.message,
          })
      })
    }),
  files: "read",
  database: "none",
  data: "write",
  destructive: false,
  async run(ctx, input): Promise<RunOutcome<DataCommandData, "read">> {
    // До перевірки політики: її відмова теж несе `requestId`.
    const requestId = crypto.randomUUID()
    // Дії, яких агент не виконує (`ACT_REFUSED_ACTIONS`), тут відмовлені за
    // будь-яких прапорців і до компіляції й з'єднання. Перевірка йде за
    // порядком набору, тож відмова пакета з кількома такими діями не залежить
    // від їхнього порядку в пакеті.
    const refused = ACT_REFUSED_ACTIONS.find((action) =>
      input.operations.some((op) => op.action === action)
    )
    if (refused !== undefined)
      return {
        ok: false,
        changes: [],
        diagnostics: [],
        refusal: DATA_COMMAND_REFUSALS[refused],
      }
    const compiled = await compileDir(ctx.dir)
    if ("failed" in compiled) return compiled.failed
    const { model } = compiled
    const warnings = warningsFor(
      model,
      compiled.diagnostics,
      input.operations.map((op) => op.object)
    )
    const catalog = buildRuntimeCatalog(model)
    const operations = withCreateIds(catalog, input.operations)
    // Політика — до з'єднання: база не бачить пакета, якому відмовлено
    const rightsWrite = ctx.allowRightsWrite === true
    const refusal = dataPolicyRefusal(model, catalog, operations, {
      rightsWrite,
    })
    if (refusal?.kind === "command")
      return {
        ok: false,
        changes: [],
        diagnostics: [],
        data: { error: refusal.error, requestId },
      }
    if (refusal !== undefined)
      return {
        ok: false,
        changes: [],
        diagnostics: [],
        refusalReason: "rights-write-disabled",
      }
    const ran = await onRuntime(
      "data-command",
      ctx,
      model,
      warnings,
      requestId,
      async (rt, session) => {
        const scoped = await withCreateScopes(model, catalog, operations, () =>
          membersOf(rt, session)
        )
        if ("diagnostic" in scoped) return scoped
        const result = await createAgentCore({
          runtime: rt,
          permissions: { rightsWrite },
        }).execute(session, scoped.operations)
        return { result: result as JsonCommandResult }
      }
    )
    // Скоуп не вибрано — відмова входу, а не відповідь T3: діагностика, без
    // даних і без запису.
    if (ran.data !== undefined && "diagnostic" in ran.data)
      return {
        ok: false,
        changes: [],
        diagnostics: [...warnings, ran.data.diagnostic],
      }
    return ran as RunOutcome<DataCommandData, "read">
  },
  present: {
    structure: (data) => toJson(data) as Record<string, unknown>,
    // Попередження про об'єкти операції — після зведення, як звіт інших
    // інструментів
    text: (data, v) =>
      data === undefined
        ? undefined
        : [
            summarizeData("data-command", data),
            ...(v.diagnostics.length > 0 ? [v.report] : []),
          ].join("\n"),
  },
})
