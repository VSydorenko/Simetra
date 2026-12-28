import {
  CommandFailure,
  FILLING_WITHOUT_MODULES,
  FILL_CHANGED_MAX,
  LIMIT_REASONS,
  dayWithoutTime,
  decodeValues,
  encodeAttributeValue,
  isPlainObject,
  lengthLimited,
  metadataRefSchema,
  operationSchema,
  type CommandError,
  type ErrorPathKind,
  type FillCause,
  type FillChange,
  type FillDraft,
  type FillSource,
  type LogicalRow,
  type MetadataRef,
  type RuntimeAttribute,
  type RuntimeObject,
  type SessionClaims,
} from "simetra/model"
import { z } from "zod"
import {
  contentOf,
  defaultsOf,
  isFolder,
  linesOver,
  rowKey,
  storedContent,
  type Content,
  type Sections,
} from "./candidate"
import type { TransactionHandle } from "./db-transaction"
import { refOf, withObject, type ErrorPhase } from "./errors"
import { callFilling, hookError } from "./hook-context"
import {
  admissionCall,
  createsRoot,
  isScoped,
  lacksScope,
  schemaRefusal,
  scopeAttributeOf,
  tabularOverLimit,
} from "./phase"
import {
  CURRENT_USER,
  claimsText,
  hasActClaim,
  runTrial,
  type RuntimeState,
} from "./transaction"
import { foldId, type RowOperation } from "./values"

/*
 * Виклик `fill`: код застосунку над чернеткою форми, без запису. Право судить
 * `<t>_admit` до першого рядка цього коду, а транзакція (`trial`) завжди
 * відкочується.
 */

/** The request of `CommandRuntime.fill`, by logical names. */
export interface FillInput {
  object: MetadataRef
  /** A new row with its scope (none for an object without one) or a stored one. */
  target: { new: true; scope?: string } | { id: string }
  cause: FillCause
  /** The row the new one is filled from. */
  source?: FillSource
  /** The working values of the form; `null` is an erased value. */
  values?: Record<string, unknown>
  /** Whole section arrays, each row with its key. */
  tabularSections?: Record<string, Record<string, unknown>[]>
}

/**
 * The changes `fill` answers, by logical names: an absent attribute or section
 * stays as it is, `null` erases, a section is its whole array and every row has
 * a key.
 */
export interface FillAnswer {
  values?: LogicalRow
  tabularSections?: Sections
}

// Значення й ТЧ — ті самі схеми, що в операції запису.
const [createSchema] = operationSchema.options
const previous = z.unknown().optional()
// Малими, як їх друкує база: хук шукає за id у `Map`
const idSchema = z.guid().toLowerCase()
const inputSchema = z.strictObject({
  object: metadataRefSchema,
  target: z.union([
    z.strictObject({ new: z.literal(true), scope: idSchema.optional() }),
    z.strictObject({ id: idSchema }),
  ]),
  cause: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("new") }),
    z.strictObject({
      type: z.literal("change"),
      changed: lengthLimited(
        z
          .array(
            z.union([
              z.strictObject({ attribute: z.string(), previous }),
              z.strictObject({
                section: z.string(),
                rowId: idSchema,
                attribute: z.string(),
                previous,
              }),
            ])
          )
          .min(1),
        FILL_CHANGED_MAX,
        LIMIT_REASONS.payloadTooLarge
      ),
    }),
  ]),
  source: z
    .strictObject({ object: metadataRefSchema, id: idSchema })
    .optional(),
  values: createSchema.shape.values,
  tabularSections: createSchema.shape.tabularSections,
})

type Input = z.infer<typeof inputSchema>

type FillOperation = RowOperation & { action: "create" | "update" }

/** A request checked against the catalog, before the database. */
interface PreparedFill {
  object: RuntimeObject
  /** The write operation whose rules and right this content falls under. */
  op: FillOperation
  scope: string | null
  cause: FillCause
  source?: { target: RuntimeObject; id: string }
  content: Content
}

