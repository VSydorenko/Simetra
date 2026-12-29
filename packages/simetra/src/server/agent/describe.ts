import {
  formulaMeasures,
  isWritableRegister,
  keyColumnAttribute,
  recordKeyOf,
  REPORT_COMPUTED_FIELDS_MAX,
  REPORT_COMPUTED_OBJECTS_MAX,
  REPORT_PATH_MAX,
  REPORT_PERIOD_STEPS,
  REPORT_STANDARD_FIELDS,
  reportRecorderInCatalog,
  reportRef,
  reportFields,
  reportStandardColumns,
  reportVariantSettings,
  standardElementId,
  type LocalizedString,
  type MetadataRef,
  type ObjectOperation,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeObject,
  type ReportRequestSettings,
  type RuntimeRegister,
  type RuntimeReport,
  type ReportPeriodStep,
  type SearchMode,
  type WritableRegister,
} from "simetra/model"
import { operationsOf, registerVerbs, verbsOf, type AgentVerb } from "./verbs"

/** A name with the form of its values: what a filter needs. */
export interface AgentColumnDescription {
  name: string
  type: string
  array?: true
  enumValues?: { name: string; label: string; title?: LocalizedString }[]
  /** The target of a single-target `Ref`. */
  ref?: MetadataRef
  /** The targets of a polymorphic `Ref` (`allowedTypes`). */
  allowedTypes?: MetadataRef[]
}

/** An attribute in a description: what an agent needs to build a query and values. */
export interface AgentAttributeDescription extends AgentColumnDescription {
  required: boolean
  /** Posting refuses an empty value; a draft may lack it. */
  requiredOnPost?: true
  /** Of a catalog with folders: an item needs a value, a folder never has one. */
  requiredForItem?: true
  maxLength?: number
  /**
   * The digits of a `Numeric`: at most `scale` after the point and
   * `precision - scale` before it (no `scale` means 0). The write refuses an
   * extra digit, it does not round; trailing zeros are not extra.
   */
  precision?: number
  scale?: number
  /**
   * The size limit of a value: UTF-8 bytes of its JSON form, an array as a
   * whole. The write refuses a larger value (`too-large`).
   */
  maxBytes?: number
  /** The bounds of a number; the write refuses a value outside them. */
  positive?: true
  nonNegative?: true
  minValue?: number | string
  maxValue?: number | string
  /** The system gives the value when the attribute is empty. */
  autonumber?: true
  /**
   * The date of a document. Omit it on create for the current time, or give a
   * day `YYYY-MM-DD`: the system chooses the time after the last document of
   * that day. A full moment with an offset is kept as it is.
   */
  autotime?: true
  /**
   * The condition on the target of `ref`: `attribute` of the target equals the
   * own `from`, otherwise the write is refused `choice.mismatch`. `header` —
   * `from` of a tabular section attribute is in the header, not in the row. An
   * empty `from` sets no condition.
   */
  choice?: RuntimeAttribute["choice"]
  /** May be set on create / on update. */
  insert: boolean
  update: boolean
  generated?: true
  title?: LocalizedString
  description?: LocalizedString
}

/** An attribute of the header: a path of a report field goes through it. */
export interface AgentObjectAttribute extends AgentAttributeDescription {
  /** The name of the attribute in a path of a report field. */
  id?: string
}

export interface AgentObjectDescription {
  object: MetadataRef
  kindLabel: string
  title?: LocalizedString
  description?: LocalizedString
  /** The logical name of the row key and the presentation attribute. */
  key: string
  presentation?: string
  /**
   * What to search the object by: names of `attributes`, and the mode. A text
   * attribute takes the operator of the mode, a number only `eq`.
   */
  search?: { fields: string[]; mode: SearchMode }
  /** Only a catalog with folders: what a folder is and what the server refuses. */
  folders?: string
  attributes: AgentObjectAttribute[]
  tabularSections: {
    name: string
    title?: LocalizedString
    attributes: AgentAttributeDescription[]
  }[]
  verbs: AgentVerb[]
  operations: ObjectOperation[]
}

/** A list entry: an object without its fields. */
export interface AgentObjectSummary {
  object: MetadataRef
  title?: LocalizedString
  description?: LocalizedString
  verbs: AgentVerb[]
  operations: ObjectOperation[]
}

