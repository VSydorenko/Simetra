import {
  batchSchema,
  CommandFailure,
  expectedRefusalOf,
  MARK_TARGETS_MAX,
  metadataRefSchema,
  readQuerySchema,
  reportRequestSettingsSchema,
  thrownFate,
  type Batch,
  type MetadataRef,
  type Operation,
  type ReadQuery,
  type ReportRequestSettings,
  type RunOperationResult,
  type RuntimeCatalog,
  type SessionClaims,
} from "simetra/model"
import { z } from "zod"
import { AgentUnknownObject, type AgentCore } from "./core"
import {
  REPORT_TIMEOUT_HINT,
  agentError,
  failureError,
  type AgentToolError,
} from "./errors"
import {
  renderResult,
  type AgentToolResult,
  type AgentToolSuccess,
} from "./result"
import { actionsOf, batchVerb, operationVerb, type AgentVerb } from "./verbs"
import { AgentWriteRefused } from "./write-refusal"

/** The default size limit of a result text: 20 000 tokens at about 2.2 characters. */
export const DEFAULT_MAX_RESULT_CHARS = 44_000

/** MCP tool annotations; every one is explicit, the MCP defaults are unsafe. */
export interface AgentToolAnnotations {
  readOnlyHint: boolean
  destructiveHint: boolean
  idempotentHint: boolean
  openWorldHint: false
}

/** A tool of the catalog: what an adapter lists in `tools/list`. */
export interface AgentTool {
  /** Matches `^[a-z][a-z0-9_]{0,47}$`. */
  name: string
  title: string
  /** At most 4096 characters. */
  description: string
  /** The input schema; the adapter derives the JSON Schema from it. */
  input: z.ZodType
  annotations: AgentToolAnnotations
}

const READ_ONLY: AgentToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
}

// `write` теж `destructiveHint: true`: зміна перезаписує значення й табличні
// частини, а MCP вважає неруйнівним лише суто додавальний запис.
const WRITES: AgentToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
}

const REMOVE_ACTIONS = actionsOf("remove")
const oneOf = (actions: readonly string[]) =>
  actions.map((action) => `'${action}'`).join(" | ")

/** Операція словами відмови: режим `write` вирішує інструмент, тож названий. */
const spelled = (op: Operation): string =>
  op.action === "write" ? `"write" with mode "${op.mode}"` : `"${op.action}"`

// Уточнення — на вхідній схемі, тож `path` помилки веде до дії, яка не
// пасує: пакет вужчий за ядро, де пакети кількох об'єктів лишаються для
// designer. Інструмент обирає весь пакет, і текст відмови каже слати його
// цілим: розбитий на два виклики, він уже не одна транзакція.
function narrowedBatch(verb: AgentVerb) {
  return z
    .strictObject({ operations: batchSchema })
    .superRefine((value, ctx) => {
      // Порожній пакет: `min(1)` у `batchSchema` не зупиняє розбір, тож
      // уточнення бачить `[]`; шлях помилки вже в цьому питанні.
      const first = value.operations[0]?.object
      if (first === undefined) return
      value.operations.forEach((op, i) => {
        if (op.object.kind !== first.kind || op.object.name !== first.name)
          ctx.addIssue({
            code: "custom",
            path: ["operations", i, "object"],
            message: `A batch changes one object or one register; expected ${first.kind}.${first.name}`,
          })
        if (verb === "write" && operationVerb(op) === "remove")
          ctx.addIssue({
            code: "custom",
            path: ["operations", i, "action"],
            message: `The write tool does not run ${spelled(op)}. One such action makes the batch a remove batch: send the whole batch to the remove tool, do not split it`,
          })
        const refusal =
          op.action === "write" ? expectedRefusalOf(op) : undefined
        if (refusal !== undefined)
          ctx.addIssue({
            code: "custom",
            path: ["operations", i, "expected"],
            message: refusal.message,
          })
      })
      if (verb === "remove" && batchVerb(value.operations) === "write")
        ctx.addIssue({
          code: "custom",
          path: ["operations", 0, "action"],
          message: `The batch marks or deletes nothing. The remove tool needs at least one ${REMOVE_ACTIONS.join(" or ")}, or a write of a register with mode "replace": send the whole batch to the write tool`,
        })
    })
}

