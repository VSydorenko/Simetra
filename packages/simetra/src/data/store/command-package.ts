import {
  REGISTER_WRITE_MODES,
  STANDARD_ACTIONS,
  TOPIC_UUID_PATTERN,
  expectedRefusalOf,
  isPlainObject,
  keyColumnAttribute,
  markDeletionAction,
  sameFieldValue,
  sectionLineFields,
  type CatalogEntry,
  type CatalogEntryRegister,
  type CatalogEntrySection,
  type MetadataRef,
  type Operation,
  type StandardAction,
} from "simetra/model"
import {
  DataError,
  ident,
  knownField,
  namesOf,
  what,
  type What,
} from "../errors"
import { isVersionEpoch } from "./epoch"
import { canonical } from "./forms"
import type { RegisterWriteOperation, SectionLines, Values } from "./types"

// Приватний для модуля символ бренду: пакет команди можуть зробити лише
// `commandPackage` і `registerPackage` нижче. Джерело ядра бере лише `CommandPackage`, тож шляху до
// транспорту повз таблицю складу немає (`client-write.md` «Пакет команди»,
// «Правило форми»).
declare const packageBrand: unique symbol

/**
 * The operations one user command sends in one `run`
 * (`docs/architecture/client-write.md` «Пакет команди»). Never empty. Only
 * {@link commandPackage} and {@link registerPackage} make one.
 */
export type CommandPackage = readonly Operation[] & {
  readonly [packageBrand]: true
}

/** How the table of writer actions handles one word of the vocabulary. */
export type ActionRow =
  | { readonly performs: "row" | "new" | "row-or-new" }
  | {
      readonly refuses: "not-performable" | "delete-pending"
    }

/**
 * The closed table of writer actions. `satisfies Record<StandardAction, …>`
 * turns a new word of `STANDARD_ACTIONS` into a `tsc` error here, so it never
 * gets a silent default.
 */
export const WRITER_ACTIONS = {
  read: { refuses: "not-performable" },
  administerRights: { refuses: "not-performable" },
  create: { performs: "new" },
  update: { performs: "row" },
  markDeletion: { performs: "row" },
  delete: { refuses: "delete-pending" },
  post: { performs: "row-or-new" },
  unpost: { performs: "row" },
  append: { refuses: "not-performable" },
  write: { refuses: "not-performable" },
  publish: { refuses: "not-performable" },
  unpublish: { refuses: "not-performable" },
  acceptInvitation: { refuses: "not-performable" },
  provisionPrincipal: { refuses: "not-performable" },
  use: { refuses: "not-performable" },
} as const satisfies Record<StandardAction, ActionRow>

/** An action the writer performs. */
export type PerformableAction = {
  [A in StandardAction]: (typeof WRITER_ACTIONS)[A] extends {
    performs: unknown
  }
    ? A
    : never
}[StandardAction]

/** The target of a command: an existing row or a new one. */
export type CommandTarget =
  | {
      readonly key: string
      readonly expectedVersion: number
      readonly versionEpoch?: string
    }
  | {
      readonly new: true
      readonly key?: string
      readonly creatorMember?: Values
    }

/** The payload fields the package reads (the rest is ignored). */
export interface CommandPayload {
  readonly values?: Values
  readonly tabularSections?: SectionLines
  readonly mark?: unknown
}

/**
 * What is known about the target row at the call; read only for
 * `markDeletion`, to decide the local `noop` (`client-write.md` «Пакет команди»).
 */
export interface TargetFacts {
  /** `rowConfirmed(entry, currentEpoch)`. */
  readonly confirmed: boolean
  /** The value of the mark column in the confirmed row. */
  readonly mark: unknown
  /** `overlay.mutationOf(...) !== undefined || overlay.keyBusy(...)`. */
  readonly ownMutation: boolean
}

/**
 * The logical name of the mark column, read from the kind registry, never
 * written as a literal.
 */
export const MARK_COLUMN: string = (() => {
  const column = markDeletionAction.transition?.column
  if (column === undefined)
    throw new Error("markDeletionAction has no transition column")
  return column
})()

