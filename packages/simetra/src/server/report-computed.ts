import {
  CommandFailure,
  LIMIT_REASONS,
  REPORT_COMPUTED_FAILED,
  REPORT_COMPUTED_OBJECTS_MAX,
  causeOf,
  encodeItemValue,
  reportName,
  reportRef,
  type CommandError,
  type ReportModule,
  type RuntimeAttribute,
} from "simetra/model"
import type { TransactionHandle } from "./db-transaction"
import { callReportField } from "./hook-context"
import {
  prepareLevelObjects,
  type LevelsObjects,
  type ReadStatementRunner,
} from "./read"
import type { ComputedValues } from "./read-balance"
import {
  reportCrossing,
  type ReportComputedField,
  type ReportCrossing,
  type ResolvedReport,
} from "./report"
import {
  reportSource,
  type ReportAccess,
  type ReportMoments,
} from "./report-access"
import { currentUser, type RuntimeState } from "./transaction"

/**
 * Поля звіту, які рахує код застосунку (спека звітів §5.4 «Поле з коду»): перелік
 * видимих об'єктів, виклик коду й суд його відповіді — між суддею звіту й числами,
 * у тій самій транзакції.
 */

/** A refusal at the place of the settings that names the field. */
const refusalAt = (
  { report }: ResolvedReport,
  { path }: ReportComputedField,
  code: "command.invalid" | "command.internal",
  reason: string
): CommandError => ({
  ...{ code, reason, path, pathKind: "structural" },
  object: reportRef(report),
})

/**
 * The module whose functions the request needs; `undefined` — it names no field
 * computed by code. A host without application code refuses, before the database:
 * the numbers without the field would be other numbers.
 */
export function reportModuleOf(
  { reportModules }: Pick<RuntimeState, "reportModules">,
  resolved: ResolvedReport
): ReportModule | undefined {
  const [field] = resolved.computed
  if (field === undefined) return undefined
  if (reportModules === undefined)
    throw new CommandFailure(
      refusalAt(
        resolved,
        field,
        "command.invalid",
        LIMIT_REASONS.reportComputedHost
      )
    )
  // Модуль і функцію кожного поля звірено на старті хоста.
  return reportModules[reportName(resolved.report)]!
}

/** Де частина бере об'єкти поля. */
function objectsOf(
  resolved: ResolvedReport,
  part: number,
  access: ReportAccess,
  moments: ReportMoments
): LevelsObjects {
  const one = resolved.parts[part]!
  const crossings = one.rows.chains.flatMap((row) =>
    one.cols.chains.map((col) => reportCrossing(resolved, one, row, col))
  )
  // Перетини частини читають різні джерела. З рядків дня чи документа об'єкт, чиї
  // рухи місяця погасились, не зникає, а з місячних підсумків — так, тож перелік
  // бере найдрібніше: менший за числа він лишив би об'єкт без значення.
  const cut = (by: string) => (crossing: ReportCrossing) =>
    crossing.time?.periodicity === by
  const source = reportSource(
    crossings.find(cut("recorder")) ??
      crossings.find(cut("day")) ??
      crossings[0]!,
    access,
    moments
  )
  return { ...source, through: resolved.through }
}

/**
 * Видимі об'єкти полів з одним шляхом, одним оператором на всі частини, де ці поля
 * діють; `undefined` — їх більше за межу.
 */
async function idsOf(
  tx: TransactionHandle,
  resolved: ResolvedReport,
  fields: readonly ReportComputedField[],
  access: ReportAccess,
  moments: ReportMoments,
  run: ReadStatementRunner
): Promise<string[] | undefined> {
  const parts = [...new Set(fields.flatMap((field) => field.parts))]
  const { kind, name } = resolved.register
  const prepared = prepareLevelObjects(tx.state.catalog, {
    register: { kind, name },
    parts: parts.map((part) => objectsOf(resolved, part, access, moments)),
    of: fields[0]!.id,
    max: REPORT_COMPUTED_OBJECTS_MAX,
  })
  // Поля й відбори вже звірено з каталогом до бази.
  if ("error" in prepared)
    throw new Error("the read of the objects of a report field was refused")
  const rows = await run(prepared.statement, prepared.object)
  return rows.length > REPORT_COMPUTED_OBJECTS_MAX
    ? undefined
    : rows.map(({ id }) => id as string)
}

/**
 * Відповідь коду як параметри. Копія одна, до суду: геттер чи `Proxy` інакше віддав
 * би базі не те, що звірено.
 */
