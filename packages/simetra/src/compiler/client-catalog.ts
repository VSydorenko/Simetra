import {
  clientCatalogSchema,
  type CatalogEntry,
  type CatalogEntryAttribute,
  type CatalogEntryRegister,
  type CatalogEntryReport,
  type CatalogEntrySection,
  type ClientCatalog,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeObject,
  type RuntimeRegister,
  type RuntimeReport,
  type RuntimeSection,
} from "simetra/model"
import type { CompiledModel } from "./compile"
import { interfaceSection } from "./interface/section"
import { present } from "./present"

// Поля перелічено явно, а не відкинуто серверні: нове поле запису рантайму
// не потрапляє до клієнта, доки його не названо тут
// (`docs/architecture/data-read.md` «Дві форми»).
const attributeOf = (a: RuntimeAttribute): CatalogEntryAttribute => ({
  ...present("id", a.id),
  name: a.name,
  ...present("title", a.title),
  column: a.column,
  type: a.type,
  ...present("array", a.array),
  required: a.required,
  ...present("notNull", a.notNull),
  ...present("requiredOnPost", a.requiredOnPost),
  ...present("requiredForItem", a.requiredForItem),
  ...present("notNullForItem", a.notNullForItem),
  ...present("positive", a.positive),
  ...present("nonNegative", a.nonNegative),
  ...present("minValue", a.minValue),
  ...present("maxValue", a.maxValue),
  ...present("total", a.total),
  ...present("autonumber", a.autonumber),
  ...present("autotime", a.autotime),
  ...present("maxLength", a.maxLength),
  ...present("precision", a.precision),
  ...present("scale", a.scale),
  insert: a.insert,
  update: a.update,
  ...present("generated", a.generated),
  ...present("copy", a.copy),
  ...present("service", a.service),
  ...present("identifier", a.identifier),
  ...present("enumValues", a.enumValues),
  ...present("pair", a.pair),
  ...present("ref", a.ref),
  ...present("choice", a.choice),
  ...present("load", a.load),
  ...present("maxBytes", a.maxBytes),
  ...present("defaultValue", a.defaultValue),
})

const sectionOf = (s: RuntimeSection): CatalogEntrySection => ({
  id: s.id,
  name: s.name,
  ...present("title", s.title),
  table: s.table,
  key: s.key,
  keyName: s.keyName,
  parent: s.parent,
  parentName: s.parentName,
  lineNumber: s.lineNumber,
  lineNumberName: s.lineNumberName,
  parentConstraint: s.parentConstraint,
  attributes: s.attributes.map(attributeOf),
})

/** Цілі, чиє `basedOn` називає об'єкт: зворотний перелік для команди картки. */
const basisOf = (source: string, objects: readonly RuntimeObject[]) => {
  const targets = objects.filter((o) => o.basedOn?.includes(source) === true)
  return targets.length === 0 ? undefined : targets.map(({ id }) => id)
}

const entryOf = (
  o: RuntimeObject,
  objects: readonly RuntimeObject[]
): CatalogEntry => ({
  id: o.id,
  name: o.name,
  ...present("title", o.title),
  kind: o.kind,
  ...present("role", o.role),
  kindLabel: o.kindLabel,
  table: o.table,
  key: o.key,
  keyName: o.keyName,
  versionColumn: o.versionColumn,
  versionName: o.versionName,
  ...present("scopeKindId", o.scopeKindId),
  ...present("scopeKindName", o.scopeKindName),
  ...present("scopeColumn", o.scopeColumn),
  ...present("creatorMembership", o.creatorMembership),
  ...present("rootCreate", o.rootCreate),
  ...present("operationFacts", o.operationFacts),
  kernelHash: o.kernelHash,
  signal: o.signal,
  ...present("publicRead", o.publicRead),
  ...present("storage", o.storage),
  ...present("rights", o.rights),
  ...present("presentation", o.presentation),
  ...present("search", o.search),
  saveMode: o.saveMode,
  ...present("filling", o.filling),
  ...present("basisOf", basisOf(o.id, objects)),
  attributes: o.attributes.map(attributeOf),
  tabularSections: o.tabularSections.map(sectionOf),
})

const registerTableOf = (t: NonNullable<RuntimeRegister["records"]>) => ({
  columns: t.columns.map(attributeOf),
  key: t.key,
})