/**
 * Looks an action name up in {@link WRITER_ACTIONS}; throws a `DataError`
 * (`data.perform-*`) for a name the writer does not perform.
 */
export function performableAction(name: string): PerformableAction {
  const standard = STANDARD_ACTIONS.find((a) => a === name)
  if (standard === undefined)
    throw new DataError(
      "data.perform-unknown-action",
      what`perform got an action name that is not a standard action`
    )
  const row: ActionRow = WRITER_ACTIONS[standard]
  if ("performs" in row) return standard as PerformableAction
  if (row.refuses === "delete-pending")
    throw new DataError(
      "data.perform-delete-pending",
      what`perform got the action delete, which the writer does not perform yet`
    )
  throw new DataError(
    "data.perform-not-performable",
    what`perform got the action ${ident(standard)}, which the writer does not perform`
  )
}

const isRow = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  !("new" in value) &&
  typeof (value as { key?: unknown }).key === "string"

// Проведення нового рядка вимагає ключа: після втраченої відповіді повтор без
// нього створив би другий проведений документ з другими рухами, а з тим самим
// ключем сервер відповідає `exists`.
const isNewRow = (value: unknown, action: PerformableAction): boolean =>
  typeof value === "object" &&
  value !== null &&
  "new" in value &&
  (action !== "post" || (value as { key?: unknown }).key !== undefined)

export const markOf = (payload: CommandPayload): boolean => {
  const mark = payload.mark
  if (typeof mark !== "boolean")
    throw new DataError(
      "data.perform-mark-required",
      what`perform of markDeletion has no boolean mark in the payload`
    )
  return mark
}

/**
 * The checks of one call, made once for the whole call (also for an empty
 * selection): the form of the target (a selection only for a row action, each
 * element a row), the payload (an object or `undefined`), the direction of
 * the mark and the names and keys of `tabularSections`, judged here, before
 * the journal. Throws a `DataError`.
 */
export function checkCall(
  entry: CatalogEntry,
  action: PerformableAction,
  target: unknown,
  rawPayload?: unknown
): void {
  // `null`, рядок чи масив не ловить типовий параметр: без цієї перевірки
  // далі впав би нативний TypeError без коду.
  if (
    rawPayload !== undefined &&
    (typeof rawPayload !== "object" ||
      rawPayload === null ||
      Array.isArray(rawPayload))
  )
    throw new DataError(
      "data.perform-payload-invalid",
      what`perform of ${ident(action)} got a payload that is not an object`
    )
  const payload = (rawPayload ?? {}) as CommandPayload
  const wanted = WRITER_ACTIONS[action].performs
  const fits = Array.isArray(target)
    ? wanted !== "new" && target.every(isRow)
    : (wanted !== "new" && isRow(target)) ||
      (wanted !== "row" && isNewRow(target, action))
  if (!fits)
    throw new DataError(
      "data.perform-target-mismatch",
      what`perform of ${ident(action)} does not take this target`
    )
  if (action === "markDeletion") markOf(payload)
  // `unpost` значень не бере, тож і рядків ТЧ не відмовляє.
  else if (action !== "unpost" && payload.tabularSections !== undefined)
    checkLines(
      entry,
      what`perform of ${ident(action)}`,
      payload.tabularSections,
      isRecord(target) && "new" in target
    )
}

/**
 * The version pair of a row target (`data.version-required`), checked for
 * every target of a call before the first mutation and before the `noop`
 * decision, so the answer does not depend on the row.
 */
export function checkVersion(
  action: PerformableAction,
  object: MetadataRef,
  target: CommandTarget
): void {
  if ("new" in target) return
  const { expectedVersion, versionEpoch } = target
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)
    throw new DataError(
      "data.version-required",
      what`${ident(action)} on ${ident(object.kind)}.${ident(object.name)} has no valid expectedVersion`
    )
  // Тут, а не лише в методі журналу: пізніша ціль вибору не сміє відмовити,
  // коли раніші вже пішли.
  if (versionEpoch !== undefined && !isVersionEpoch(versionEpoch))
    throw new DataError(
      "data.version-required",
      what`${ident(action)} on ${ident(object.kind)}.${ident(object.name)} got a versionEpoch that is not a row version epoch`
    )
}