function judgedValues(
  attribute: RuntimeAttribute,
  ids: readonly string[],
  returned: unknown
): ComputedValues {
  if (!(returned instanceof Map))
    throw new Error(
      "the function returned no Map; build the answer with new Map(), from the asked id to the value"
    )
  // Методом самого `Map`: підклас чи `Proxy` дав би свій.
  const given = new Map<unknown, unknown>(
    Map.prototype.entries.call(returned) as MapIterator<[unknown, unknown]>
  )
  const values = ids.map((id) => {
    const value = given.get(id)
    given.delete(id)
    if (value === undefined || value === null) return null
    const encoded = encodeItemValue(attribute, value, "value", "structural")
    if ("error" in encoded)
      throw new Error(
        `a value is not of the declared type ${attribute.type}; give it as computed.type of the field declares: Numeric is a text, a value of an enumeration is its name`
      )
    return String(encoded.value)
  })
  if (given.size > 0)
    throw new Error(
      "the returned Map has a key outside ids; a key is one of the asked ids, exactly as given, so leave the other objects out"
    )
  return { ids, values }
}

/** Текст причини; відмова запиту коду — з місцем у цьому запиті, без значень. */
function toldCause(cause: unknown): string {
  try {
    if (cause instanceof CommandFailure) {
      const { code, path, reason } = cause.error
      return [
        code,
        ...(path === undefined ? [] : [`at ${path}`]),
        ...(reason === undefined ? [] : [`(${reason})`]),
      ].join(" ")
    }
  } catch {
    // `Proxy`, що кидає, — теж причина: текст дасть `causeOf`.
  }
  return causeOf(cause).message
}

/** Значення одного поля: код і суд його відповіді — один дефект поля. */
function valuesOf(
  tx: TransactionHandle,
  { fields }: ReportModule,
  resolved: ResolvedReport,
  field: ReportComputedField,
  ids: readonly string[]
): Promise<ComputedValues> {
  const { report, columns } = resolved
  const attribute = columns.get(field.id)!
  const error = refusalAt(
    resolved,
    field,
    "command.internal",
    REPORT_COMPUTED_FAILED
  )
  const defect = (cause: unknown) => {
    // Подія журналу несе один текст і один стек, вкладеної причини в ній немає.
    const own = causeOf(cause)
    const failed = new Error(
      `${REPORT_COMPUTED_FAILED}: the function of the field "${field.name}" of ${reportName(report)} failed: ${toldCause(cause)}. ` +
        "It reads with ctx.read and returns a Map from the asked ids to values of the declared type. " +
        `Correct ${field.name} in fields of defineReportModule.`,
      { cause }
    )
    if ("stack" in own && own.stack !== undefined) failed.stack = own.stack
    return failed
  }
  return callReportField(tx, report, { error, defect }, async (ctx) =>
    // Своя копія кожному полю: код міг би змінити перелік сусідові.
    judgedValues(
      attribute,
      ids,
      await fields[field.name]!({ ctx, ids: [...ids] })
    )
  )
}

/**
 * The report with the values of its fields computed by code: every field is asked
 * once, about the objects the reader sees in the parts where it or another field with the
 * same `of` acts: such fields share one list. More than
 * `REPORT_COMPUTED_OBJECTS_MAX` objects in a list are a `command.invalid`; a failure of the code is a
 * `command.internal` at the place of the field.
 */
export async function withComputedValues(
  tx: TransactionHandle,
  module: ReportModule,
  resolved: ResolvedReport,
  access: ReportAccess,
  moments: ReportMoments,
  run: ReadStatementRunner
): Promise<ResolvedReport | { error: CommandError }> {
  const { computed, through } = resolved
  const objects = new Map<string, string[]>()
  for (const of of new Set(computed.map((field) => field.of))) {
    const fields = computed.filter((field) => field.of === of)
    const ids = await idsOf(tx, resolved, fields, access, moments, run)
    if (ids === undefined)
      return {
        error: refusalAt(
          resolved,
          fields[0]!,
          "command.invalid",
          LIMIT_REASONS.reportComputedObjects
        ),
      }
    objects.set(of, ids)
  }
  const values = new Map<string, ComputedValues>()
  for (const field of computed) {
    const ids = objects.get(field.of)!
    // `ctx.user` коду: функцію бази виконує й роль запиту.
    if (ids.length > 0 && tx.user === "") tx.user = await currentUser(tx)
    values.set(
      field.id,
      ids.length === 0
        ? { ids, values: [] }
        : await valuesOf(tx, module, resolved, field, ids)
    )
  }
  return {
    ...resolved,
    through: through.map((one) => {
      const given = values.get(one.attribute.name)
      return given === undefined ? one : { ...one, computed: { values: given } }
    }),
  }
}