const writeInput = narrowedBatch("write")
const removeInput = narrowedBatch("remove")

export const AGENT_TOOLS: readonly AgentTool[] = [
  {
    name: "describe",
    title: "Describe objects, registers and reports",
    description:
      "List the objects, registers and reports of the application, or describe one of them. Without arguments it returns `objects` with their title, description, tools (verbs) and runtime operations, then `registers` (tools and operations only where records can be written) and `reports`; a long list is cut with `truncated` and `continuation.offset`, pass it as `offset` to get the next entries. With `object` ({ kind, name }) it returns that object's attributes (id, name, type, required, requiredOnPost, requiredForItem, maxLength, precision, scale, maxBytes, number bounds, autonumber, autotime (a date that also takes a day `YYYY-MM-DD`: the system gives the time; omit it on create for now), enum values, Ref target and its `choice`), its `search` fields and mode, the rule of `folders` when it has them, tabular sections, tools and operations. With `register` ({ kind, name }) it returns its `periodicity`, its fields with the role (dimension, resource, attribute) and the limits an attribute of an object has, and its `sources`: the value of `source` for read, the `parameters` that go into it, the columns a query may name and the key. A register you can write also has `write`: `scope`, the attribute that `filter` must always name (its `ref` is the object to read the value from), the record `key`, the names in it that take no empty value (`required`) and the form of `period`. With `report` ({ kind, name }) it returns its fields, measures and variants with the `id` of each (fields include `period`, with its `steps`, and, when the report can name documents, `recorder`): the `report` tool takes these ids in `rows` and `cols`, in `order` and in filters, by a field or by a measure, of the report, of a part or of a field in its tree, and `settings` of a variant is ready to send. `roots` and `path` say how to name a field that is not declared: a path through references. Call it first to learn the names and types that the other tools need. It does not judge access rights: the database does when you read or change data.",
    input: z
      .strictObject({
        object: metadataRefSchema.optional(),
        register: metadataRefSchema.optional(),
        report: metadataRefSchema.optional(),
        offset: z.int().min(0).optional(),
      })
      .superRefine((value, ctx) => {
        const named = (["object", "register", "report"] as const).filter(
          (key) => value[key] !== undefined
        )
        if (named.length > 1)
          ctx.addIssue({
            code: "custom",
            path: [named[1]!],
            message:
              "One call describes one object, register or report; send them in separate calls",
          })
        if (value.offset !== undefined && named.length > 0)
          ctx.addIssue({
            code: "custom",
            path: ["offset"],
            message:
              "offset continues the list of objects, registers and reports; remove it, or remove the name to get the list",
          })
      }),
    annotations: READ_ONLY,
  },
  {
    name: "read",
    title: "Read data",
    description:
      "Read data under the current user's rights. The input schema describes every form of `query` and every register `source`; moments are ISO with a time zone. Groups cover the visible rows of all your tenants: for one tenant name the scope attribute in `where`, for a total per tenant in `groupBy`. Sums over 'movements' ignore the movement kind sign and `active`: for balances and turnovers use a virtual table. A page over the size limit is cut from the end: the result has `truncated: true` and `continuation.offset` to pass as `offset` of the next call. Use describe first to learn the names of objects, registers, their attributes and sources.",
    input: z.strictObject({ query: readQuerySchema }),
    annotations: READ_ONLY,
  },
  {
    name: "report",
    title: "Form a report",
    description:
      'Form a declared report under the current user\'s rights: totals of registers for a period, on every level of groups. Call describe with this `report` first: it lists the `id` of its fields, measures and variants. `settings` is the `settings` of a variant, as it is or changed: another `period`, `parts` (one table each: a tree of fields in `rows` and, across them, in `cols`; a field is `{ field, step?, with?, rows?, order?, filters? }`, where `rows` are the fields inside it, one beside another, in `cols` too; `with: [{ field }]` puts more fields in the same row, one row for every set of their values and none for `field` alone ("Product, Unit"): `period` has no other field in its row, `recorder` stands only as `field`, and an `order` may name any field of the row; `rows: []` of a part gives the total alone; own `measures` and `order` of a part stand instead of the shared ones, own `filters` are added; `order` of a field stands instead of that of the part for the rows of this field alone, and its `filters` narrow its rows and all inside it, while the rows above still count everything), `measures`, `filters` or `order`, all by `id`. A field may also be a path through references, `<dimension id>/<attribute id>/…`: `roots` and `path` of describe say how to build it. A field with `computed` in describe is counted by the code of the application, in a limited number of fields and objects: its `rule` says which. A filter by a reference needs the `id` of the target row: find it with read. A member of `filters` names either fields or measures, never both. One by measures works on the counted rows: a row stays when the condition holds over the total of the row (a number is text, `missing` never passes) or when a row under it stays; totals and columns still cover all the data. In `filters` of a field it drops the rows of that field with all under them; a field of `cols` takes no measure in `filters` or `order`. A group by `period` also takes `step`, one of its `steps`: `{ field, step }`; a group by `recorder` splits by document. A filter on `recorder` takes `{ type: "Document.<name>", id }`; with opening or closing balances it must be one `eq`, not under `or` or `not`, of the report or of a part, never of a field. Each of `parts` in the answer has `columns` and `rows`: the first row is the grand total; `node` of a row is the place of its field in the tree (`[0, 1]` is the second field inside the first one) and `key` its values from the root to that field: for every field on the way the value of `field`, then one of each of its `with`. A row is inside the nearest row above it with a shorter `node`; the length of `key` says nothing of the depth; `cells[i]` belongs to `columns[i]`; `node` and `path` of a column are the same by `cols`: a cell is where the row meets it, an empty `path` is the total of the row. A number is final text: do not add or round it. `hiddenRef` in a key is a row the user may not see; its numbers are right. `noAccess` in a key is the same for a field that takes an attribute of such a row: the value is not told, all such rows are one group, and no filter selects or excludes it by this field; `empty` is another group. `missing` instead of a value: undefined is a division by zero, notApplicable means the measure has no sense on this level: group by its `onlyBy` fields or filter them to one value. none is a row and a column with no movements and a balance of zero. A row shows a balance only when the rows below add up to it: with groups by other fields below (in `rows` or `cols`), a `recorder` row has none, nor a `period` row under a filter by one document (read the lower rows). It is notApplicable too when the filtered document has no movements in the period. A day without a row had no movements, or they came to zero; its balance is the one of the row before it. `applied` tells the period and the scopes the numbers cover. The answer is never cut: when it is too large, the `path` of the refusal says what: narrow the period, take a longer `step`, add a filter by a field (one by a measure does not help), remove a group or a measure.',
    input: z.strictObject({
      report: metadataRefSchema,
      settings: reportRequestSettingsSchema,
    }),
    annotations: READ_ONLY,
  },
  {
    name: "write",
    title: "Create or update rows or records",
    description: `Create, change, publish and post rows of ONE object, or write records of ONE register, in one transaction. \`operations\` is a non-empty list of { action: ${oneOf(actionsOf("write"))}, object, ... }; the input schema says when \`expectedVersion\` may be omitted. An update replaces the values and tabular sections it names; a marked row cannot be published; post makes the register movements of a document, unpost removes them. An update of a posted document posts it again itself and needs the rights to unpost and to post: do not add post. A 'write' of register records takes mode 'merge' or 'keepExisting' here; 'replace' deletes records, so it goes to the remove tool. A dimension (\`update: false\` in describe) and the period are the record key: change one by two operations in one remove batch, 'replace' of the old key with empty \`records\`, then a write of the new one. A batch that also marks or deletes goes whole to the remove tool. If another user changed the row or the records, the call fails with command.conflict: read again and resend. The result lists the written rows and changes (a register write has neither); when it is too large the rows are cut to key and version and \`truncated\` is true, but the change is done. Do not repeat a write because of \`truncated\`.`,
    input: writeInput,
    annotations: WRITES,
  },
  {
    name: "remove",
    title: "Mark or delete rows or records",
    description: `Mark rows of ONE object for deletion, unmark or delete them, or delete records of ONE register, in one transaction. \`operations\` is a non-empty list with at least one { action: ${oneOf(REMOVE_ACTIONS)}, object, id, ... } or one 'write' of a register with mode 'replace': it deletes the records under \`filter\` that \`records\` does not name, so name the whole key to delete one record. The actions of the write tool may stand in the same batch, sent whole in one call. Marking a posted document also unposts it and needs the right to unpost; unmarking does not post it again. The input schema says when \`expectedVersion\` may be omitted. markDeletion takes \`mark: true | false\` and applies to every subordinate row too (children in the hierarchy, rows it owns): \`changes\` lists them, and one refused row refuses the call. Reason \`subordinate\`: the user may not mark one of them, or its hook was refused a right. Reason \`subordinates-too-many\`: one call marks at most ${MARK_TARGETS_MAX} subordinate rows, all operations together (changes made by application hooks may lower that); mark in parts, one call per part, from the bottom up. Prefer markDeletion to delete: unmarking brings the rows back, though it does not restore publication and also clears marks set separately on subordinate rows. A row or a record changed by another user fails with command.conflict: read again and resend. When the result is too large the rows are cut to key and version and \`truncated\` is true, but the change is done. Do not repeat a remove because of \`truncated\`.`,
    input: removeInput,
    annotations: WRITES,
  },
]