const invalid = (
  path: string,
  pathKind: ErrorPathKind = "structural"
): CommandError => ({ code: "command.invalid", path, pathKind })

const nameOf = (object: RuntimeObject) => `${object.kind}.${object.name}`

/**
 * `previous` тим самим кодеком, що й `values`. Це старе значення, а не запис,
 * тож ні межі розміру, ні профілю документа над ним немає.
 */
function previousOf(
  attribute: RuntimeAttribute,
  value: unknown
): { previous: unknown } | undefined {
  const encoded = encodeAttributeValue(attribute, value, "", "structural", {
    profile: false,
    day: true,
    erased: true,
  })
  if ("error" in encoded) return undefined
  if (dayWithoutTime(attribute, encoded.value) !== undefined)
    return { previous: encoded.value }
  const columns =
    attribute.pair === undefined
      ? { [attribute.column]: encoded.value }
      : (encoded.value as Record<string, unknown>)
  const decoded = decodeValues([attribute], columns, { strict: true })
  return { previous: foldId(attribute, decoded[attribute.name]) }
}

function changedOf(
  object: RuntimeObject,
  changed: readonly FillChange[]
): FillChange[] | { error: CommandError } {
  const out: FillChange[] = []
  for (const [i, { previous: given, ...place }] of changed.entries()) {
    const at = `cause.changed.${i}`
    const owner =
      place.section === undefined
        ? object
        : object.tabularSections.find((s) => s.name === place.section)
    if (owner === undefined) return { error: invalid(`${at}.section`) }
    const attribute = (owner.attributes as RuntimeAttribute[]).find(
      (a) => a.name === place.attribute
    )
    if (attribute === undefined) return { error: invalid(`${at}.attribute`) }
    if (given === undefined) {
      out.push(place)
      continue
    }
    const before = previousOf(attribute, given)
    if (before === undefined) return { error: invalid(`${at}.previous`) }
    out.push({ ...place, ...before })
  }
  return out
}

function parsed(state: RuntimeState, input: unknown): Input {
  let result: ReturnType<typeof inputSchema.safeParse>
  try {
    result = inputSchema.safeParse(input)
  } catch {
    // Геттер, що кидає, чи відкликаний `Proxy` у вході.
    throw new CommandFailure({ code: "command.invalid" })
  }
  if (result.success) return result.data
  throw new CommandFailure(
    schemaRefusal(state.catalog, input, result.error, "command")
  )
}

const fillingOf = (
  state: Pick<RuntimeState, "objectModules">,
  object: RuntimeObject
) => {
  const module = state.objectModules[nameOf(object)]
  return module?.filling?.bind(module)
}

