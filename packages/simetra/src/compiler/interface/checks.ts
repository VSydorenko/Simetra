import {
  BUILT_IN_LIST_VIEW,
  isStandardCommandId,
  KIND_REGISTRY,
  standardCommandId,
  filterCollator,
  type CatalogEntry,
  type Presentation,
  type Project,
  type RuntimeCatalog,
  type Subsystem,
} from "simetra/model"
import type { CompiledModel, SourceObject } from "../compile"
import { diagnostic, type Diagnostic } from "../diagnostics"
import { objectTarget } from "../reference-targets"
import { customActionsOf } from "../rights/facts"
import { objectCommands, standardCommands } from "./commands"
import { componentDiagnostics } from "./component-checks"
import { conditionDiagnostics } from "./condition-checks"
import { interfaceDeclarationsOf } from "./declarations"
import {
  formDiagnostics,
  relatedListDiagnostics,
  reportElementDiagnostics,
} from "./form-checks"
import { incomingReferences } from "./related-lists"

// Перевірки оголошень подання, які видно лише з каталогу рантайму: перелік
// стандартних команд виводить компілятор. Читач подання (`objectCommands`)
// хибне оголошення пропускає мовчки, тож відмова мусить бути тут.

type CodeList = keyof NonNullable<Project["interface"]>

const list = (names: Iterable<string>): string => [...names].join(", ")

const commandWord = (action: string, mark: boolean | undefined): string =>
  mark === undefined
    ? `"standard": "${action}"`
    : `"standard": "${action}", "mark": ${mark}`

function codeName(
  project: Project,
  kind: CodeList,
  name: string,
  file: string,
  pointer: string
): Diagnostic[] {
  const declared: readonly string[] = project.interface?.[kind] ?? []
  // Вбудований вид списку не оголошується (схема проєкту це відхиляє).
  if (kind === "listViews" && name === BUILT_IN_LIST_VIEW) return []
  if (declared.includes(name)) return []
  return [
    diagnostic("interface.code-name-undeclared", file, pointer, {
      list: kind,
      name,
      declared: list(declared),
    }),
  ]
}

function objectDiagnostics(
  project: Project,
  object: SourceObject,
  entry: CatalogEntry | undefined
): Diagnostic[] {
  const presentation = (object.data as { presentation?: Presentation })
    .presentation
  if (presentation === undefined) return []
  const found: Diagnostic[] = []
  const names = { kind: object.kind, object: object.name }
  const standard = entry === undefined ? undefined : standardCommands(entry)
  const actions = [
    ...KIND_REGISTRY[object.kind].actions(object.data).map((a) => a.name),
    ...customActionsOf(object).map((a) => a.name),
  ]
  const declared = new Map<string, number>()

  presentation.commands?.forEach((command, index) => {
    const at = `/presentation/commands/${index}`
    if (command.standard !== undefined) {
      const id = standardCommandId(object.id, {
        action: command.standard,
        mark: command.mark,
      })
      const params = {
        ...names,
        command: commandWord(command.standard, command.mark),
      }
      const first = declared.get(id)
      if (first !== undefined) {
        found.push(
          diagnostic(
            "interface.standard-command-duplicate",
            object.file,
            `${at}/standard`,
            { ...params, first: `/presentation/commands/${first}` }
          )
        )
        return
      }
      declared.set(id, index)
      // Без запису каталогу переліку команд немає: об'єкт не йде до клієнта,
      // тож судити нема з чим.
      if (standard !== undefined && !standard.some((c) => c.id === id)) {
        found.push(
          diagnostic(
            "interface.standard-command-unknown",
            object.file,
            `${at}/standard`,
            {
              ...params,
              commands: standard
                .map((c) => commandWord(c.operation, c.mark))
                .join("; "),
            }
          )
        )
      }
      return
    }
    if (command.handler === undefined) return
    found.push(
      ...codeName(
        project,
        "handlers",
        command.handler,
        object.file,
        `${at}/handler`
      )
    )
    if (command.requires !== undefined && !actions.includes(command.requires)) {
      found.push(
        diagnostic(
          "interface.command-requires-unknown",
          object.file,
          `${at}/requires`,
          { ...names, name: command.requires, actions: list(actions) }
        )
      )
    }
  })

  const view = (name: string, pointer: string) =>
    found.push(...codeName(project, "listViews", name, object.file, pointer))
  presentation.list?.views?.forEach((name, i) => {
    view(name, `/presentation/list/views/${i}`)
  })
  presentation.list?.variants?.forEach((variant, i) => {
    if (variant.view !== undefined) {
      view(variant.view, `/presentation/list/variants/${i}/view`)
    }
  })
  return found
}

/**
 * Пункт-регістр, якого немає в каталозі клієнта. Суддя — готовий каталог, а не
 * копія умов його побудови: інакше вони розійшлися б, і пункт мовчки зник би.
 */
