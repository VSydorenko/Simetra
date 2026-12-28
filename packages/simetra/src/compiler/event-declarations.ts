import {
  KIND_REGISTRY,
  deletionMarkColumn,
  effectiveSaveMode,
  keyColumn,
  standardLogicalName,
  type AttributeCase,
  type MetadataRef,
  type ObjectEvent,
  type PhysicalTable,
  type SaveMode,
} from "simetra/model"
import { diagnostic, type Diagnostic } from "./diagnostics"
import { loadsLazily } from "./entity-fields"
import { commandWriteColumns, roleFixedColumns } from "./rights/command-columns"
import { findStandardColumn, transitionWrittenOf } from "./standard-column"
import type { FilesStageResult, ParsedObject } from "./stages/files"
import { mainTableIn } from "./stages/model"

/**
 * Оголошення `events` (спека життєвого циклу §5.5): подію оголошують раз, поруч лежить модуль, а `whenChanged` називає лише те, що
 * людина пише в картці.
 */
export function checkObjectEvents(
  objects: readonly ParsedObject[],
  moduleFiles: FilesStageResult["moduleFiles"],
  tables: readonly PhysicalTable[],
  style: AttributeCase
): Diagnostic[] {
  const modules = new Set(moduleFiles.map((m) => m.ownerFile))
  return objects.flatMap((object) => {
    const events = (object.data as { events?: ObjectEvent[] }).events ?? []
    if (events.length === 0) return []
    const params = { kind: object.kind, object: object.name }
    const found: Diagnostic[] = []
    if (!modules.has(object.file)) {
      found.push(
        diagnostic("events.module-missing", object.file, "/events", {
          ...params,
          file: object.file.replace(/\.meta\.json$/, ".module.ts"),
        })
      )
    }
    const seen = new Set<string>()
    let writable: ReadonlySet<string> | undefined
    events.forEach(({ event, whenChanged }, index) => {
      const pointer = `/events/${index}`
      if (seen.has(event)) {
        found.push(
          diagnostic("events.duplicate", object.file, `${pointer}/event`, {
            ...params,
            event,
          })
        )
      }
      seen.add(event)
      if (whenChanged === undefined) return
      const mode = effectiveSaveMode(
        object.kind,
        object.data as { saveMode?: SaveMode }
      )
      if (mode === "autosave") {
        found.push(
          diagnostic(
            "events.when-changed-autosave",
            object.file,
            `${pointer}/whenChanged`,
            params
          )
        )
      }
      writable ??= writablePaths(object, tables, style)
      whenChanged.forEach((path, at) => {
        if (writable!.has(path)) return
        found.push(
          diagnostic(
            "events.when-changed",
            object.file,
            `${pointer}/whenChanged/${at}`,
            { ...params, path }
          )
        )
      })
    })
    return found
  })
}

/**
 * Шляхи, які може змінити людина: нелінивий реквізит шапки, стандартний
 * реквізит, який пише команда (той самий факт, що й поколонковий грант), і
 * реквізит оголошеної ТЧ. Ключ, власник і номер рядка ТЧ змін не мають.
 */
function writablePaths(
  object: ParsedObject,
  tables: readonly PhysicalTable[],
  style: AttributeCase
): ReadonlySet<string> {
  const data = object.data as {
    attributes?: { name: string; type: string; load?: "eager" | "lazy" }[]
    tabularSections?: { name: string; attributes: { name: string }[] }[]
  }
  const paths = new Set<string>()
  for (const attribute of data.attributes ?? []) {
    if (!loadsLazily(attribute.load, attribute.type)) paths.add(attribute.name)
  }
  for (const section of data.tabularSections ?? []) {
    for (const attribute of section.attributes) {
      paths.add(`${section.name}.${attribute.name}`)
    }
  }
  // Події мають лише види з таблицею, а модель з помилками сюди не доходить.
  const table = mainTableIn(tables, object.id!)!
  const kind = KIND_REGISTRY[object.kind]
  const users = kind.catalogRole?.(object.data) === "users"
  const { base, update } = commandWriteColumns(table, {
    attributeCase: style,
    main: true,
    users,
    fixed: roleFixedColumns(object),
    recordSet: undefined,
  })
  // Вставки «Користувачів» команда не має: їх створює провізія.
  const written = new Set(
    [...(users ? [] : base), ...update].map((c) => c.name)
  )
  const excluded = new Set([
    ...transitionWrittenOf(object, table, style),
    ...[keyColumn(false), deletionMarkColumn()].flatMap(
      (def) => findStandardColumn(table, def, style)?.name ?? []
    ),
  ])
  for (const def of kind.standardColumns(object.data, undefined)) {
    const column = findStandardColumn(table, def, style)?.name
    // Лінивий стандартний реквізит є лише в ролі без ключа `events`.
    if (column === undefined) continue
    if (written.has(column) && !excluded.has(column)) {
      paths.add(standardLogicalName(def, style))
    }
  }
  return paths
}

/**
 * Оголошення `basedOn` (спека життєвого циклу §5.5): джерело має картку, назване раз,
 * а значення з нього переносить `filling`.
 */
export function checkBasedOn(objects: readonly ParsedObject[]): Diagnostic[] {
  return objects.flatMap((object) => {
    const { basedOn, events } = object.data as {
      basedOn?: readonly MetadataRef[]
      events?: readonly ObjectEvent[]
    }
    if (basedOn === undefined) return []
    const params = { kind: object.kind, object: object.name }
    // «Користувачів» створює провізія, а не форма: оголошувати їм нічого.
    if (KIND_REGISTRY[object.kind].catalogRole?.(object.data) === "users")
      return [
        diagnostic("file.unknown-key", object.file, "/basedOn", {
          key: "basedOn",
          kind: object.kind,
        }),
      ]
    const seen = new Set<string>()
    const found = basedOn.flatMap(({ kind, name }, index) => {
      const ref = `${kind}.${name}`
      const repeated = seen.has(ref)
      seen.add(ref)
      const at = (code: "based-on.duplicate" | "based-on.source-kind") =>
        diagnostic(code, object.file, `/basedOn/${index}`, {
          ...params,
          sourceKind: kind,
          source: name,
        })
      if (repeated) return [at("based-on.duplicate")]
      return KIND_REGISTRY[kind].presentation === true
        ? []
        : [at("based-on.source-kind")]
    })
    return events?.some(({ event }) => event === "filling") === true
      ? found
      : [
          ...found,
          diagnostic(
            "based-on.filling-missing",
            object.file,
            "/basedOn",
            params
          ),
        ]
  })
}