/**
 * Whether a tool of the catalog writes (`write`, `remove`): its errors carry
 * `fate`; the error of a read-only or an unknown tool has none.
 */
export function isWriteTool(name: string): boolean {
  return (
    AGENT_TOOLS.find((t) => t.name === name)?.annotations.readOnlyHint === false
  )
}

const tooLarge = (what: string): AgentToolError =>
  agentError(
    "catalog.result-too-large",
    `The ${what} does not fit the size limit of one answer`
  )

/** The name of the read form, for the too-large message. */
function readForm(query: ReadQuery): string {
  if ("owner" in query) return "tabular section lines of one owner"
  if ("id" in query) return "card"
  return "result"
}

/** The largest `n` in `[min, max]` for which `fits(n)`, or `undefined`. */
function largest(
  min: number,
  max: number,
  fits: (n: number) => boolean
): number | undefined {
  let lo = min
  let hi = max
  let found: number | undefined
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (fits(mid)) {
      found = mid
      lo = mid + 1
    } else hi = mid - 1
  }
  return found
}

interface ReadRowsJson {
  rows?: Record<string, unknown>[]
  included?: Record<string, Record<string, unknown>[]>
  [key: string]: unknown
}

// Рядки `included` лишаються лише для лишених рядків сторінки: інакше агент
// бачив би цілі, на які не посилається жоден рядок результату.
function keepIncluded(
  catalog: RuntimeCatalog,
  data: ReadRowsJson,
  rows: Record<string, unknown>[],
  include: readonly string[]
): ReadRowsJson["included"] {
  if (data.included === undefined) return undefined
  const referenced = new Set<string>()
  for (const row of rows)
    for (const name of include)
      for (const value of [row[name]].flat())
        if (typeof value === "string") referenced.add(value)
  return Object.fromEntries(
    Object.entries(data.included).map(([key, list]) => {
      const object = catalog.objects.find((o) => `${o.kind}.${o.name}` === key)
      const keyName = object?.keyName
      return [
        key,
        list.filter(
          (row) => keyName !== undefined && referenced.has(String(row[keyName]))
        ),
      ]
    })
  )
}