/** A register field: a dimension, a resource or an attribute. */
export interface AgentRegisterField extends AgentAttributeDescription {
  role: RuntimeRegister["fields"][number]["role"]
}

/** What the operation `write` of a register needs beside its `fields`. */
export interface AgentRegisterWrite {
  /**
   * The scope attribute, the only one that must stand in `filter`; `ref` is
   * the object whose row gives its value. None in a register without a scope.
   */
  scope?: AgentColumnDescription
  /** The attributes that name one record together. */
  key: string[]
  /** The attributes of `key` whose empty value the write refuses. */
  required: string[]
  /** Only of a periodic register: the form of `period` and how it is stored. */
  period?: string
}

/** One `source` of a register read. */
export interface AgentRegisterSource {
  /** The value of `source` in a query; `parameters` are its other keys. */
  source:
    | "records"
    | "movements"
    | { virtualTable: RuntimeRegister["virtualTables"][number]["kind"] }
  parameters: RuntimeRegister["virtualTables"][number]["parameters"]
  /** The names a query over the source may use. */
  columns: AgentColumnDescription[]
  /** The columns that tell the rows of the source apart, by logical name. */
  key: string[]
}

export interface AgentRegisterDescription {
  register: MetadataRef
  kindLabel: string
  title?: LocalizedString
  /** Only for an accumulation register. */
  registerType?: RuntimeRegister["registerType"]
  /** Only for an information register. */
  periodicity?: RuntimeRegister["periodicity"]
  fields: AgentRegisterField[]
  sources: AgentRegisterSource[]
  /** Only of a register with the operation `write`. */
  write?: AgentRegisterWrite
}

/** A list entry: a register without its fields. */
export interface AgentRegisterSummary {
  register: MetadataRef
  title?: LocalizedString
  /** Only of a register with the operation `write`. */
  verbs?: AgentVerb[]
  operations?: ObjectOperation[]
}

/** What a field, a measure and a variant of a report share. */
interface AgentReportElement {
  /** The value the `report` tool takes. */
  id: string
  name: string
  title?: LocalizedString
  description?: LocalizedString
}

/**
 * A field to group and to filter by, with the form of its values. Beside the
 * declared fields a report has `period` and `recorder` (the document).
 */
export type AgentReportField = AgentReportElement &
  Omit<AgentColumnDescription, "name"> & {
    /** Of `period`: a group by it names one of these as its `step`. */
    steps?: readonly ReportPeriodStep[]
    /**
     * The code of the application computes the value for the object at `of`, a
     * field or a path; no path goes on after this field.
     */
    computed?: { of: string; rule: string }
  }

/** A dimension of the register: the first name of a path to a field. */
export interface AgentReportRoot extends AgentColumnDescription {
  id: string
}

export interface AgentReportMeasure extends AgentReportElement {
  /** The resource it sums and which value of it: `opening`, `receipt`, … */
  resource?: string
  value?: string
  /** `id` of the fields a row must be grouped by, or a filter must hold to one value; otherwise `notApplicable`. */
  onlyBy?: string[]
  /** `id` of the measures a computed measure is made of. */
  computedFrom?: string[]
}

export interface AgentReportDescription {
  report: MetadataRef
  title?: LocalizedString
  description?: LocalizedString
  /** The registers the numbers come from. */
  registers: MetadataRef[]
  fields: AgentReportField[]
  /** What a path begins with: a field that is not among `fields`. */
  roots: AgentReportRoot[]
  /** How to build a path. */
  path: string
  measures: AgentReportMeasure[]
  /** `settings` is the value of `settings` of the `report` tool. */
  variants: (AgentReportElement & { settings: ReportRequestSettings })[]
}

/** A list entry: a report without its fields. */
export interface AgentReportSummary {
  report: MetadataRef
  title?: LocalizedString
  description?: LocalizedString
}

const refOf = (o: { kind: RuntimeObject["kind"]; name: string }) => ({
  kind: o.kind,
  name: o.name,
})

