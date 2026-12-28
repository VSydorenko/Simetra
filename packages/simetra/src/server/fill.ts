import {
  CommandFailure,
  FILLING_WITHOUT_MODULES,
  FILL_CHANGED_MAX,
  LIMIT_REASONS,
  attributeDefaults,
  dayWithoutTime,
  decodeValues,
  encodeAttributeValue,
  isPlainObject,
  lengthLimited,
  metadataRefSchema,
  operationSchema,
  sectionLineFields,
  standardAttribute,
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
  type RuntimeSection,
  type SessionClaims,
} from "simetra/model"
import { z } from "zod"
import type { TransactionHandle } from "./db-transaction"
import { decodeCoreRow } from "./decode"
import { refOf, withObject, type ErrorPhase } from "./errors"
import { callFilling, hookError } from "./hook-context"
import { schemaRefusal, tabularOverLimit } from "./phase"
import { executeRead, ident, prepareRead } from "./read"
import {
  CURRENT_USER,
  claimsText,
  hasActClaim,
  runTrial,
  type RuntimeState,
} from "./transaction"
import { encodeItem, type RowOperation } from "./values"

/*
 * Виклик `fill`: код застосунку над чернеткою форми, без запису. Право судить
 * `<t>_admit` до першого рядка цього коду, а транзакція (`trial`) завжди
 * відкочується.
 */

