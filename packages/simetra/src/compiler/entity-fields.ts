import {
  KIND_REGISTRY,
  standardLogicalName,
  standardElementId,
  isObjectOrigin,
  type DefaultValue,
  type LocalizedString,
  type LogicalType,
  type MetadataRef,
  type PhysicalTable,
  type StandardColumnDef,
  type TabularSection,
} from "simetra/model"
import type { CompiledModel, SourceObject } from "./compile"
import { registerSingletonOf } from "./stages/model"

/**
 * Чи лінивий реквізит шапки: явний `load`, інакше типове за типом — великі
 * значення не читаються разом із рядком.
 */
export function loadsLazily(
  load: "eager" | "lazy" | undefined,
  type: string | undefined
): boolean {
  return (
    load === "lazy" ||
    (load === undefined && (type === "Bytes" || type === "RichText"))
  )
}

/**
 * Типи значення колонки: логічні плюс дві форми `CustomTable`. Закритий
 * перелік, щоб відображення в TS було вичерпним на етапі компіляції, а не
 * мовчазним запасним варіантом.
 */
export type SourceType = LogicalType | "PgEnum" | "Raw"

/** Тип значення, спільний для реквізиту, константи й колонки `CustomTable`. */
export interface ValueSource {
  type: SourceType
  length?: number
  precision?: number
  scale?: number
  ref?: MetadataRef
  /** Свідомо міжскоупове посилання; у стандартної колонки не буває. */
  crossScope?: true
  allowedTypes?: MetadataRef[]
  array?: boolean
  enum?: MetadataRef
  title?: LocalizedString
  description?: LocalizedString
}

/** Елемент з ідентичністю: реквізит, вимір, ресурс чи колонка `CustomTable`. */
export interface ElementSource extends ValueSource {
  id?: string
  name: string
  /** `choice` реквізиту з метаданих; у колонки `CustomTable` немає. */
  choice?: Record<string, string>
  /** `load` реквізиту з метаданих; у колонки `CustomTable` немає. */
  load?: "eager" | "lazy"
  /** Явний `maxBytes` реквізиту; типове за типом дає `effectiveMaxBytes`. */
  maxBytes?: number
  /** Межі числа з метаданих: каталог дає їх полю вводу як підказку. */
  positive?: true
  nonNegative?: true
  minValue?: number | string
  maxValue?: number | string
  /** Екран показує суму колонки під рядками; лише в реквізиту ТЧ. */
  total?: true
  /** `defaultValue` з метаданих; каталог бере літерал і `empty`. */
  defaultValue?: DefaultValue
  /** `false` прибирає реквізит з каталогу елементів; лише в шапці. */
  offerToUser?: boolean
  /** Обов'язковий реквізит заповнює команда, хук чи код форми: поля в формі не треба. */
  filledByCode?: boolean
}

/** Стандартні колонки (за логічним ім'ям у стилі проєкту) й елементи таблиці. */
export interface EntityContext {
  standard: ReadonlyMap<string, StandardColumnDef>
  elements: ReadonlyMap<string, ElementSource>
}

/**
 * Поле логічного типу сутності: одна колонка або поліморфна пара
 * `_type`, `_id` з одним походженням. Нуллабельність, генерованість і
 * значення за замовчуванням — з фізичного знімка першої колонки, тож поле не
 * розійдеться з DDL.
 */
export interface EntityField {
  name: string
  columns: [string] | [string, string]
  standard?: StandardColumnDef
  element?: ElementSource
  /**
   * Id елемента моделі, як його дає індекс посилань: UUID оголошеного, а
   * стандартного поля шапки — синтетичний від об'єкта. Носій скоупу й копія
   * носія прав — не елементи, а стандартну колонку рядка ТЧ (ключ, власник,
   * номер рядка, колонки стандартної ТЧ) каталог за id не називає: id немає.
   */
  elementId?: string
  scopeKindId?: string
  notNull: boolean
  generated: boolean
  /** `DEFAULT` чи identity: значення дає база. */
  hasDefault: boolean
}

/** ТЧ об'єкта: з файлу чи стандартна (дельта «Ролей»). */
export interface EntitySection {
  id: string
  name: string
  title?: LocalizedString
  standard: ReadonlyMap<string, StandardColumnDef>
}

/** Основна таблиця об'єкта, її контекст полів і ТЧ. */
export interface ObjectEntity {
  main: PhysicalTable
  standard: ReadonlyMap<string, StandardColumnDef>
  elements: ReadonlyMap<string, ElementSource>
  sections: EntitySection[]
}

/**
 * Основна таблиця об'єкта з контекстом полів — один для кодогену й каталогу
 * рантайму, тож тип сутності й рядок рантайму читають ті самі визначення.
 * `undefined` — у об'єкта немає основної таблиці.
 */