// Явний перелік полів, а не відфільтрована копія: нове поле `RuntimeObject`
// (функції ядра, контексти, обмеження, членство) не виходить назовні само.
function columnOf(
  catalog: RuntimeCatalog,
  a: RuntimeAttribute
): AgentColumnDescription {
  const target =
    a.ref === undefined
      ? undefined
      : catalog.objects.find((o) => o.id === a.ref!.object)
  return {
    name: a.name,
    type: a.type,
    ...(a.array === undefined ? {} : { array: a.array }),
    ...(a.enumValues === undefined
      ? {}
      : {
          enumValues: a.enumValues.map(({ name, label, title }) => ({
            name,
            label,
            ...(title === undefined ? {} : { title }),
          })),
        }),
    ...(target === undefined ? {} : { ref: refOf(target) }),
    ...(a.pair === undefined
      ? {}
      : { allowedTypes: a.pair.targets.map((t) => t.object) }),
  }
}

const labelsOf = (a: Pick<RuntimeAttribute, "title" | "description">) => ({
  ...(a.title === undefined ? {} : { title: a.title }),
  ...(a.description === undefined ? {} : { description: a.description }),
})

function attributeOf(
  catalog: RuntimeCatalog,
  a: RuntimeAttribute
): AgentAttributeDescription {
  return {
    ...columnOf(catalog, a),
    required: a.required,
    ...(a.requiredOnPost === undefined
      ? {}
      : { requiredOnPost: a.requiredOnPost }),
    ...(a.requiredForItem === undefined
      ? {}
      : { requiredForItem: a.requiredForItem }),
    ...(a.maxLength === undefined ? {} : { maxLength: a.maxLength }),
    ...(a.precision === undefined ? {} : { precision: a.precision }),
    ...(a.scale === undefined ? {} : { scale: a.scale }),
    ...(a.maxBytes === undefined ? {} : { maxBytes: a.maxBytes }),
    ...(a.positive === undefined ? {} : { positive: a.positive }),
    ...(a.nonNegative === undefined ? {} : { nonNegative: a.nonNegative }),
    ...(a.minValue === undefined ? {} : { minValue: a.minValue }),
    ...(a.maxValue === undefined ? {} : { maxValue: a.maxValue }),
    ...(a.autonumber === undefined ? {} : { autonumber: a.autonumber }),
    ...(a.autotime === undefined ? {} : { autotime: a.autotime }),
    ...(a.choice === undefined ? {} : { choice: a.choice }),
    insert: a.insert,
    update: a.update,
    ...(a.generated === undefined ? {} : { generated: a.generated }),
    ...labelsOf(a),
  }
}

/** The rule of folders in the names of this catalog; none — no folders. */
function foldersOf(o: RuntimeObject): string | undefined {
  const named = (logicalName: string) => {
    const id = standardElementId(o.id, { logicalName })
    return o.attributes.find((a) => a.id === id)?.name
  }
  const flag = named("isFolder")
  return flag === undefined
    ? undefined
    : `A row with ${flag} = true is a folder that groups rows, any other is an item. Set ${flag} only in create: it never changes. Only a folder can be the ${named("parent")} of a row. A folder has only the standard attributes: give it no attribute of the application and no lines of a tabular section.`
}

export function describeObject(
  catalog: RuntimeCatalog,
  o: RuntimeObject
): AgentObjectDescription {
  const folders = foldersOf(o)
  return {
    object: refOf(o),
    kindLabel: o.kindLabel,
    ...(o.title === undefined ? {} : { title: o.title }),
    ...(o.description === undefined ? {} : { description: o.description }),
    key: o.keyName,
    ...(o.presentation === undefined
      ? {}
      : { presentation: o.presentation.attribute }),
    ...(o.search === undefined
      ? {}
      : { search: { fields: o.search.fields, mode: o.search.mode } }),
    ...(folders === undefined ? {} : { folders }),
    attributes: o.attributes.map((a) => ({
      ...(a.id === undefined ? {} : { id: a.id }),
      ...attributeOf(catalog, a),
    })),
    tabularSections: o.tabularSections.map((s) => ({
      name: s.name,
      ...(s.title === undefined ? {} : { title: s.title }),
      attributes: s.attributes.map((a) => attributeOf(catalog, a)),
    })),
    verbs: verbsOf(o),
    operations: operationsOf(o),
  }
}