/**
 * Whether a `markDeletion` has nothing to send: the row is confirmed, already
 * has the mark, and the key has no own mutation — one in the queue or in
 * flight may still change the mark, and the intent would be lost silently.
 */
export const isMarkNoop = (facts: TargetFacts, mark: boolean): boolean =>
  facts.confirmed && facts.mark === mark && !facts.ownMutation

/** The object has the core of an action that not every object has. */
export const performsOn = (
  entry: CatalogEntry,
  action: PerformableAction
): boolean =>
  (action !== "post" && action !== "unpost") ||
  entry.operationFacts?.[action] !== undefined

/** One command of the user, as the journal hands it over at the start of an attempt. */
export interface WriterCommand {
  readonly action: PerformableAction
  readonly object: MetadataRef
  /** The key of the row; `undefined` — the server gives it (a scope kind root). */
  readonly id: string | undefined
  /** The version of the target; `undefined` — the command creates the row. */
  readonly expectedVersion: number | undefined
  readonly values: Values
  readonly expectedValues?: Values
  readonly creatorMember?: Values | undefined
  /** The lines of the row, one array per section; its `create` or `update` carries them. */
  readonly tabularSections?: SectionLines | undefined
  readonly mark?: boolean | undefined
}

/** Whether a command over an existing row writes its fields or lines too. */
export const carriesContent = (
  command: Pick<WriterCommand, "values" | "tabularSections">
): boolean =>
  Object.keys({ ...command.values, ...command.tabularSections }).length > 0

/**
 * The package of a command: the one table of its operations
 * (`docs/architecture/client-write.md` «Пакет команди», «Склад»). Only the
 * first operation over the key carries the version; the next ones inherit it
 * on the verified chain of the server.
 */
export function commandPackage(command: WriterCommand): CommandPackage {
  const { action, object, expectedVersion, values } = command
  const lines =
    command.tabularSections === undefined
      ? {}
      : { tabularSections: command.tabularSections as Record<string, Values[]> }
  if (expectedVersion === undefined) {
    const { id, creatorMember } = command
    const create: Operation = {
      action: "create",
      object,
      ...(id === undefined ? {} : { id }),
      values,
      ...lines,
      ...(creatorMember === undefined ? {} : { creatorMember }),
    }
    return action === "post"
      ? seal([create, { action: "post", object, id: need(id) }])
      : seal([create])
  }
  const id = need(command.id)
  const update: Operation = {
    action: "update",
    object,
    id,
    expectedVersion,
    values,
    ...(command.expectedValues === undefined
      ? {}
      : { expectedValues: command.expectedValues }),
    ...lines,
  }
  switch (action) {
    case "post":
      // Без рядків у цьому суді `post` лише з ними провів би старі.
      return carriesContent(command)
        ? seal([update, { action, object, id }])
        : seal([{ action, object, id, expectedVersion }])
    case "update":
      return seal([update])
    case "unpost":
      return seal([{ action, object, id, expectedVersion }])
    case "markDeletion":
      return seal([
        { action, object, id, expectedVersion, mark: need(command.mark) },
      ])
    case "create":
      throw new Error("unreachable: create over an existing row")
  }
}

// Журнал заповнює ці поля для своєї дії; порожнє — дефект, а не помилка
// викликача.
const need = <T>(value: T | undefined): T => {
  if (value === undefined) throw new Error("commandPackage: incomplete command")
  return value
}

const ROW_KEY = new RegExp(`^${TOPIC_UUID_PATTERN}$`)

/**
 * A key the caller may give to a new row or line: a lowercase UUID. The same
 * UUID in upper case would be another row for the client than the one the
 * server returns.
 */