function prepareFill(state: RuntimeState, raw: unknown): PreparedFill {
  const input = parsed(state, raw)
  const objectOf = (ref: MetadataRef) =>
    state.catalog.objects.find(
      (o) => o.kind === ref.kind && o.name === ref.name
    )
  const object = objectOf(input.object)
  if (object === undefined) throw new CommandFailure(invalid("object"))
  const refuse: (error: CommandError) => never = (error) => {
    throw new CommandFailure(withObject(error, object))
  }
  const { target, cause, values, tabularSections } = input
  const isNew = "new" in target
  // Наявний рядок новим не буває: типові значення лягли б поверх записаних.
  if (cause.type === "new" && !isNew) refuse(invalid("cause"))
  const scope = isNew ? (target.scope ?? null) : null
  if (
    isNew &&
    (lacksScope(object, scope) || (scope !== null && !isScoped(object)))
  )
    refuse(invalid("target.scope"))
  const op: FillOperation = {
    ...(isNew
      ? { action: "create" as const }
      : { action: "update" as const, id: target.id }),
    object: refOf(object),
    ...(values === undefined ? {} : { values }),
    ...(tabularSections === undefined ? {} : { tabularSections }),
  }
  const tooLong = tabularOverLimit(object, op, state.maxTabularLines)
  if (tooLong !== undefined) refuse(tooLong)
  if (createsRoot(object, op) && tabularSections !== undefined)
    refuse(invalid("tabularSections"))
  const content = contentOf(object, op, op)
  if ("error" in content) return refuse(content.error)
  // Інакше хук, що повернув рядки чернетки, дістав би дефект викликача за свій.
  const repeated = repeatedKeyOf(object, content.tabularSections)
  if (repeated !== undefined) refuse(invalid(repeated, "attribute"))
  const carrier = scopeAttributeOf(object)
  if (scope !== null && carrier !== undefined) {
    // Право судять за `target.scope`, тож чужий скоуп у значеннях показав би
    // хукові інший тенант, ніж той, у який допущено людину.
    if (
      Object.hasOwn(content.values, carrier.name) &&
      String(content.values[carrier.name]).toLowerCase() !== scope.toLowerCase()
    )
      refuse(invalid(carrier.name, "attribute"))
    content.values[carrier.name] = scope
  }
  const changed =
    cause.type === "new" ? undefined : changedOf(object, cause.changed)
  if (changed !== undefined && "error" in changed) return refuse(changed.error)
  const source = input.source && objectOf(input.source.object)
  // Хук читає джерело за наміром застосунку, тож ним є лише оголошений об'єкт, і
  // лише для нового запису: решта звузила б захист до одного права читання.
  if (
    input.source !== undefined &&
    (cause.type !== "new" ||
      source === undefined ||
      object.basedOn?.includes(source.id) !== true)
  )
    refuse(invalid("source"))
  if (object.filling !== undefined && fillingOf(state, object) === undefined)
    throw new CommandFailure({
      code: "command.invalid",
      reason: FILLING_WITHOUT_MODULES,
      object: refOf(object),
    })
  return {
    object,
    op,
    scope,
    cause:
      changed === undefined ? { type: "new" } : { type: "change", changed },
    ...(source === undefined
      ? {}
      : { source: { target: source, id: input.source!.id } }),
    content,
  }
}

/** Шлях першого ключа, який у своїй ТЧ уже був. */
function repeatedKeyOf(
  object: RuntimeObject,
  sections: Sections
): string | undefined {
  for (const section of object.tabularSections) {
    const keys = (sections[section.name] ?? []).map((l) => rowKey(section, l))
    const seen = new Set<string>()
    const at = keys.findIndex((key) => seen.size === seen.add(key).size)
    if (at !== -1) return `${section.name}.${at}.${section.keyName}`
  }
  return undefined
}

/** Робочі значення над основою; власний ключ перемагає й тоді, коли він `null`. */
const workingOver = (
  object: RuntimeObject,
  base: Content,
  given: Content
): Content => ({
  values: { ...base.values, ...given.values },
  tabularSections: Object.fromEntries(
    object.tabularSections.map((section) => {
      const stored = base.tabularSections[section.name] ?? []
      const lines = given.tabularSections[section.name]
      // Нового рядка типовими не доповнено: клітинка без ключа тут — недописана.
      return [
        section.name,
        lines === undefined ? stored : linesOver(section, stored, lines),
      ]
    })
  ),
})

/** Шлях першого `undefined` серед значень шапки й клітинок рядків. */
function undefinedAt(
  values: unknown,
  sections: Record<string, unknown>
): string | undefined {
  const nameIn = (row: unknown) =>
    isPlainObject(row)
      ? Object.keys(row).find((name) => row[name] === undefined)
      : undefined
  const attribute = nameIn(values)
  if (attribute !== undefined) return attribute
  for (const [section, lines] of Object.entries(sections)) {
    if (!Array.isArray(lines)) continue
    for (const [i, line] of (lines as unknown[]).entries()) {
      const cell = nameIn(line)
      if (cell !== undefined) return `${section}.${i}.${cell}`
    }
  }
  return undefined
}

/**
 * Що повернув хук, або текст його дефекту. Текст іде причиною в журнал і
 * називає місце, а не значення. `known` — ключі рядків чернетки, яку хук
 * дістав.
 */