function cutPage(
  catalog: RuntimeCatalog,
  query: Extract<ReadQuery, { limit: number }>,
  data: ReadRowsJson,
  fits: (r: AgentToolResult) => boolean
): AgentToolResult {
  const rows = data.rows ?? []
  const include = "include" in query ? (query.include ?? []) : []
  const offset = query.offset ?? 0
  const build = (n: number): AgentToolSuccess => {
    const kept = rows.slice(0, n)
    const included = keepIncluded(catalog, data, kept, include)
    return {
      state: "done",
      data: {
        ...data,
        rows: kept,
        ...(included === undefined ? {} : { included }),
      },
      truncated: true,
      continuation: { offset: offset + n },
      hint: "The page was cut to fit the size limit. Continue with continuation.offset as offset, or narrow the filter.",
    }
  }
  // Менше одного рядка не лишаємо: порожня сторінка з продовженням
  // зациклила б агента.
  const n = largest(1, rows.length - 1, (k) => fits(build(k)))
  return n === undefined ? tooLarge("row") : build(n)
}

interface CommandResultJson {
  operations: RunOperationResult[]
  changes: unknown[]
  epoch: string
  [key: string]: unknown
}

// Після успішного `run` запис закомічено: помилка тут змусила б агента
// повторити пакет (новий корінь, дублікати). Тому результат лише
// урізається; непередбачений виняток виклику стає помилкою з `applied`
// (`verify`), не повтором.
function cutCommandResult(
  catalog: RuntimeCatalog,
  object: MetadataRef,
  data: CommandResultJson,
  fits: (r: AgentToolResult) => boolean
): AgentToolSuccess {
  const entry = catalog.objects.find(
    (o) => o.kind === object.kind && o.name === object.name
  )
  const slim: CommandResultJson = {
    ...data,
    operations:
      entry === undefined
        ? data.operations
        : data.operations.map((item) => ({
            ...item,
            row:
              item.row === null
                ? null
                : {
                    [entry.keyName]: item.row[entry.keyName],
                    [entry.versionName]: item.row[entry.versionName],
                  },
          })),
  }
  const build = (n: number): AgentToolSuccess => ({
    state: "done",
    data: {
      ...slim,
      operations: slim.operations.slice(0, n),
      changes: slim.changes.slice(0, n),
    },
    truncated: true,
    hint: "The change is committed; the result was cut to fit the size limit. Do not repeat the call: read the rows to see them.",
  })
  const n = largest(
    0,
    Math.max(slim.operations.length, slim.changes.length),
    (k) => fits(build(k))
  )
  return build(n ?? 0)
}