export const isRowKey = (value: unknown): value is string =>
  typeof value === "string" && ROW_KEY.test(value)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * The caller errors of the lines of a row. A line is judged by
 * `sectionLineFields`, the list the server checks it by: the mapper to the wire
 * also takes the owner and the line number, which the server refuses.
 */
// Текст не несе ні номера рядка, ні ключа, ні чужого імені: помилку показує хост.
export function checkLines(
  entry: CatalogEntry,
  /** What the caller called, for the text of the error. */
  call: What,
  sections: unknown,
  creates: boolean
): void {
  const on = what`${call} on ${ident(`${entry.kind}.${entry.name}`)}`
  if (creates && entry.rootCreate === true)
    throw new DataError(
      "data.perform-root-tabular-sections",
      what`${on}, a new scope kind root, got tabularSections in the payload`
    )
  // Екземпляр класу чи `Map` не має власних полів ТЧ: без цієї відмови
  // документ створився б мовчки без рядків.
  if (!isPlainObject(sections))
    throw new DataError(
      "data.perform-payload-invalid",
      what`${on}: tabularSections is not an object of arrays of lines`
    )
  for (const [name, lines] of Object.entries(sections)) {
    const section = entry.tabularSections.find((s) => s.name === name)
    if (section === undefined)
      throw new DataError(
        "data.unknown-section",
        what`${on}: tabularSections name a section the object does not declare; sections: ${namesOf(entry.tabularSections)}`
      )
    const at = what`${on}: tabularSections.${ident(section.name)}`
    // `Array.from` бачить і дірку масиву, яку `every` обминув би.
    if (!Array.isArray(lines) || !Array.from(lines).every(isRecord))
      throw new DataError(
        "data.perform-payload-invalid",
        what`${at} is not an array of lines, each a plain object`
      )
    const fields = sectionLineFields(section)
    const taken = new Set(fields.map((f) => f.name))
    const keys = new Set<string>()
    for (const line of lines as readonly Values[]) {
      const problem = keyProblem(section, line, keys)
      if (problem !== undefined)
        throw new DataError("data.line-key-invalid", what`${at} has ${problem}`)
      if (Object.keys(line).some((field) => !taken.has(field)))
        throw new DataError(
          "data.unknown-attribute",
          what`${at} has a line with a field the write does not take; fields: ${namesOf(fields)}`
        )
    }
  }
}

/** What is wrong with the key of a line; a good key joins `keys` of its section. */
function keyProblem(
  section: CatalogEntrySection,
  line: Values,
  keys: Set<string>
): What | undefined {
  const name = ident(section.keyName)
  const key = Object.hasOwn(line, section.keyName)
    ? line[section.keyName]
    : undefined
  if (key === undefined || key === null)
    return what`a line without its key ${name}`
  if (!isRowKey(key))
    return what`a line whose key ${name} is not a lowercase UUID`
  if (keys.has(key)) return what`two lines with one key ${name}`
  keys.add(key)
  return undefined
}

/**
 * The package of `writeRecords`: its caller errors, then one `write` per
 * operation, in order. `expected` goes out without the attributes of `filter`
 * (a record that gives one another value is a caller error), and for a key of `records` only with the fields that record names: a foreign
 * change of another field does not refuse the write. A key no record has goes
 * with every field seen, because `replace` deletes that record whole.
 */