function registerItemDiagnostics(
  model: CompiledModel,
  subsystem: SourceObject,
  object: SourceObject,
  registers: ReadonlySet<string>,
  at: string
): Diagnostic[] {
  const contract = model.contracts.registers.find(
    (r) => r.registerId === object.id
  )
  if (contract === undefined || registers.has(object.id)) return []
  return [
    diagnostic(
      "interface.subsystem-register-unread",
      subsystem.file,
      `${at}/object`,
      {
        kind: object.kind,
        name: object.name,
        reason: contract.source === undefined ? "source" : "recorder",
      }
    ),
  ]
}

function subsystemDiagnostics(
  model: CompiledModel,
  subsystem: SourceObject,
  entries: ReadonlyMap<string, CatalogEntry>,
  registers: ReadonlySet<string>
): Diagnostic[] {
  const { items } = subsystem.data as Subsystem
  return (items ?? []).flatMap((item, index): Diagnostic[] => {
    const at = `/items/${index}`
    if (item.type === "page") {
      return codeName(
        model.project,
        "pages",
        item.page,
        subsystem.file,
        `${at}/page`
      )
    }
    if (item.type === "subsystem") return []
    const target = objectTarget(
      subsystem,
      `${at}/object`,
      "subsystem.object",
      model.references
    )
    const object = model.objects.find((o) => o.id === target)
    if (object === undefined) return []
    if (item.type === "object") {
      return registerItemDiagnostics(model, subsystem, object, registers, at)
    }
    const entry = entries.get(object.id)
    // Без запису каталогу стандартних команд не вивести (як і вище). Звіт
    // запису не має ніколи й команд теж: його пункт судить перелік нижче.
    if (
      entry === undefined &&
      KIND_REGISTRY[object.kind].presentation === true &&
      isStandardCommandId(object.id, item.command)
    ) {
      return []
    }
    const commands = objectCommands(object, entry, model.references)
    const command = commands.find((c) => c.id === item.command)
    const removed = command !== undefined && "removed" in command
    if (command !== undefined && !removed) return []
    return [
      diagnostic(
        "interface.subsystem-command-unknown",
        subsystem.file,
        `${at}/command`,
        {
          kind: object.kind,
          object: object.name,
          command: item.command,
          ...(removed ? { reason: "removed" } : {}),
          commands: list(
            commands.filter((c) => !("removed" in c)).map((c) => c.id)
          ),
        }
      ),
    ]
  })
}

/**
 * Цикл вкладеності підсистем: меню з розділів не мало б кінця. Дві батьківські
 * підсистеми одної вкладеної — не цикл. Діагностика стоїть на пункті, що замикає
 * коло на шляху обходу, і називає весь ланцюжок.
 */
function subsystemCycles(
  model: CompiledModel,
  subsystems: readonly SourceObject[]
): Diagnostic[] {
  const byId = new Map(subsystems.map((s) => [s.id, s]))
  const found: Diagnostic[] = []
  const done = new Set<SourceObject>()
  const path: SourceObject[] = []
  const visit = (node: SourceObject) => {
    path.push(node)
    const { items } = node.data as Subsystem
    items?.forEach((item, index) => {
      if (item.type !== "subsystem") return
      const at = `/items/${index}/subsystem`
      const target = objectTarget(
        node,
        at,
        "subsystem.nested",
        model.references
      )
      const next = target === undefined ? undefined : byId.get(target)
      if (next === undefined || done.has(next)) return
      const start = path.indexOf(next)
      if (start === -1) {
        visit(next)
        return
      }
      const cycle = [...path.slice(start), next].map((s) => `"${s.name}"`)
      found.push(
        diagnostic("interface.subsystem-cycle", node.file, at, {
          cycle: cycle.join(" → "),
        })
      )
    })
    path.pop()
    done.add(node)
  }
  for (const node of subsystems) if (!done.has(node)) visit(node)
  return found
}

/** Діагностики команд, форм, умов і порядку, пунктів підсистем і імен коду. */
export function interfaceDiagnostics(
  model: CompiledModel,
  runtime: RuntimeCatalog
): Diagnostic[] {
  const entries = new Map(runtime.objects.map((o) => [o.id, o]))
  const registers = new Set(runtime.registers?.map((r) => r.id))
  const incoming = incomingReferences(model, runtime.objects)
  const collator = filterCollator(runtime.sortLanguage)
  const subsystems = interfaceDeclarationsOf(model.objects, "subsystem")
  return [
    ...model.objects.flatMap((object) => {
      const entry = entries.get(object.id)
      return [
        ...objectDiagnostics(model.project, object, entry),
        ...formDiagnostics(model, object, entry),
        ...relatedListDiagnostics(model, object, entry, incoming),
        ...reportElementDiagnostics(model, object, runtime),
        ...conditionDiagnostics(object, entry, collator),
      ]
    }),
    ...interfaceDeclarationsOf(model.objects, "component").flatMap((object) =>
      componentDiagnostics(model, object)
    ),
    ...subsystems.flatMap((object) =>
      subsystemDiagnostics(model, object, entries, registers)
    ),
    ...subsystemCycles(model, subsystems),
  ]
}
