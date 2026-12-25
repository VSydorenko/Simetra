import {
  CommandFailure,
  compareRows,
  compileFilter,
  filterWithinLimits,
  keysetNodesMax,
  type CatalogEntry,
  type CatalogIndex,
  type Filter,
  type FilterCollator,
  type FieldInfo,
  type MetadataRef,
} from "simetra/model"
import { DataError, ident, namesOf, what } from "../errors"
import { includeSteps, type IncludeStep } from "./include"
import type { ObjectStore } from "./object-store"
import type { SectionStore } from "./section-store"
import type { KeyQueue } from "./sync/key-queue"
import type { Key, ObjectName, Values, ViewSpec } from "./types"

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
  readonly include: readonly IncludeStep[]
}

/** What form validation needs from the core. */
export interface FormContext {
  readonly index: CatalogIndex
  readonly filterCollator: FilterCollator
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

// Імена полів у листах умови; дужки — лише `and`, `or`, `not`.
function filterFields(node: Filter): string[] {
  if ("not" in node) return filterFields(node.not)
  if ("and" in node) return node.and.flatMap(filterFields)
  if ("or" in node) return node.or.flatMap(filterFields)
  return [node.attribute]
}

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
        include: [],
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
        include,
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
        include: [],
      }
    case "full":
    case "window": {
      // Вікно відмовляє за тими самими правилами, що й `full`: його порядок
      // і фільтр обчислює сервер, але ядро сигналів і `hasNewRows` читає їх
      // локально.
      // Усі відмови — тут, до запиту (`client-data.md` «Сесія й рантайм», «Предикати»; «Публічний API читання», «Вікно `useRows`»).
      const where =
        spec.where === undefined ? undefined : plainOperands(spec.where)
      const plain = where === spec.where ? spec : { ...spec, where }
      const orderBy = spec.orderBy ?? []
      const test =
        plain.where === undefined
          ? all
          : compileFilter(plain.where, object.info, ctx.filterCollator)
      const compare = compareRows(
        orderBy,
        object.info,
        entry.keyName,
        ctx.filterCollator
      )
      // Бюджет — за найгіршою keyset-умовою порядку (`client-data.md` «Публічний API читання», «Вікно `useRows`»), а не за курсором
      // першої сторінки: інакше сторінка з іншим курсором відмовила б на
      // сервері. Умова глибиною ≤ 5 не обмежує `and` над `where`, тож
      // перевірці досить заглушки з тим самим числом вузлів.
      if (plain.where !== undefined) {
        const keyset =
          orderBy.at(-1)?.attribute === entry.keyName
            ? orderBy.slice(0, -1)
            : orderBy
        const combined: Filter = {
          and: [
            plain.where,
            {
              or: Array.from({ length: keysetNodesMax(keyset) - 1 }, () => ({
                attribute: entry.keyName,
                op: "isNull" as const,
              })),
            },
          ],
        }
        if (!filterWithinLimits(combined)) {
          throw new CommandFailure({
            code: "command.invalid",
            path: "where",
            pathKind: "structural",
          })
        }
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
        include,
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