export function summarizeObject(o: RuntimeObject): AgentObjectSummary {
  return {
    object: refOf(o),
    ...(o.title === undefined ? {} : { title: o.title }),
    ...(o.description === undefined ? {} : { description: o.description }),
    verbs: verbsOf(o),
    operations: operationsOf(o),
  }
}

function sourceOf(
  catalog: RuntimeCatalog,
  source: AgentRegisterSource["source"],
  parameters: AgentRegisterSource["parameters"],
  table: { columns: readonly RuntimeAttribute[]; key: readonly string[] }
): AgentRegisterSource {
  return {
    source,
    parameters,
    columns: table.columns.map((c) => columnOf(catalog, c)),
    // Ключ каталогу — колонки бази, а запит знає лише логічні назви; пара
    // дає дві колонки й один реквізит.
    key: [
      ...new Set(
        table.key.flatMap(
          (column) => keyColumnAttribute(table.columns, column)?.name ?? []
        )
      ),
    ],
  }
}

/**
 * Носій скоупу з ціллю — коренем виду скоупу: сама колонка цілі не несе, а
 * агент шукає `id` скоупу читанням того об'єкта.
 */
function scopeColumnOf(
  catalog: RuntimeCatalog,
  carrier: RuntimeAttribute,
  scopeKind: RuntimeRegister["scopeKind"]
): AgentColumnDescription {
  const root = catalog.objects.find(
    (o) => o.scopeKindId === scopeKind && o.rights?.root !== undefined
  )
  return {
    ...columnOf(catalog, carrier),
    ...(root === undefined ? {} : { ref: refOf(root) }),
  }
}

/** Поле `period` словами: форма значення й те, що з ним зробить ядро. */
const periodRule = (
  { timezone }: RuntimeCatalog,
  r: WritableRegister,
  { name }: RuntimeAttribute
): string =>
  `${name} takes a full moment with an offset, such as 2026-03-05T10:00:00Z; a day without a time is refused. The write stores the start of the ${r.periodicity} that holds the moment, in the time zone ${timezone}, so two moments of one ${r.periodicity} are one record. A read returns that start in UTC and compares ${name} exactly: read by a range (gte, lt) or without ${name}, not by eq on another moment.`

function writeOf(
  catalog: RuntimeCatalog,
  r: WritableRegister
): AgentRegisterWrite {
  const { attributes, carrier, period, required } = recordKeyOf(r)
  return {
    ...(carrier === undefined
      ? {}
      : { scope: scopeColumnOf(catalog, carrier, r.scopeKind) }),
    key: attributes.map((a) => a.name),
    required: required.map((a) => a.name),
    ...(period === undefined ? {} : { period: periodRule(catalog, r, period) }),
  }
}

export function describeRegister(
  catalog: RuntimeCatalog,
  r: RuntimeRegister
): AgentRegisterDescription {
  return {
    register: refOf(r),
    kindLabel: r.kindLabel,
    ...(r.title === undefined ? {} : { title: r.title }),
    ...(r.registerType === undefined ? {} : { registerType: r.registerType }),
    ...(r.periodicity === undefined ? {} : { periodicity: r.periodicity }),
    fields: r.fields.map((f) => ({ ...attributeOf(catalog, f), role: f.role })),
    sources: [
      ...(["records", "movements"] as const).flatMap((source) => {
        const table = r[source]
        return table === undefined ? [] : [sourceOf(catalog, source, [], table)]
      }),
      ...r.virtualTables.map((table) =>
        sourceOf(catalog, { virtualTable: table.kind }, table.parameters, table)
      ),
    ],
    ...(isWritableRegister(r) ? { write: writeOf(catalog, r) } : {}),
  }
}

export const summarizeRegister = (
  r: RuntimeRegister
): AgentRegisterSummary => ({
  register: refOf(r),
  ...(r.title === undefined ? {} : { title: r.title }),
  ...(isWritableRegister(r)
    ? { verbs: registerVerbs(), operations: operationsOf(r) }
    : {}),
})

export const summarizeReport = (r: RuntimeReport): AgentReportSummary => ({
  report: reportRef(r),
  ...labelsOf(r),
})