function judgedResult(
  object: RuntimeObject,
  op: FillOperation,
  returned: unknown,
  known: ReadonlyMap<string, ReadonlySet<string>>,
  maxLines: number
): Content | { defect: string } {
  const defect = (what: string, rule: string, fix: string) => ({
    defect: `filling-result: filling of ${nameOf(object)} returned ${what}. ${rule} ${fix}`,
  })
  if (!isPlainObject(returned))
    return defect(
      "no object",
      "The result is { values?, tabularSections? } with the changes only.",
      "Return {} when nothing changes."
    )
  const { values, tabularSections, ...rest } = returned
  const [extra] = Object.keys(rest)
  if (extra !== undefined)
    return defect(
      `the key ${extra}`,
      "The result has only values and tabularSections.",
      `Remove ${extra}.`
    )
  const carrier = scopeAttributeOf(object)
  if (
    carrier !== undefined &&
    isPlainObject(values) &&
    Object.hasOwn(values, carrier.name)
  )
    return defect(
      `the scope attribute ${carrier.name}`,
      "The scope of a row is given by its creation, not by filling.",
      `Remove ${carrier.name} from values: return only what you change.`
    )
  if (tabularSections !== undefined && !isPlainObject(tabularSections))
    return defect(
      "tabularSections that are no object",
      "tabularSections holds a whole array of rows by section name.",
      "Return { tabularSections: { <section>: [...rows] } }."
    )
  const sections: Record<string, unknown> = {}
  for (const [name, lines] of Object.entries(tabularSections ?? {})) {
    const section = object.tabularSections.find((s) => s.name === name)
    if (section === undefined || !Array.isArray(lines)) {
      // Невідому ТЧ і не масив називає спільна перевірка вмісту нижче.
      sections[name] = lines
      continue
    }
    if (createsRoot(object, op)) {
      if (lines.length === 0) continue
      return defect(
        `rows of ${name} for a new scope root`,
        "The creation of a scope root takes no tabular sections.",
        `Remove ${name}, and fill its rows after the root is created.`
      )
    }
    if (lines.length > maxLines)
      return defect(
        `too many rows of ${name}`,
        `A tabular section takes at most ${maxLines} rows.`,
        "Return fewer rows."
      )
    const taken = new Set<string>()
    const keyed: unknown[] = []
    for (const [i, line] of (lines as unknown[]).entries()) {
      const key = isPlainObject(line) ? line[section.keyName] : undefined
      if (isPlainObject(line) && (key === undefined || key === null)) {
        const id = globalThis.crypto.randomUUID()
        keyed.push({ ...line, [section.keyName]: id })
        continue
      }
      keyed.push(line)
      if (typeof key !== "string") continue
      const id = key.toLowerCase()
      // Ключ рядка іншого документа (рядки джерела як є) відмовив би аж на
      // записі, далеко від хука, який його дав.
      if (known.get(name)!.has(id) && !taken.has(id)) {
        taken.add(id)
        continue
      }
      return defect(
        `the row ${name}.${i} with a key that is not its own`,
        `A row keeps the ${section.keyName} it has in the draft, once; the server gives a key to a new row.`,
        `Remove ${section.keyName} from a new row.`
      )
    }
    sections[name] = keyed
  }
  const missing = undefinedAt(values, sections)
  if (missing !== undefined)
    return defect(
      `undefined at ${missing}`,
      "undefined is no value: a price that was not found must not leave the old one in place.",
      `Return null to empty ${missing}, or leave the key out to keep what stands there.`
    )
  const content = contentOf(object, op, {
    ...(values === undefined ? {} : { values: values as LogicalRow }),
    tabularSections: sections as Sections,
  })
  if ("error" in content) {
    const { path, reason } = content.error
    return defect(
      `a value the ${op.action} does not take at ${path}${reason === undefined ? "" : ` (${reason})`}`,
      "The result is judged as the input of the write: only attributes this operation writes, each of its type.",
      `Correct or remove ${path}.`
    )
  }
  return content
}