// Запис регістра: спільна частина без імен функцій SQL — у клієнта їх немає.
const registerOf = (r: RuntimeRegister): CatalogEntryRegister => ({
  id: r.id,
  kind: r.kind,
  name: r.name,
  kindLabel: r.kindLabel,
  ...present("title", r.title),
  ...present("registerType", r.registerType),
  ...present("periodicity", r.periodicity),
  ...present("scopeKind", r.scopeKind),
  fields: r.fields.map((f) => ({ ...attributeOf(f), role: f.role })),
  ...present("records", r.records && registerTableOf(r.records)),
  ...present("movements", r.movements && registerTableOf(r.movements)),
  virtualTables: r.virtualTables.map((t) => ({
    kind: t.kind,
    parameters: t.parameters,
    columns: t.columns.map(attributeOf),
    key: t.key,
  })),
  readHash: r.readHash,
  signal: r.signal,
  ...present("publicRead", r.publicRead),
  ...present("rights", r.rights),
  ...present("kernelHash", r.kernelHash),
})

// Звіт без колонок SQL, віртуальної таблиці, ознаки публічного читання й
// описів.
const reportOf = (r: RuntimeReport): CatalogEntryReport => ({
  id: r.id,
  name: r.name,
  ...present("title", r.title),
  kindLabel: r.kindLabel,
  ...present("scopeKind", r.scopeKind),
  quickSettings: r.quickSettings,
  readHash: r.readHash,
  sources: r.sources.map((s) => ({
    id: s.id,
    name: s.name,
    register: s.register,
  })),
  fields: r.fields.map((f) => ({
    id: f.id,
    name: f.name,
    ...present("title", f.title),
    ...present("replaces", f.replaces),
    ...("computed" in f
      ? {
          computed: {
            of: f.computed.of,
            attribute: attributeOf(f.computed.attribute),
          },
        }
      : {
          from: f.from.map(({ source, attribute, dimension, through }) => ({
            source,
            attribute,
            ...present("dimension", dimension),
            ...present(
              "through",
              through?.map((step) => ({
                object: step.object,
                attribute: step.attribute,
              }))
            ),
          })),
        }),
  })),
  measures: r.measures.map((m) =>
    "formula" in m
      ? {
          id: m.id,
          name: m.name,
          ...present("title", m.title),
          ...present("replaces", m.replaces),
          formula: m.formula,
          ...present("scale", m.scale),
        }
      : {
          id: m.id,
          name: m.name,
          ...present("title", m.title),
          ...present("replaces", m.replaces),
          source: m.source,
          resource: m.resource,
          value: m.value,
          ...present("onlyBy", m.onlyBy),
        }
  ),
  variants: r.variants.map((v) => ({
    id: v.id,
    name: v.name,
    ...present("title", v.title),
    period: v.period,
    parts: v.parts,
    screen: v.screen,
    view: v.view,
    format: v.format,
    measures: v.measures,
    ...present("filters", v.filters),
    ...present("order", v.order),
  })),
})

/**
 * The client catalog: each entry of the runtime catalog projected onto the
 * shared part, in the runtime order, and the `interface` section of the model
 * (`docs/architecture/client-data.md` «Клієнтський каталог»). `runtime` is
 * the runtime catalog of the same `model`.
 */
export function buildClientCatalog(
  runtime: RuntimeCatalog,
  model: CompiledModel
): ClientCatalog {
  const objects = runtime.objects.map((o) => entryOf(o, runtime.objects))
  // Каталог бачить кожен браузер: ключ поза схемою — помилка збірки, а не
  // витік, навіть усередині значення, скопійованого цілим.
  return clientCatalogSchema.parse({
    format: runtime.format,
    snapshotHash: runtime.snapshotHash,
    sortLanguage: runtime.sortLanguage,
    timezone: runtime.timezone,
    // З моделі, а не з каталогу рантайму: сервер ні мови, ні назви застосунку не читає.
    defaultLocale: model.project.defaultLocale,
    application: {
      name: model.project.name,
      ...present("title", model.project.title),
    },
    ...present("rightsSnapshot", runtime.rightsSnapshot),
    ...present("invitations", runtime.invitations),
    ...present("adoptedFacts", runtime.adoptedFacts),
    ...present("roles", runtime.roles),
    ...present("rightsSets", runtime.rightsSets),
    ...present("registers", runtime.registers?.map(registerOf)),
    ...present("reports", runtime.reports?.map(reportOf)),
    objects,
    ...present("interface", interfaceSection(model, runtime.objects)),
  } satisfies ClientCatalog)
}
