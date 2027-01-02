import {
  cellFields,
  CommandFailure,
  compareRows,
  compileFilter,
  fieldInfoOfColumns,
  filterFields,
  filterFitsPages,
  filterWithinLimits,
  isPathName,
  listField,
  nullsAgainstIndex,
  READ_LIMIT_MAX,
  type CatalogEntry,
  type CatalogEntryAttribute,
  type CatalogIndex,
  type Filter,
  type FilterCollator,
  type FieldInfo,
  type ForeignField,
  type MetadataRef,
  type OrderBy,
} from "simetra/model"
import { count, DataError, ident, namesOf, what } from "../errors"
import { includeSteps, type IncludeStep } from "./include"
import type { ObjectStore } from "./object-store"
import type { SectionStore } from "./section-store"
import type { KeyQueue } from "./sync/key-queue"
import type { CoreLimits, Key, ObjectName, Values, ViewSpec } from "./types"

/*
 * Форми виглядів (`docs/architecture/client-data.md` «Сховища, власність рядка й версія», «Сховища»): перевірка
 * опису вигляду до будь-якого запиту й канонічний ключ форми, за яким
 * мемоізовано хендли й однозначна підмножина.
 */

/** The stores and catalog facts of one object. */
export interface ObjectState {
  readonly name: ObjectName
  readonly ref: MetadataRef
  readonly entry: CatalogEntry
  readonly info: FieldInfo
  readonly lazyFields: readonly string[]
  readonly rows: ObjectStore
  readonly sections: SectionStore
  /**
   * Черга ключів хвоста; поле присвоює лише результат переходу
   * `sync/key-queue.ts`. Порожнє, доки хвіст не планували й після закриття ядра.
   */
  keyQueue: KeyQueue | undefined
}

/** Fields of a list that stand beside its rows, by name. */
export type ForeignFields = ReadonlyMap<
  string,
  ForeignField<CatalogEntryAttribute>
>

/** A validated view form: what every subset and handle of it shares. */
export interface Form {
  readonly spec: ViewSpec
  readonly specKey: string
  readonly object: ObjectState
  readonly keys: readonly Key[]
  readonly test: (values: Values) => boolean
  readonly compare: ((a: Values, b: Values) => number) | undefined
  /**
   * The fields that decide the place of a row in a `full` or `window` list:
   * the key, the order and the filter. Empty for the other forms.
   */
  readonly placeFields: readonly string[]
  /**
   * The fields through references the order names; each knows its `targets`, the
   * objects whose rows the person must see. Their values are not in the rows:
   * see `cells.ts`. Only a `window` has them.
   */
  readonly foreign: ForeignFields
  /**
   * The fields whose cells stand beside the rows: {@link Form.foreign} and the
   * references the order adds (`cellFields`). An added one decides no place.
   */
  readonly cellFields: ForeignFields
  /**
   * Every object on the paths of {@link Form.foreign}, the intermediate ones and
   * the own target of a reference field too: the view holds values the person
   * has by the right to each of them, whether or not the store has its rows.
   */
  readonly pathObjects: ReadonlySet<ObjectName>
  /** The fields the order may name: those of the object and {@link Form.foreign}. */
  readonly orderInfo: FieldInfo
  readonly include: readonly IncludeStep[]
  /**
   * The rows of one page of the list: of a `window`, and of a `full` over its
   * limit. Every read of a page takes it from here.
   */
  readonly pageSize: number
}

/** What form validation needs from the core. */
export interface FormContext {
  readonly index: CatalogIndex
  readonly filterCollator: FilterCollator
  readonly limits: Pick<CoreLimits, "windowPage">
  objectOf(name: ObjectName): ObjectState
}

// Операнд умови — дані JSON: ключ форми й знімок SSR інакше не серіалізуються.
// `bigint` стає цілим текстом лише в `value` умови й у прямих елементах `in`:
// в об'єкти операндів обхід не заходить, їх судить обчислювач.
const integerText = (value: unknown): unknown =>
  typeof value === "bigint" ? String(value) : value

// Без змін — те саме значення: вигляд тримає опис викликача, а не копію.
function mapSame(
  items: readonly unknown[],
  map: (item: unknown) => unknown
): readonly unknown[] {
  const out = items.map(map)
  return out.every((item, i) => Object.is(item, items[i])) ? items : out
}

function operandText(node: unknown): unknown {
  if (typeof node !== "object" || node === null) return node
  const entries = Object.entries(node)
  const out = entries.map(([key, item]: [string, unknown]) => {
    if (key === "value") {
      const text = Array.isArray(item)
        ? mapSame(item, integerText)
        : integerText(item)
      return [key, text] as const
    }
    if (key === "not") return [key, operandText(item)] as const
    const children = (key === "and" || key === "or") && Array.isArray(item)
    return [key, children ? mapSame(item, operandText) : item] as const
  })
  return out.every(([, item], i) => Object.is(item, entries[i]![1]))
    ? node
    : Object.fromEntries(out)
}