type Sections = Record<string, LogicalRow[]>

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
const inputSchema = z.strictObject({
  object: metadataRefSchema,
  target: z.union([
    z.strictObject({ new: z.literal(true), scope: z.guid().optional() }),
    z.strictObject({ id: z.guid() }),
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
                rowId: z.guid(),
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
    .strictObject({ object: metadataRefSchema, id: z.guid() })
    .optional(),
  values: createSchema.shape.values,
  tabularSections: createSchema.shape.tabularSections,
})

type Input = z.infer<typeof inputSchema>

/** Values and rows in the form a hook sees. */
interface Content {
  values: LogicalRow
  tabularSections: Sections
}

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

/** Чи створення називає скоуп рядка: корінь — сам собі скоуп. */
const isScoped = (object: RuntimeObject) =>
  object.scopeColumn !== undefined && object.scopeColumn !== object.key

/** Реквізит, що несе скоуп рядка. */
const scopeAttributeOf = (object: RuntimeObject) =>
  isScoped(object)
    ? object.attributes.find((a) => a.column === object.scopeColumn)
    : undefined

const createsRoot = (object: RuntimeObject, op: RowOperation) =>
  op.action === "create" && object.operations?.create?.root !== undefined

/** Реквізити шапки рядка: без ключа, версії й ТЧ. */
const headerOf = (object: RuntimeObject, row: LogicalRow): LogicalRow =>
  Object.fromEntries(
    object.attributes
      .filter(({ name }) => Object.hasOwn(row, name))
      .map(({ name }) => [name, row[name]])
  )

/**
 * Вміст під тими самими правилами, що й вхід запису цієї операції, з однією
 * різницею: `null` — «стерто», і форма тримає його й там, де запис його не
 * візьме. Повертає значення у формі рядка бази (`bigint`, момент в UTC): хук
 * бачить одну форму, звідки б значення не прийшло.
 */
function contentOf(
  object: RuntimeObject,
  op: RowOperation,
  draft: { values?: LogicalRow; tabularSections?: Sections }
): Content | { error: CommandError } {
  const encoded = encodeItem(object, op, draft, undefined, true)
  if ("error" in encoded) return encoded
  const { item, documentDay } = encoded
  const { tabularSections = {}, ...row } = decodeCoreRow(object, item)
  const values = headerOf(object, row)
  if (documentDay !== undefined) {
    // Кодек рядка бази дня без часу не знає: `encodeItem` віддає його окремо.
    const date = object.attributes.find((a) => a.autotime === true)!
    values[date.name] = documentDay
  }
  return { values, tabularSections: tabularSections as Sections }
}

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
  return { previous: decoded[attribute.name] }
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
  if (isNew && isScoped(object) !== (scope !== null))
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

/** Допуск: відмова — помилкою бази, успіх — без даних. */
function admission(
  object: RuntimeObject,
  action: "create" | "update" | "read",
  id: string | null,
  scope: string | null
) {
  const { admit } = object
  // Каталог без функції допуску — від іншої збірки: пропустити крок означало б
  // виконати код застосунку для людини без права.
  if (admit === undefined)
    throw new Error(
      `fill.admit-missing: ${nameOf(object)} has no admission function in the runtime catalog. ` +
        "Application code runs only after the database admits the person. " +
        "Generate the catalogs and apply the metadata with this version of simetra."
    )
  return {
    text: `SELECT ${ident(admit.schema)}.${ident(admit.name)}($1::text, $2::uuid, $3::uuid)`,
    params: [action, id, scope],
  }
}

/**
 * Рядок ТЧ без того, чого запис не бере (власник, номер): хук повертає рядки
 * чернетки зі зміненою клітинкою, і зайвий ключ став би його дефектом.
 */
const writtenLine = (section: RuntimeSection, line: LogicalRow): LogicalRow =>
  Object.fromEntries(
    sectionLineFields(section)
      .filter(({ name }) => Object.hasOwn(line, name))
      .map(({ name }) => [name, line[name]])
  )

const rowKey = (section: RuntimeSection, line: LogicalRow) =>
  String(line[section.keyName]).toLowerCase()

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

/** Рядок бази під правами людини, у знімку допуску. */
async function storedRow(
  tx: TransactionHandle,
  object: RuntimeObject,
  id: string
): Promise<Content> {
  const prepared = prepareRead(tx.state.catalog, {
    object: refOf(object),
    id,
    ...(object.tabularSections.length === 0 ? {} : { tabularSections: true }),
  })
  if ("error" in prepared) tx.abort(prepared.error)
  let result: Awaited<ReturnType<typeof executeRead>>
  try {
    result = await executeRead(
      prepared.object,
      prepared.plan,
      async (one, target) =>
        (await tx.enqueue([one], { kind: "read", object: target })).rows,
      null
    )
  } catch (error) {
    // Відмова черги вже закрила спробу; інакше — відповідь не тієї форми.
    if (tx.terminal !== undefined) throw error
    tx.anomaly(error)
  }
  if ("error" in result) tx.abort(result.error)
  const row = "rows" in result ? (result.rows[0] as LogicalRow) : undefined
  // Допуск щойно бачив цей рядок у тому самому знімку.
  if (row === undefined)
    tx.anomaly(new Error("fill: the admitted row is not readable"))
  const sections = (row.tabularSections ?? {}) as Sections
  return {
    values: headerOf(object, row),
    tabularSections: Object.fromEntries(
      object.tabularSections.map((section) => [
        section.name,
        (sections[section.name] ?? []).map((line) =>
          writtenLine(section, line)
        ),
      ])
    ),
  }
}

/** Робочі значення над основою; власний ключ перемагає й тоді, коли він `null`. */
function candidateOf(
  object: RuntimeObject,
  base: Content,
  given: Content
): Content {
  return {
    values: { ...base.values, ...given.values },
    tabularSections: Object.fromEntries(
      object.tabularSections.map((section) => {
        const stored = base.tabularSections[section.name] ?? []
        const lines = given.tabularSections[section.name]
        if (lines === undefined) return [section.name, stored]
        const byKey = new Map(
          stored.map((line) => [rowKey(section, line), line])
        )
        // Клітинку, якої форма не прислала, дає той самий рядок бази.
        return [
          section.name,
          lines.map((line) => ({
            ...byKey.get(rowKey(section, line)),
            ...line,
          })),
        ]
      })
    ),
  }
}

/** Типові значення метаданих, які створення пише; скоуп дає ціль. */
function defaultsOf(object: RuntimeObject, op: RowOperation): LogicalRow {
  const carrier = scopeAttributeOf(object)
  const content = contentOf(object, op, {
    values: attributeDefaults(
      object.attributes.filter(
        (a) => a.insert && a.service !== true && a !== carrier
      )
    ),
  })
  if ("error" in content)
    throw new Error(
      `fill: a default of ${nameOf(object)} is not a value of ${content.error.path}`
    )
  return content.values
}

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

/** Група власних реквізитів не має, тож заповнювати в ній нічого. */
function isFolder(object: RuntimeObject, values: LogicalRow): boolean {
  const flag = standardAttribute(object, "isFolder")
  return flag !== undefined && values[flag.name] === true
}

async function filled(
  tx: TransactionHandle,
  fill: PreparedFill
): Promise<FillAnswer> {
  const { object, op, cause, content } = fill
  const hook = fillingOf(tx.state, object)
  const base: Content =
    cause.type === "new"
      ? { values: defaultsOf(object, op), tabularSections: {} }
      : // Без хука чернетки ніхто не бачить, тож і рядка читати нема для чого.
        op.action === "update" && hook !== undefined
        ? await storedRow(tx, object, op.id)
        : { values: {}, tabularSections: {} }
  const candidate = candidateOf(object, base, content)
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
    call: admission(object, op.action, id, scope),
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
            call: admission(source.target, "read", source.id, null),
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
