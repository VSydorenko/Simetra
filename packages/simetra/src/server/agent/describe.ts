import {
  keyColumnAttribute,
  standardElementId,
  type LocalizedString,
  type MetadataRef,
  type ObjectOperation,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeObject,
  type RuntimeRegister,
  type SearchMode,
} from "simetra/model"
import { operationsOf, verbsOf, type AgentVerb } from "./verbs"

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
  attributes: AgentAttributeDescription[]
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
export interface AgentRegisterField extends AgentColumnDescription {
  role: RuntimeRegister["fields"][number]["role"]
  title?: LocalizedString
  description?: LocalizedString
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
  /** Only for an accumulation register. */
  registerType?: RuntimeRegister["registerType"]
  fields: AgentRegisterField[]
  sources: AgentRegisterSource[]
}

/** A list entry: a register without its fields. */
export interface AgentRegisterSummary {
  register: MetadataRef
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

const labelsOf = (a: RuntimeAttribute) => ({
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
    attributes: o.attributes.map((a) => attributeOf(catalog, a)),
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

export function describeRegister(
  catalog: RuntimeCatalog,
  r: RuntimeRegister
): AgentRegisterDescription {
  return {
    register: refOf(r),
    kindLabel: r.kindLabel,
    ...(r.registerType === undefined ? {} : { registerType: r.registerType }),
    fields: r.fields.map((f) => ({
      ...columnOf(catalog, f),
      role: f.role,
      ...labelsOf(f),
    })),
    sources: [
      ...(["records", "movements"] as const).flatMap((source) => {
        const table = r[source]
        return table === undefined ? [] : [sourceOf(catalog, source, [], table)]
      }),
      ...r.virtualTables.map((table) =>
        sourceOf(catalog, { virtualTable: table.kind }, table.parameters, table)
      ),
    ],
  }
}

export const summarizeRegister = (
  r: RuntimeRegister
): AgentRegisterSummary => ({ register: refOf(r) })