export function registerPackage(
  register: CatalogEntryRegister,
  operations: readonly RegisterWriteOperation[]
): CommandPackage {
  const { kind, name, records: table } = register
  const on = what`writeRecords on ${ident(`${kind}.${name}`)}`
  if (register.kernelHash === undefined || table === undefined)
    throw new DataError(
      "data.perform-not-performable",
      what`${on}, a register without the operation write`
    )
  const problem = operationsProblem(operations)
  if (problem !== undefined)
    throw new DataError("data.perform-payload-invalid", what`${on} ${problem}`)
  const { columns } = table
  const known = new Set(columns.map((c) => c.name))
  const keyNames = new Set(
    table.key.flatMap(
      (column) => keyColumnAttribute(columns, column)?.name ?? []
    )
  )
  return seal(
    operations.map(({ mode, filter, records, expected }): Operation => {
      const inputs = { filter: [filter], records, expected: expected ?? [] }
      const place = Object.entries(inputs).find(([, rows]) =>
        rows.some((row) => Object.keys(row).some((field) => !known.has(field)))
      )?.[0]
      if (place !== undefined)
        throw new DataError(
          "data.unknown-attribute",
          what`${on}: ${ident(place)} of an operation names a field the register does not declare; attributes: ${namesOf(columns)}`
        )
      const open = [...keyNames].filter((key) => !Object.hasOwn(filter, key))
      // Неназваний вимір порожній. Значення, невідоме каталогу, не порожнє й
      // ні з чим не збігається. Період рівняється як є: обрізає його база, а
      // хибне «не той ключ» лише посилює звірку.
      const keyOf = (row: Values): string | undefined => {
        const key = open.map((field) =>
          Object.hasOwn(row, field) ? row[field] : null
        )
        return key.includes(undefined) ? undefined : canonical(key)
      }
      const changes = new Map(records.map((row) => [keyOf(row), row]))
      const covering = columns.filter((c) => Object.hasOwn(filter, c.name))
      const seen = expected?.map((row) => {
        // Реквізити `filter` нижче зникають, тож чужого ключа сервер уже не
        // побачив би, і бачений запис став би базою іншого. Невідоме каталогу
        // значення (`undefined`) теж чуже, хоч рівність полів має його за `null`.
        const foreign = covering.find(
          (c) =>
            Object.hasOwn(row, c.name) &&
            (row[c.name] === undefined ||
              !sameFieldValue(c, row[c.name], filter[c.name]))
        )
        if (foreign !== undefined)
          throw new DataError(
            "data.perform-payload-invalid",
            what`${on}: a record of expected has another ${ident(foreign.name)} than filter`
          )
        const rest = Object.entries(row).filter(
          ([field]) => !Object.hasOwn(filter, field)
        )
        const key = keyOf(row)
        const change = key === undefined ? undefined : changes.get(key)
        if (change === undefined) return Object.fromEntries(rest)
        const unseen = Object.keys(change).find(
          (field) =>
            !keyNames.has(field) &&
            !Object.hasOwn(filter, field) &&
            row[field] === undefined
        )
        if (unseen !== undefined)
          throw new DataError(
            "data.base-values-incomplete",
            what`${on}: a record changes ${knownField(columns, unseen)}, which expected of the same key does not name`
          )
        return Object.fromEntries(
          rest.filter(
            ([field]) => keyNames.has(field) || Object.hasOwn(change, field)
          )
        )
      })
      return {
        action: "write",
        object: { kind, name },
        mode,
        filter,
        records: [...records],
        ...(seen === undefined ? {} : { expected: seen }),
      }
    })
  )
}

/** What is wrong with the form of `operations`; a JS caller gets past the type. */
function operationsProblem(operations: unknown): What | undefined {
  if (!Array.isArray(operations) || operations.length === 0)
    return what`got no array of operations, or an empty one`
  for (const op of operations as readonly unknown[]) {
    if (!isPlainObject(op)) return what`got an operation that is not an object`
    const mode = REGISTER_WRITE_MODES.find((m) => m === op.mode)
    if (mode === undefined)
      return what`got an operation whose mode is none of replace, merge and keepExisting`
    if (!isPlainObject(op.filter))
      return what`got an operation whose filter is not an object of fields`
    // Забуте `expected` мовчки стерло б чужу правку: те саме правило судить дріт.
    if (expectedRefusalOf({ mode, expected: op.expected }) !== undefined)
      return mode === "keepExisting"
        ? what`got a keepExisting operation with expected`
        : what`got a ${ident(mode)} operation without expected`
    for (const rows of [op.records, op.expected ?? []])
      if (!Array.isArray(rows) || !Array.from(rows).every(isPlainObject))
        return what`got records or expected that is not an array of records, each a plain object`
  }
  return undefined
}

const seal = (operations: Operation[]): CommandPackage =>
  Object.freeze(operations) as unknown as CommandPackage
