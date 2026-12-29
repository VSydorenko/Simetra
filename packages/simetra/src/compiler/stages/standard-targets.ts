import {
  KIND_REGISTRY,
  type MetadataRef,
  type Project,
  type StandardColumnDef,
} from "simetra/model"
import { compareStrings } from "../diagnostics"
import { objectKey, type ParsedObject } from "./files"

/**
 * Цілі стандартних посилань (власники, реєстратори, «Користувачі», учасник,
 * «Ролі» рівня) — окремий модуль, бо їх читають і стадія 2, і стадія 3, а
 * стадія 3 імпортує стадію 2: спільне місце без циклу імпорту.
 */

type Element = Record<string, unknown>

/**
 * Цілі стандартних посилань, які дає проєкт, а не файл об'єкта: «Користувачі»
 * (`usersRefOf`), членство за видом скоупу — довідник членства чи таблиця
 * прийнятого джерела членства — і довідник «Ролі» за рівнем (ім'я виду
 * скоупу чи `none` для глобального). Дубль на рівні звітує стадія 4, тож тут
 * — перший за шляхом файлу, як у `usersCatalogOf`, а довідник — раніше за
 * джерело.
 */
export interface StandardRefTargets {
  users: MetadataRef | undefined
  membership: ReadonlyMap<string, MetadataRef>
  rightsRoles: ReadonlyMap<string, MetadataRef>
  /** Реєстратори регістра за ключем регістра (`recordersByRegister`). */
  recorders: ReadonlyMap<string, readonly MetadataRef[]>
}

/**
 * Документи, що пишуть рухи в регістр, — з `registerMovements` документів: інших
 * оголошень зв'язку немає. Порядок — за `id` документа: від порядку
 * файлів і від перейменування документа згенерований текст не залежить.
 */
function recordersByRegister(
  objects: readonly ParsedObject[]
): ReadonlyMap<string, readonly MetadataRef[]> {
  const recorders = new Map<string, MetadataRef[]>()
  const sorted = [...objects].sort((a, b) =>
    compareStrings(a.id ?? "", b.id ?? "")
  )
  for (const { kind, name, data } of sorted) {
    const { registerMovements = [] } = data as {
      registerMovements?: readonly MetadataRef[]
    }
    // Повтор регістра в документі не робить другого реєстратора.
    const registers = new Set(
      registerMovements.map((ref) => objectKey(ref.kind, ref.name))
    )
    for (const register of registers) {
      const list = recorders.get(register) ?? []
      list.push({ kind, name })
      recorders.set(register, list)
    }
  }
  return recorders
}

export function standardRefTargets(
  objects: readonly ParsedObject[],
  project: Pick<Project, "membershipSources">
): StandardRefTargets {
  const membership = new Map<string, MetadataRef>()
  const rightsRoles = new Map<string, MetadataRef>()
  const sorted = [...objects].sort((a, b) => compareStrings(a.file, b.file))
  for (const object of sorted) {
    const data = object.data as { scope?: string; membership?: unknown }
    const ref = { kind: object.kind, name: object.name }
    const level = levelOf(data)
    if (data.membership !== undefined && !membership.has(level)) {
      membership.set(level, ref)
    }
    const system = KIND_REGISTRY[object.kind].rightsSystem?.(object.data)
    if (system === "rightsRoles" && !rightsRoles.has(level)) {
      rightsRoles.set(level, ref)
    }
  }
  // Учасник виду з прийнятим членством — рядок таблиці-джерела
  // (`docs/architecture/rights.md` «Джерела членства й призначень»): так
  // системні довідники прав такого виду посилаються на прийняту таблицю, і ролі
  // Simetra стають поряд із прийнятим членством (перша міграція).
  for (const source of project.membershipSources) {
    if (!membership.has(source.scopeKind)) {
      membership.set(source.scopeKind, source.table)
    }
  }
  return {
    users: usersRefOf(objects),
    membership,
    rightsRoles,
    recorders: recordersByRegister(objects),
  }
}

/**
 * Стандартні колонки, що справді стають колонками таблиці: колонка «лише
 * коли є ціль» без цілі не створюється (без помилки). Один фільтр для
 * стадії 3 (таблиця) і стадії 2 (таблиця імен елементів моделі), тож ім'я
 * без колонки не резолвиться в id елемента, якого модель не має.
 */
export function materializedStandardColumns(
  columns: readonly StandardColumnDef[],
  data: unknown,
  targets: StandardRefTargets
): StandardColumnDef[] {
  return columns.filter(
    (column) =>
      column.onlyWithTarget !== true ||
      standardTargetRefs(column, data, targets).length > 0
  )
}

/** Рівень таблиці для цілей `member` і `rightsRoles`: її вид скоупу чи `none`. */
function levelOf(data: unknown): string {
  return (data as { scope?: string }).scope ?? "none"
}

/**
 * Цілі стандартного посилання (власники довідника, реєстратори регістра,
 * «Користувачі» авторства, учасник і «Ролі» рівня) за налаштуваннями виду.
 * Спільний для стадії 3 і кодогену типів. Без цілі (немає «Користувачів» чи
 * довідника рівня) — порожньо, а помилку дає стадія 4.
 */
export function standardTargetRefs(
  column: StandardColumnDef,
  data: unknown,
  targets: StandardRefTargets
): MetadataRef[] {
  const found = (ref: MetadataRef | undefined) =>
    ref === undefined ? [] : [ref]
  if (column.ref === "users") return found(targets.users)
  if (column.ref === "member") {
    // Нескоуплена таблиця — глобальний рівень: його учасник — користувач.
    const level = levelOf(data)
    return found(
      level === "none" ? targets.users : targets.membership.get(level)
    )
  }
  if (column.ref === "rightsRoles") {
    return found(targets.rightsRoles.get(levelOf(data)))
  }
  if (column.ref === "recorders") {
    const { kind, name } = data as MetadataRef
    return [...(targets.recorders.get(objectKey(kind, name)) ?? [])]
  }
  if (column.ref !== "owners") return []
  return ((data as Element).owners ?? []) as MetadataRef[]
}

/**
 * Системний довідник «Користувачі» — за роллю, а не за іменем (спека
 * користувачів §4). Кілька таких — помилка стадії 4; споживачі беруть
 * перший за шляхом файлу, як і правило про дубль.
 */
export function usersCatalogOf(
  objects: readonly ParsedObject[]
): ParsedObject | undefined {
  return objects
    .filter((o) => (o.data as { role?: string }).role === "users")
    .sort((a, b) => compareStrings(a.file, b.file))[0]
}

/** Посилання на «Користувачі» — ціль стандартного `ref: "users"`. */
export function usersRefOf(
  objects: readonly ParsedObject[]
): MetadataRef | undefined {
  const users = usersCatalogOf(objects)
  return users === undefined
    ? undefined
    : { kind: users.kind, name: users.name }
}
