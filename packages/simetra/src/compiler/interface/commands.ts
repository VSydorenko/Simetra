import {
  isStandardCommandOperation,
  OBJECT_OPERATIONS,
  STANDARD_ACTIONS,
  standardCommandId,
  TWO_WAY_ACTIONS,
  type CatalogActionCommand,
  type CatalogEntry,
  type CatalogHandlerCommand,
  type CatalogObjectCommand,
  type CatalogStandardCommand,
  type InterfaceCommand,
  type Presentation,
} from "simetra/model"
import type { SourceObject } from "../compile"
import type { ResolvedReference } from "../stages/identity"

/** Вигляд команди з декларації; відсутній ключ — декларація про це мовчить. */
type CommandAppearance = Pick<
  CatalogStandardCommand,
  "placement" | "title" | "icon" | "shortcut" | "confirm"
>

/** Стандартна команда без декларації `standard`. */
export type StandardCommand = Omit<
  CatalogStandardCommand,
  "removed" | keyof CommandAppearance
>

/** Стандартні команди запису каталогу в порядку `OBJECT_OPERATIONS`. */
export function standardCommands(
  entry: Pick<CatalogEntry, "id" | "operationFacts">
): StandardCommand[] {
  return OBJECT_OPERATIONS.filter(isStandardCommandOperation).flatMap(
    (operation) => {
      const fact = entry.operationFacts?.[operation]
      if (fact === undefined) return []
      const marks = TWO_WAY_ACTIONS.has(operation) ? [true, false] : [undefined]
      return marks.map((mark) => ({
        id: standardCommandId(entry.id, { action: operation, mark }),
        operation,
        ...(mark === undefined ? {} : { mark }),
        right: fact.right,
      }))
    }
  )
}

const appearanceOf = ({
  placement,
  title,
  icon,
  shortcut,
  confirm,
}: InterfaceCommand): CommandAppearance =>
  // Лише названі декларацією ключі: відсутній, а не `undefined`.
  Object.fromEntries(
    Object.entries({ placement, title, icon, shortcut, confirm }).filter(
      ([, value]) => value !== undefined
    )
  )

/**
 * Чинний перелік команд об'єкта: стандартні з декларацією `standard`, далі
 * власні (`action`, `handler`). Декларація команди, якої в об'єкта немає, і
 * повторна тут пропускаються: їх звітує перевірка подання.
 */
export function objectCommands(
  object: Pick<SourceObject, "id" | "data">,
  entry: Pick<CatalogEntry, "id" | "operationFacts"> | undefined,
  references: readonly ResolvedReference[]
): CatalogObjectCommand[] {
  const declared =
    (object.data as { presentation?: Presentation }).presentation?.commands ??
    []
  const standard = entry === undefined ? [] : standardCommands(entry)
  // Адреса запису `standard` — синтетичний id, тож «команди немає» — це
  // просто id поза переліком.
  const overrides = new Map<string, InterfaceCommand>()
  const own: (CatalogActionCommand | CatalogHandlerCommand)[] = []

  declared.forEach((command, index) => {
    if (command.standard !== undefined) {
      const id = standardCommandId(object.id, {
        action: command.standard,
        mark: command.mark,
      })
      if (!overrides.has(id)) overrides.set(id, command)
      return
    }
    // Id дії вже розв'язала стадія 2: ім'я вдруге не шукаємо.
    const actionId = (key: "action" | "requires") =>
      references.find(
        (r) =>
          r.from.objectId === object.id &&
          r.from.pointer === `/presentation/commands/${index}/${key}` &&
          r.role ===
            (key === "action"
              ? "presentation.commandAction"
              : "presentation.commandRequires")
      )?.to.id
    // Без id команди `action` чи `handler` модель не чиста (`fix` його дає).
    const { id, handler, writes } = command
    if (id === undefined) return
    if (handler === undefined) {
      const action = actionId("action")
      if (action !== undefined) {
        own.push({ id, action, ...appearanceOf(command) })
      }
      return
    }
    // Стандартна дія посилання не має — лишається слово; незнайоме ім'я
    // відпадає.
    const requires =
      actionId("requires") ??
      STANDARD_ACTIONS.find((word) => word === command.requires)
    own.push({
      id,
      handler,
      ...(requires === undefined ? {} : { requires }),
      ...(writes === undefined ? {} : { writes }),
      ...appearanceOf(command),
    })
  })

  const effective = standard.map((command): CatalogStandardCommand => {
    const override = overrides.get(command.id)
    if (override === undefined) return command
    return override.removed === undefined
      ? { ...command, ...appearanceOf(override) }
      : { ...command, removed: true }
  })
  return [...effective, ...own]
}