/** The first issue of a failed parse as a catalog error. */
function invalidInput(error: z.ZodError, write: boolean): AgentToolError {
  const issue = error.issues[0]
  const path = issue?.path.join(".") ?? ""
  return agentError(
    "catalog.invalid-input",
    issue?.message ?? "Invalid input",
    {
      path,
      ...(write ? { fate: "not_applied" as const } : {}),
    }
  )
}

export interface AgentToolCallOptions {
  core: AgentCore
  catalog: () => RuntimeCatalog
  maxResultChars: number
}

/** The tool layer over the core: parse the input, narrow, call, shape the result. */
export function createToolCaller(
  options: AgentToolCallOptions
): (
  session: SessionClaims,
  name: string,
  input: unknown
) => Promise<AgentToolResult> {
  const { core, maxResultChars } = options
  const fits = (r: AgentToolResult) => renderResult(r).length <= maxResultChars

  async function run(
    session: SessionClaims,
    tool: AgentTool,
    input: unknown
  ): Promise<AgentToolResult> {
    const catalog = options.catalog()
    switch (tool.name) {
      case "describe": {
        const {
          object,
          register,
          report,
          offset = 0,
        } = input as {
          object?: MetadataRef
          register?: MetadataRef
          report?: MetadataRef
          offset?: number
        }
        if (report !== undefined) {
          const full: AgentToolSuccess = {
            state: "done",
            data: core.describe({ report }),
          }
          return fits(full) ? full : tooLarge("report description")
        }
        if (register !== undefined) {
          const full: AgentToolSuccess = {
            state: "done",
            data: core.describe({ register }),
          }
          return fits(full) ? full : tooLarge("register description")
        }
        if (object !== undefined) {
          const full: AgentToolSuccess = {
            state: "done",
            data: core.describe(object),
          }
          return fits(full) ? full : tooLarge("object description")
        }
        const { objects, registers, reports } = core.describe()
        // Зсув наскрізний: об'єкти, за ними регістри, тоді звіти.
        const page = (count: number) => {
          const part = <T>(list: readonly T[], before: number) =>
            list.slice(
              Math.max(0, offset - before),
              Math.max(0, offset + count - before)
            )
          return {
            objects: part(objects, 0),
            registers: part(registers, objects.length),
            reports: part(reports, objects.length + registers.length),
          }
        }
        const rest = Math.max(
          0,
          objects.length + registers.length + reports.length - offset
        )
        const full: AgentToolSuccess = { state: "done", data: page(rest) }
        if (fits(full)) return full
        // Продовження — зсув, як у `read`: назви агент не знає, поки
        // її не бачив, тож хвіст має бути досяжним сторінками.
        // Менше одного запису не лишаємо: порожня сторінка зациклила б агента.
        const build = (n: number): AgentToolSuccess => ({
          state: "done",
          data: page(n),
          truncated: true,
          continuation: { offset: offset + n },
          hint: "The list was cut to fit the size limit. Call describe again with continuation.offset as offset to see the next entries.",
        })
        const n = largest(1, rest - 1, (k) => fits(build(k)))
        return n === undefined ? tooLarge("list entry") : build(n)
      }
      case "read": {
        const { query } = input as { query: ReadQuery }
        const data = (await core.read(session, query)) as ReadRowsJson
        const full: AgentToolSuccess = { state: "done", data }
        if (fits(full)) return full
        if ("limit" in query && Array.isArray(data.rows))
          return cutPage(catalog, query, data, fits)
        return tooLarge(readForm(query))
      }
      case "report": {
        const { report, settings } = input as {
          report: MetadataRef
          settings: ReportRequestSettings
        }
        const full: AgentToolSuccess = {
          state: "done",
          data: await core.report(session, report, settings),
        }
        return fits(full) ? full : tooLarge("report")
      }
      default: {
        const { operations } = input as { operations: Batch }
        const data = (await core.execute(
          session,
          operations
        )) as CommandResultJson
        // `execute` повернув значення: запис стоїть, тож виняток розміру чи
        // урізання — `applied`, не повтор (спека журналу «Сервер» §5.3).
        try {
          const full: AgentToolSuccess = { state: "done", data }
          return fits(full)
            ? full
            : cutCommandResult(catalog, operations[0]!.object, data, fits)
        } catch {
          return agentError(
            "command.internal",
            "The change is committed, but its result could not be built",
            { fate: "applied" }
          )
        }
      }
    }
  }

  return async (session, name, input) => {
    const tool = AGENT_TOOLS.find((t) => t.name === name)
    if (tool === undefined)
      return agentError("catalog.unknown-tool", `Unknown tool "${name}"`)
    // Відмова до `execute` — нічого не надіслано: `not_applied` для запису.
    const write = isWriteTool(name)
    const parsed = tool.input.safeParse(input)
    if (!parsed.success) return invalidInput(parsed.error, write)
    try {
      return await run(session, tool, parsed.data)
    } catch (error) {
      // Помилка рантайму на записі — з долею, яку поставила межа; без поля чи
      // з чужим значенням доказу немає — `unknown` (спека журналу «Сервер»
      // §5.3), звуження — лише функцією T0.
      if (error instanceof CommandFailure) {
        const failed = failureError(
          error,
          write ? thrownFate(error) : undefined
        )
        return tool.name === "report" && error.error.code === "command.timeout"
          ? // Той самий виклик знову не встигне: міняти треба звіт.
            { ...failed, outcome: "fix_input", hint: REPORT_TIMEOUT_HINT }
          : failed
      }
      // Невідомий об'єкт на записі — відмова до `run`: нічого не надіслано.
      if (error instanceof AgentUnknownObject)
        return agentError(
          "catalog.unknown-object",
          `Unknown object ${error.object.kind}.${error.object.name}`,
          write ? { fate: "not_applied" } : {}
        )
      if (error instanceof AgentWriteRefused)
        return agentError(
          "catalog.rights-write-refused",
          `Writing ${error.object.kind}.${error.object.name} changes rights`,
          { fate: "not_applied" }
        )
      throw error
    }
  }
}