// Фільтр понад межі — як є: обхід міг би не завершитись, відмовить
// обчислювач.
const plainOperands = (where: Filter): Filter =>
  filterWithinLimits(where) ? (operandText(where) as Filter) : where

// Канонічний JSON: рівні фільтри з різним порядком полів — одна форма.
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(record[k])}`)
      .join(",")}}`
  }
  // Операнд і ключова колонка регістра бувають `bigint`: ключ форми й рядка
  // бере його цілим текстом.
  if (typeof value === "bigint") return JSON.stringify(String(value))
  return JSON.stringify(value) ?? "null"
}

/** The page size of a view; a size the view cannot have is a caller error. */
function pageSizeOf(ctx: FormContext, spec: ViewSpec): number {
  // Вигляд із JS чи через каст міг дати розмір і не вікну: мовчки прочитати
  // все було б гірше за відмову.
  const { pageSize } = spec as { pageSize?: unknown }
  if (pageSize === undefined) return ctx.limits.windowPage
  if (
    spec.kind !== "window" ||
    !Number.isInteger(pageSize) ||
    (pageSize as number) < 1 ||
    (pageSize as number) > READ_LIMIT_MAX
  )
    throw new DataError(
      "data.page-size-invalid",
      what`pageSize: only a window view takes it, an integer from 1 to ${count(READ_LIMIT_MAX)}`
    )
  return pageSize as number
}

const NO_FOREIGN: ForeignFields = new Map()
const NO_PATHS: ReadonlySet<ObjectName> = new Set()

/**
 * Поля порядку через посилання. Назва, яка нікуди не веде, сюди не входить: її
 * відхиляє компаратор, як кожне невідоме поле.
 */
function foreignOrder(
  index: CatalogIndex,
  entry: CatalogEntry,
  orderBy: OrderBy
): ForeignFields {
  // Каталог на кожну форму списку не обходимо: шляхів у ній здебільшого немає.
  const paths = orderBy.filter(({ attribute }) => isPathName(attribute))
  if (paths.length === 0) return NO_FOREIGN
  const objects = [...index.byId.values()]
  const fields = new Map<string, ForeignField<CatalogEntryAttribute>>()
  for (const { attribute } of paths) {
    const field = listField(entry, attribute, "logical", objects)
    if ("steps" in field) fields.set(attribute, field)
  }
  return fields
}

/** Поля клітинок порядку, який уже прийняв компаратор: той самий перелік, що в кодека. */
function orderCells(
  index: CatalogIndex,
  entry: CatalogEntry,
  orderBy: OrderBy,
  foreign: ForeignFields
): ForeignFields {
  if (foreign.size === 0) return NO_FOREIGN
  const fields = cellFields(entry, { orderBy }, [...index.byId.values()])
  if ("refused" in fields)
    throw new CommandFailure({ code: "command.internal" })
  return fields
}

/** The objects the paths of an order of `entry` go through: {@link Form.pathObjects}. */
export function orderPathObjects(
  index: CatalogIndex,
  entry: CatalogEntry,
  orderBy: OrderBy
): ReadonlySet<ObjectName> {
  const fields = foreignOrder(index, entry, orderBy)
  if (fields.size === 0) return NO_PATHS
  return new Set(
    [...fields.values()].flatMap(({ targets }) =>
      targets.map((id): ObjectName => {
        const { kind, name } = index.byId.get(id)!
        return `${kind}.${name}`
      })
    )
  )
}

/**
 * The kind of view a list of `entry` in this order opens as, `residency` being
 * the strategy of the object: an order through references has only the `window`.
 * The one place that decides it, for the hooks and for a loader.
 */
export const listKind = (
  index: CatalogIndex,
  entry: CatalogEntry,
  residency: "full" | "window",
  orderBy: OrderBy = []
): "full" | "window" =>
  foreignOrder(index, entry, orderBy).size > 0 ? "window" : residency

/**
 * The order with the key last in the direction of its only field, when the
 * server needs that to read the page by the index (`nullsAgainstIndex`): it
 * appends the key ascending itself, and then sorts the whole list. Everything
 * of the form sees the completed order, so rows with equal values stand alike in
 * the query and on the client. Any other order stays as written; a field through
 * references is not in `info`.
 */
function completedOrder(
  orderBy: OrderBy,
  info: FieldInfo,
  keyName: string
): OrderBy {
  const [field, ...rest] = orderBy
  if (field === undefined || rest.length > 0) return orderBy
  const attribute = info.get(field.attribute)?.attribute
  return attribute !== undefined && nullsAgainstIndex(field, attribute)
    ? [field, { attribute: keyName, direction: field.direction }]
    : orderBy
}

/**
 * Validates a view spec and gives its form. Every refusal comes here, before
 * any request: an unknown object or section, a bad `include` and a `kind`
 * outside the kinds of a view are a `DataError` of their code; a `full` filter
 * or order the core cannot evaluate is `CommandFailure` from the
 * evaluator.
 */