async function runHook(
  tx: TransactionHandle,
  { object, op, cause, source }: PreparedFill,
  candidate: Content,
  hook: NonNullable<ReturnType<typeof fillingOf>>
): Promise<Content> {
  const known = new Map(
    object.tabularSections.map((section) => [
      section.name,
      new Set(
        candidate.tabularSections[section.name]!.map((line) =>
          rowKey(section, line)
        )
      ),
    ])
  )
  const place = { object, ordinal: tx.phases++ }
  const returned: unknown = await callFilling(tx, place, (ctx) =>
    hook({
      ctx,
      cause,
      ...(source === undefined
        ? {}
        : { source: { object: refOf(source.target), id: source.id } }),
      // Власна копія: змінене на місці повз результат не потрапить у відповідь.
      draft: structuredClone(candidate) as FillDraft<object>,
    })
  )
  const refuse = (error: unknown): never => {
    throw tx.close({ code: "command.internal" }, hookError(place, error))
  }
  let judged: ReturnType<typeof judgedResult>
  try {
    judged = judgedResult(object, op, returned, known, tx.state.maxTabularLines)
  } catch (error) {
    // Геттер чи `Proxy` у відповіді хука.
    return refuse(error)
  }
  return "defect" in judged ? refuse(new Error(judged.defect)) : judged
}

const answerOf = ({ values, tabularSections }: Content): FillAnswer => ({
  ...(Object.keys(values).length === 0 ? {} : { values }),
  ...(Object.keys(tabularSections).length === 0 ? {} : { tabularSections }),
})

async function filled(
  tx: TransactionHandle,
  fill: PreparedFill
): Promise<FillAnswer> {
  const { object, op, cause, content } = fill
  const hook = fillingOf(tx.state, object)
  const base: Content =
    cause.type === "new"
      ? {
          values: defaultsOf(object, op, (a) => a === scopeAttributeOf(object)),
          tabularSections: {},
        }
      : // Без хука чернетки ніхто не бачить, тож і рядка читати нема для чого.
        op.action === "update" && hook !== undefined
        ? await storedContent(tx, object, op.id, object.tabularSections)
        : { values: {}, tabularSections: {} }
  const candidate = workingOver(object, base, content)
  if (isFolder(object, candidate.values)) return {}
  const defaults =
    cause.type === "new"
      ? Object.fromEntries(
          Object.entries(base.values).filter(
            ([name]) => !Object.hasOwn(content.values, name)
          )
        )
      : {}
  if (hook === undefined)
    return answerOf({ values: defaults, tabularSections: {} })
  const result = await runHook(tx, fill, candidate, hook)
  return answerOf({
    values: { ...defaults, ...result.values },
    tabularSections: result.tabularSections,
  })
}

/** The body of `CommandRuntime.fill`: the checks before the database, one trial. */
export async function runFill(
  state: RuntimeState,
  session: SessionClaims,
  input: unknown
): Promise<FillAnswer> {
  const claims = claimsText(session, "schema")
  const fill = prepareFill(state, input)
  const { object, op, scope, source } = fill
  const id = op.action === "update" ? op.id : null
  const target = {
    call: admissionCall(object, op.action, { id, scope }),
    phase: {
      kind: "write",
      object,
      operation: op.action,
    } satisfies ErrorPhase,
  }
  const admits = [
    target,
    ...(source === undefined
      ? []
      : [
          {
            call: admissionCall(source.target, "read", { id: source.id }),
            phase: {
              kind: "read",
              object: source.target,
            } satisfies ErrorPhase,
          },
        ]),
  ]
  const act =
    typeof session.act?.sub === "string" ? { sub: session.act.sub } : undefined
  return runTrial(state, claims, async (tx: TransactionHandle) => {
    tx.act = act
    tx.actClaim = hasActClaim(claims)
    // Першими операторами: рядок бази й код застосунку — лише після допуску.
    for (const { call, phase } of admits) await tx.enqueue([call], phase)
    const { rows } = await tx.send(CURRENT_USER)
    const user = rows[0]?.user_id
    if (user == null) tx.abort({ code: "command.unauthenticated" })
    if (typeof user !== "string") tx.anomaly(new Error("user id is not text"))
    tx.user = user
    return filled(tx, fill)
  })
}