export function objectEntity(
  model: CompiledModel,
  object: SourceObject
): ObjectEntity | undefined {
  const style = model.project.naming.attributeCase
  const def = KIND_REGISTRY[object.kind]
  // Основна таблиця — без `part` і без ТЧ; похідні таблиці регістрів
  // інтерфейсів не мають.
  const main = model.physical.tables.find(
    (table) =>
      isObjectOrigin(table.origin) &&
      table.origin.objectId === object.id &&
      table.origin.part === undefined &&
      table.origin.tabularSectionId === undefined
  )
  if (main === undefined) return undefined

  const data = object.data as {
    tabularSections?: TabularSection[]
  } & Record<string, unknown>

  const styled = (columns: readonly StandardColumnDef[]) =>
    new Map(
      columns.map((column) => [standardLogicalName(column, style), column])
    )
  const singleton = registerSingletonOf(object)
  const standard = styled([
    ...(singleton === undefined ? [] : [singleton]),
    ...def.standardColumns(object.data, model.numberings.get(object.id ?? "")),
  ])
  const rowColumns = def.tabularSectionColumns?.(object.data) ?? []

  const elements = new Map<string, ElementSource>()
  const addElement = (element: ElementSource) => {
    if (element.id !== undefined) elements.set(element.id, element)
  }
  for (const field of def.columnFields) {
    for (const element of (data[field] ?? []) as ElementSource[]) {
      addElement(element)
    }
  }
  const fileSections =
    def.tabularSectionColumns === undefined ? [] : (data.tabularSections ?? [])
  for (const section of fileSections) {
    for (const attribute of section.attributes) addElement(attribute)
  }
  // Стандартна ТЧ (дельта «Ролей») — тим самим шляхом, що ТЧ з файлу:
  // колонки — стандартні колонки рядка виду й власні колонки ТЧ, id — як у
  // стадії 3.
  const sections: EntitySection[] = [
    ...fileSections.map((section) => ({
      id: section.id ?? "",
      name: section.name,
      title: section.title,
      standard: styled(rowColumns),
    })),
    ...(def.standardTabularSections?.(object.data) ?? []).map((section) => ({
      id: standardElementId(object.id, section),
      name: standardLogicalName(section, style),
      title: section.title,
      standard: styled([...rowColumns, ...section.columns()]),
    })),
  ]
  return { main, standard, elements, sections }
}

/**
 * Поля таблиці за `origin` колонок, у порядку таблиці: стандартна колонка —
 * за визначенням реєстру, реквізит — за id елемента, носій скоупу — за видом
 * скоупу (ім'я поля — ім'я виду), колонка без походження в метаданих — за
 * фізичним іменем. Ключ-одинак пропускається: службовий ключ рядка-одинака
 * (завжди `true`, значення дає DEFAULT) у скоупленій формі не існує, тож і
 * поля сутності не дає. Нормалізована колонка пошуку (`origin.searchOf`) —
 * теж не поле: її значення — функція поля, і клієнт її не бачить. Так само
 * колонки інваріанта реєстратора (`origin.recorderGuard`): їх дає база.
 */
export function entityFields(
  model: CompiledModel,
  table: PhysicalTable,
  context: EntityContext
): EntityField[] {
  const scopeNames = new Map(model.scopeKinds.map((k) => [k.id, k.name]))
  const keyOf = (index: number) => JSON.stringify(table.columns[index]!.origin)
  const ownerId =
    isObjectOrigin(table.origin) && table.origin.tabularSectionId === undefined
      ? table.origin.objectId
      : undefined
  const fields: EntityField[] = []
  table.columns.forEach((column, index) => {
    if (column.origin.searchOf !== undefined) return
    if (column.origin.recorderGuard === true) return
    const key = keyOf(index)
    // Поліморфне поле — пара колонок з одним походженням; поле одне.
    if (index > 0 && keyOf(index - 1) === key) return
    const next = table.columns[index + 1]
    const paired = next !== undefined && keyOf(index + 1) === key
    const { standard: standardName, elementId, scopeKindId } = column.origin
    const standard =
      standardName === undefined
        ? undefined
        : context.standard.get(standardName)
    const element =
      elementId === undefined ? undefined : context.elements.get(elementId)
    if (standard?.singleton === true) return
    // Ім'я виду з моделі без помилок завжди знайдеться; фізичне ім'я лише
    // страхує від напівмоделі.
    const name =
      standard !== undefined
        ? standardName!
        : element !== undefined
          ? element.name
          : scopeKindId !== undefined
            ? (scopeNames.get(scopeKindId) ?? column.name)
            : column.name
    const fieldId =
      standard === undefined
        ? element?.id
        : ownerId === undefined
          ? undefined
          : standardElementId(ownerId, standard)
    fields.push({
      name,
      columns: paired ? [column.name, next.name] : [column.name],
      ...(standard === undefined ? {} : { standard }),
      ...(standard !== undefined || element === undefined ? {} : { element }),
      ...(fieldId === undefined ? {} : { elementId: fieldId }),
      ...(scopeKindId === undefined ? {} : { scopeKindId }),
      notNull: column.notNull,
      generated: column.generated !== undefined,
      hasDefault: column.default !== undefined || column.identity !== undefined,
    })
  })
  return fields
}