export function formOf(ctx: FormContext, spec: ViewSpec): Form {
  const object = ctx.objectOf(spec.object)
  const { entry } = object
  const all = () => true
  const pageSize = pageSizeOf(ctx, spec)
  const ownOrder = {
    foreign: NO_FOREIGN,
    cellFields: NO_FOREIGN,
    pathObjects: NO_PATHS,
    orderInfo: object.info,
  }
  switch (spec.kind) {
    case "keys": {
      const keys = [...new Set(spec.keys)]
      return {
        spec,
        specKey: canonical([spec.kind, spec.object, keys]),
        object,
        keys,
        test: all,
        compare: undefined,
        placeFields: [],
        ...ownOrder,
        include: [],
        pageSize,
      }
    }
    case "card": {
      const include = includeSteps(entry, ctx.index, spec.include)
      return {
        spec,
        specKey: canonical([
          spec.kind,
          spec.object,
          spec.key,
          include.map((s) => s.attribute).sort(),
        ]),
        object,
        keys: [spec.key],
        test: all,
        compare: undefined,
        placeFields: [],
        ...ownOrder,
        include,
        pageSize,
      }
    }
    case "section":
      if (!entry.tabularSections.some((s) => s.name === spec.section)) {
        throw new DataError(
          "data.unknown-section",
          what`view of ${ident(`${entry.kind}.${entry.name}`)}: the section name is not a section of the object; sections: ${namesOf(entry.tabularSections)}`
        )
      }
      return {
        spec,
        specKey: canonical([spec.kind, spec.object, spec.owner, spec.section]),
        object,
        keys: [],
        test: all,
        compare: undefined,
        placeFields: [],
        ...ownOrder,
        include: [],
        pageSize,
      }
    case "full":
    case "window": {
      // Вікно відмовляє за тими самими правилами, що й `full`: його порядок
      // і фільтр обчислює сервер, але ядро сигналів і `hasNewRows` читає їх
      // локально.
      // Усі відмови — тут, до запиту (`client-data.md` «Сесія й рантайм», «Предикати»; «Публічний API читання», «Вікно `useRows`»).
      const where =
        spec.where === undefined ? undefined : plainOperands(spec.where)
      const orderBy = completedOrder(
        spec.orderBy ?? [],
        object.info,
        entry.keyName
      )
      // Без змін — той самий об'єкт: за ним діагностика впізнає вигляд.
      const plain =
        where === spec.where && orderBy === (spec.orderBy ?? orderBy)
          ? spec
          : { ...spec, where, orderBy }
      const test =
        plain.where === undefined
          ? all
          : compileFilter(plain.where, object.info, ctx.filterCollator)
      const foreign = foreignOrder(ctx.index, entry, orderBy)
      if (foreign.size > 0 && plain.kind === "full")
        throw new DataError(
          "data.full-foreign-order",
          what`view of ${ident(`${entry.kind}.${entry.name}`)}: a full view cannot have an order by a field through references`
        )
      const orderInfo: FieldInfo =
        foreign.size === 0
          ? object.info
          : new Map([
              ...object.info,
              ...fieldInfoOfColumns(
                [...foreign.values()].map(({ attribute }) => attribute)
              ),
            ])
      const compare = compareRows(
        orderBy,
        orderInfo,
        entry.keyName,
        ctx.filterCollator
      )
      // Бюджет — разом із найгіршою keyset-умовою порядку (`client-data.md` «Публічний API читання», «Вікно `useRows`»).
      if (
        plain.where !== undefined &&
        !filterFitsPages(plain.where, orderBy, entry.keyName, (name) =>
          foreign.has(name)
        )
      ) {
        throw new CommandFailure({
          code: "command.invalid",
          path: "where",
          pathKind: "structural",
        })
      }
      const include = includeSteps(entry, ctx.index, plain.include)
      return {
        spec: plain,
        specKey: canonical([
          plain.kind,
          plain.object,
          plain.where ?? null,
          orderBy,
          include.map((s) => s.attribute).sort(),
          // Число, а не те, що написав викликач: без розміру й із типовим —
          // один вигляд.
          ...(plain.kind === "window" ? [pageSize] : []),
        ]),
        object,
        keys: [],
        test,
        compare,
        placeFields: [
          ...new Set([
            entry.keyName,
            ...orderBy.map((o) => o.attribute),
            ...(plain.where === undefined ? [] : filterFields(plain.where)),
          ]),
        ],
        foreign,
        cellFields: orderCells(ctx.index, entry, orderBy, foreign),
        pathObjects: orderPathObjects(ctx.index, entry, orderBy),
        orderInfo,
        include,
        pageSize,
      }
    }
    // Вигляд із JS чи через каст: `kind` поза набором. Значення `kind` у
    // `what` не йде — це вхід викликача.
    default:
      throw new DataError(
        "data.view-spec-invalid",
        what`a view spec has a kind outside the kinds of a view`
      )
  }
}