const PATH_RULE =
  `Beside \`fields\` a report groups, filters and orders by any path \`<id of a root>/<attribute id>/…\`, 1 to ${REPORT_PATH_MAX} ids joined by "/": ` +
  "take a root, call describe with the `object` its `ref` names, take the `id` of an attribute there, and go on from that attribute the same way. " +
  "Every name but the last must have a `ref` (one kind of target); an attribute with `allowedTypes` may only be the last. " +
  "The value is the present one in the card. `period`, `recorder` and the scope begin no path. " +
  "A path of a declared field is that field: the answer names it by its `id`."

const COMPUTED_RULE =
  `The code of the application computes this field for each object the path \`of\` leads to. A report takes at most ${REPORT_COMPUTED_FIELDS_MAX} such fields and ${REPORT_COMPUTED_OBJECTS_MAX} objects for each: ` +
  "with more objects filter the report or the part by `of` or by a path that goes on from it; a filter by this field, or one of a field in the tree, does not lower the number. No path goes on after it."

export function describeReport(
  catalog: RuntimeCatalog,
  r: RuntimeReport
): AgentReportDescription {
  const registers = r.sources.map(({ register }) =>
    catalog.registers!.find((x) => x.id === register)!
  )
  // Форма значення — та, за якою запит судить групи й відбори поля.
  const columns = reportFields(r, registers[0]!, catalog.objects)
  const columnForm = ({ id }: RuntimeReport["fields"][number]) => {
    const column = columns.get(id)
    if (column === undefined) return undefined
    return column.column === r.sources[0]!.scopeColumn
      ? scopeColumnOf(catalog, column, registers[0]!.scopeKind)
      : columnOf(catalog, column)
  }
  const element = (e: AgentReportElement): AgentReportElement => ({
    id: e.id,
    name: e.name,
    ...labelsOf(e),
  })
  // Стандартних полів в оголошенні звіту немає: `id` виводиться з `id` звіту,
  // а форма — з колонки оборотів за періодом. `recorder`, який запит відхилив
  // би, не названо.
  const standard = reportStandardColumns(registers[0]!)
  const available = reportRecorderInCatalog(catalog, registers[0]!)
  const standardFields = REPORT_STANDARD_FIELDS.filter(
    (name) => name !== "recorder" || available
  ).map((name): AgentReportField => ({
    ...columnOf(catalog, standard[name]),
    id: standardElementId(r.id, { logicalName: name }),
    name,
    ...labelsOf(standard[name]),
    ...(name === "period" ? { steps: REPORT_PERIOD_STEPS } : {}),
  }))
  return {
    ...summarizeReport(r),
    registers: registers.map(refOf),
    fields: [
      // Поле без колонки в джерелі запит відхиляє, тож його й не названо.
      ...r.fields.flatMap((field) => {
        const form = columnForm(field)
        if (form === undefined) return []
        const computed =
          "computed" in field
            ? { computed: { of: field.computed.of, rule: COMPUTED_RULE } }
            : {}
        return [{ ...form, ...element(field), ...computed }]
      }),
      ...standardFields,
    ],
    // Ресурс, реквізит і вимір, за яким не групують, коренем не є: каже це той
    // самий розв'язувач, яким запит судить шлях.
    roots: registers[0]!.fields.flatMap(({ id }) => {
      const column = id === undefined ? undefined : columns.get(id)
      return id === undefined || column === undefined
        ? []
        : [{ id, ...columnOf(catalog, column) }]
    }),
    path: PATH_RULE,
    measures: r.measures.map((measure) => {
      if ("formula" in measure)
        return {
          ...element(measure),
          // Ім'я у формулі може стояти двічі.
          computedFrom: [...new Set(formulaMeasures(measure.formula))],
        }
      const at = r.sources.findIndex(({ id }) => id === measure.source)
      const resource = registers[at]?.fields.find(
        ({ id }) => id === measure.resource
      )
      return {
        ...element(measure),
        ...(resource === undefined ? {} : { resource: resource.name }),
        value: measure.value,
        ...(measure.onlyBy === undefined ? {} : { onlyBy: measure.onlyBy }),
      }
    }),
    variants: r.variants.map((variant) => ({
      ...element(variant),
      settings: reportVariantSettings(variant),
    })),
  }
}
