import {
  FILTER_IN_MAX,
  LIMIT_REASONS,
  UUID_TEXT,
  encodePair,
  enumPlace,
  filterOperatorRefusal,
  isWithinType,
  searchNormalization,
  searchPrefixNormalization,
  type CommandError,
  type EnumValues,
  type Filter,
  type FilterFieldType,
  type FilterCondition,
  type FilterOperator,
  type HiddenCondition,
  type ObjectFilter,
  type RuntimeAttribute,
} from "simetra/model"
import { ident } from "./read"
import { encodeParam } from "./values"

/**
 * Фільтр-дерево запиту читання → умова SQL (`docs/architecture/data-read.md`
 * «Запит читання»). Форму дерева вже перевірив `filterSchema` T0; тут — проти
 * каталогу: ім'я лише з мапи колонок, оператор за типом, значення — кодуванням
 * умови T0 (`encodeFilterValue`). Ідентифікатори — з каталогу через `ident`, значення
 * — лише зв'язаними параметрами.
 */

/** A column a filter may name: from the catalog, never from the query. */
export interface FilterColumn {
  /** Logical name in the query. */
  name: string
  column: string
  /** Alias of the relation `column` is taken from; absent — `t`, the read table. */
  from?: string
  castType: string
  type: FilterFieldType
  /** The catalog attribute; absent for the key, version, parent and line number. */
  attribute?: RuntimeAttribute
  /**
   * The flag that the row the value was joined from is not visible: a
   * condition by such a column says nothing about that row, except `isHidden`,
   * which reads the flag itself.
   */
  hidden?: string
}

// Колонка — завжди з аліасом, типово таблиці читання `t`: умовне читання приєднує
// `simetra_known`, і голе ім'я колонки з тим самим ім'ям стало б неоднозначним.
const qualified = ({ from = "t" }: FilterColumn, column: string) =>
  `${from}.${ident(column)}`

// Мітка пари — текст: її тип задає платформа, у каталозі `castType` немає.
const LABEL_CAST = "text"

const COMPARISON: Partial<Record<FilterOperator, string>> = {
  eq: "=",
  ne: "<>",
  lt: "<",
  lte: "<=",
  gt: ">",
  gte: ">=",
}

/** Частина умови: текст або значення, яке ще треба зв'язати. */
type Part = string | { value: string | null; cast: string }

export type Bind = (value: string | null, cast?: string) => string

const bound = (parts: readonly Part[], bind: Bind): string =>
  parts
    .map((part) =>
      typeof part === "string" ? part : bind(part.value, part.cast)
    )
    .join("")

/*
 * Місце значення перерахування (`enumPlace` T0): у колонці стоїть мітка, а
 * порядок — у метаданих, тож перестановка значень схеми не міняє. Мітка, якої
 * каталог не знає, — після відомих, а не `NULL`: умова мовчки прибрала б рядок,
 * якого читання не вміє розібрати, замість відмови.
 */
function placeOf(column: string, values: EnumValues): Part[] {
  return [
    `CASE WHEN ${column} IS NOT NULL THEN coalesce(array_position(ARRAY[`,
    ...values.flatMap(({ label }, i): Part[] => [
      ...(i === 0 ? [] : [", "]),
      { value: label, cast: LABEL_CAST },
    ]),
    `]::text[], ${column}), ${values.length + 1}) END`,
  ]
}

/** What a column sorts by: itself, or the place of an enumeration value. */
export function orderExpression(column: FilterColumn, bind: Bind): string {
  const name = qualified(column, column.column)
  const values = column.attribute?.enumValues
  return values === undefined ? name : bound(placeOf(name, values), bind)
}

class Refusal {
  constructor(readonly error: CommandError) {}
}

const refuse = (path: string, reason?: string): never => {
  throw new Refusal({
    code: "command.invalid",
    path,
    // Шляхи умови читання — голови запиту (`where`, `orderBy`, …).
    pathKind: "structural",
    ...(reason === undefined ? {} : { reason }),
  })
}

/** Одне не-`null` скалярне значення як текст параметра. */
function scalar(column: FilterColumn, value: unknown, path: string): string {
  switch (column.type) {
    case "Key":
    case "Parent":
      return typeof value === "string" && UUID_TEXT.test(value)
        ? value
        : refuse(path)
    // Версія — `bigint`: безпечне ціле JS у його межах.
    case "Version":
      return Number.isSafeInteger(value) ? String(value) : refuse(path)
    // Номер рядка — `$n::integer`: значення поза int4 дало б 22003, тобто
    // command.internal замість відмови з шляхом.
    case "LineNumber":
      return typeof value === "number" &&
        isWithinType({ type: "Integer" }, value)
        ? String(value)
        : refuse(path)
    default: {
      const encoded = encodeParam(column.attribute!, value, path, "structural")
      return "error" in encoded ? refuse(path) : (encoded.value ?? refuse(path))
    }
  }
}

/** Рівність пари: мітка й id — дві рівності в дужках. */
function pairEquals(
  column: FilterColumn,
  value: unknown,
  path: string
): Part[] {
  const attribute = column.attribute!
  const pair = encodePair(attribute, value, path, "structural")
  if ("error" in pair) return refuse(path)
  return [
    `(${qualified(column, attribute.pair!.typeColumn)} = `,
    { value: pair.value.label, cast: LABEL_CAST },
    ` AND ${qualified(column, column.column)} = `,
    { value: pair.value.id, cast: column.castType },
    ")",
  ]
}

/** Місце параметра в тексті правила нормалізації: у SQL не трапляється. */
const PARAMETER = "\u0000"

/** Екранування шаблону `ILIKE` `contains` (типовий `ESCAPE '\'`): значення — літерал. */
const escapePattern = (text: string) => text.replace(/[\\%_]/g, "\\$&")

function condition(
  node: FilterCondition | HiddenCondition,
  columns: ReadonlyMap<string, FilterColumn>,
  path: string
): Part[] {
  const column = columns.get(node.attribute)
  if (column === undefined) return refuse(`${path}.attribute`)
  // Списочна форма лінивої колонки не має: фільтр за нею — відмова.
  if (column.attribute?.load === "lazy") {
    return refuse(`${path}.attribute`, "lazy")
  }
  const { op, value } = node
  // «Немає доступу» буває лише в чужого поля, а власна колонка його не має.
  if (op === "isHidden")
    return column.hidden === undefined
      ? refuse(`${path}.op`, LIMIT_REASONS.fieldPath)
      : [qualified(column, column.hidden)]
  // Реквізит несе й ознаку масиву; платформна колонка — лише тип.
  const refusal = filterOperatorRefusal(column.attribute ?? column, op)
  if (refusal !== undefined) return refuse(`${path}.op`, refusal)
  const name = qualified(column, column.column)
  const pairColumn = column.attribute?.pair
  const valuePath = `${path}.value`
  if (op === "isNull") {
    return pairColumn === undefined
      ? [`${name} IS NULL`]
      : [
          `(${qualified(column, pairColumn.typeColumn)} IS NULL AND ${name} IS NULL)`,
        ]
  }
  // `= NULL` у тризначній логіці SQL мовчки дав би порожню множину (В5).
  const notNull = (item: unknown, at: string, reason?: string) => {
    if (item === null) refuse(at, reason)
    return item
  }
  if (op === "in") {
    const items = (value as unknown[]).map((item, i) =>
      notNull(item, `${valuePath}.${i}`, "use-isNull")
    )
    if (pairColumn !== undefined) {
      // Тут `OR` на елемент, а не масив, тож межа — мережева й для хука
      if (items.length > FILTER_IN_MAX) return refuse(valuePath)
      const pairs = items.map((item, i) =>
        pairEquals(column, item, `${valuePath}.${i}`)
      )
      return [
        "(",
        ...pairs.flatMap((p, i) => (i === 0 ? p : [" OR ", ...p])),
        ")",
      ]
    }
    // Параметр на елемент, а не літерал масиву Postgres: елемент не
    // розбирається синтаксисом масиву (`NULL`, кома, лапки, `\`).
    const elements = items.map((item, i): Part => ({
      value: scalar(column, item, `${valuePath}.${i}`),
      cast: column.castType,
    }))
    return [
      `${name} = ANY(ARRAY[`,
      ...elements.flatMap((e, i) => (i === 0 ? [e] : [", ", e])),
      "])",
    ]
  }
  if (op === "contains") {
    const text = scalar(column, notNull(value, valuePath), valuePath)
    return [
      `${name} ILIKE `,
      { value: `%${escapePattern(text)}%`, cast: "text" },
    ]
  }
  if (op === "startsWith") {
    const text = scalar(column, notNull(value, valuePath), valuePath)
    // Значення — зв'язаний параметр усередині виразу правила T0: текст
    // правила ділиться навколо місця параметра.
    const around = (
      rule: (expression: string) => string,
      subject: string
    ): Part[] => {
      const [before, after] = rule(PARAMETER).split(PARAMETER)
      return [
        `starts_with(${subject}, ${before}`,
        { value: text, cast: "text" },
        `${after})`,
      ]
    }
    // Точна умова за повним значенням — один вираз для поля пошуку й без
    // нього (читання даних «Запит читання»). `ILIKE` тут не годиться — він не
    // leakproof і під RLS індексом не стає.
    const exact = around(searchNormalization, searchNormalization(name))
    if (column.attribute?.search === undefined) return exact
    // Нормалізована колонка несе лише обмежений префікс значення: умова за
    // нею — діапазон індексу `text_pattern_ops` за префіксом запиту, тим
    // самим обмеженням; точна умова за повним значенням відкидає рядки, що
    // збіглися лише в межах префікса (запит довший за межу).
    return [
      "(",
      ...around(
        searchPrefixNormalization,
        qualified(column, column.attribute.search)
      ),
      " AND ",
      ...exact,
      ")",
    ]
  }
  notNull(
    value,
    valuePath,
    op === "eq" || op === "ne" ? "use-isNull" : undefined
  )
  if (pairColumn !== undefined) {
    const equals = pairEquals(column, value, valuePath)
    return op === "eq" ? equals : ["NOT ", ...equals]
  }
  const operand = scalar(column, value, valuePath)
  const values = column.attribute?.enumValues
  if (values !== undefined && op !== "eq" && op !== "ne")
    return [
      ...placeOf(name, values),
      ` ${COMPARISON[op]} ${enumPlace(values, value)}`,
    ]
  return [
    `${name} ${COMPARISON[op]} `,
    { value: operand, cast: column.castType },
  ]
}

function node(
  filter: ObjectFilter,
  columns: ReadonlyMap<string, FilterColumn>,
  path: string
): Part[] {
  if ("not" in filter) {
    return ["NOT (", ...node(filter.not, columns, `${path}.not`), ")"]
  }
  if ("and" in filter || "or" in filter) {
    const [key, children] =
      "and" in filter
        ? (["and", filter.and] as const)
        : (["or", filter.or] as const)
    const parts = children.map((child, i) =>
      node(child, columns, `${path}.${key}.${i}`)
    )
    const glue = ` ${key.toUpperCase()} `
    return ["(", ...parts.flatMap((p, i) => (i === 0 ? p : [glue, ...p])), ")"]
  }
  const parts = condition(filter, columns, path)
  const column = columns.get(filter.attribute)!
  const { hidden } = column
  // Невидимий рядок дає `NULL` кожному листу, а не всій умові: ні `isNull`, ні
  // `not` його не пропустить, а `or` за іншим полем — пропустить. Лише `isHidden`
  // питає саму ознаку: під обгорткою він не прийняв би нікого, і курсор згубив би
  // сховані рядки.
  return hidden === undefined || filter.op === "isHidden"
    ? parts
    : [
        `(CASE WHEN NOT ${qualified(column, hidden)} THEN `,
        ...parts,
        " ELSE NULL END)",
      ]
}

/**
 * Renders a filter tree against the catalog columns. Every refusal is
 * `command.invalid` with the input path and comes before any `bind`: the
 * statement's parameter list stays untouched.
 */
export function renderFilter(
  filter: ObjectFilter,
  columns: ReadonlyMap<string, FilterColumn>,
  bind: Bind,
  path: string
): { sql: string } | { error: CommandError } {
  let parts: Part[]
  try {
    parts = node(filter, columns, path)
  } catch (error) {
    if (error instanceof Refusal) return { error: error.error }
    throw error
  }
  // Зв'язування — лише після перевірки всього дерева.
  return { sql: bound(parts, bind) }
}

/**
 * What a filter says of the rows where `attribute` is NULL (`isNull`) or is not:
 * a filter that accepts the same of those rows, `true` — all of them, `false` —
 * none. The filter is already checked: {@link renderFilter} refuses by the
 * whole tree, this drops a part of it.
 */
// Порівняння з порожнім полем — «невідомо», а не «ні»: `NOT` над ним рядка теж
// не приймає. Окремого вузла для «невідомо» немає: лист стає тією сталою, за
// якої корінь рядка не прийме, — `false` під парним числом `not`, `true` під
// непарним. `positive` — ця парність.
export function filterWhereNull(
  filter: ObjectFilter,
  attribute: string,
  isNull: boolean,
  positive = true
): ObjectFilter | boolean {
  if ("not" in filter) {
    const inner = filterWhereNull(filter.not, attribute, isNull, !positive)
    return typeof inner === "boolean" ? !inner : { not: inner }
  }
  if ("and" in filter || "or" in filter) {
    const conjunction = "and" in filter
    const nodes = (conjunction ? filter.and : filter.or).map((child) =>
      filterWhereNull(child, attribute, isNull, positive)
    )
    // Стала, що вирішує вузол сама: `false` в `and`, `true` в `or`.
    if (nodes.includes(!conjunction)) return !conjunction
    const rest = nodes.filter((n) => typeof n !== "boolean")
    if (rest.length === 0) return conjunction
    if (rest.length === 1) return rest[0]!
    return conjunction ? { and: rest } : { or: rest }
  }
  if (filter.attribute !== attribute) return filter
  if (filter.op === "isNull") return isNull
  return isNull ? !positive : filter
}

/**
 * The owner id of a top-level `<parent> eq <id>` conjunct: the filter itself
 * or a direct operand of the root `and`. Під `or`, `not` чи `in` власник не
 * один, тож `undefined`.
 */
export function topLevelParentEq(
  filter: Filter | undefined,
  parentName: string
): unknown {
  if (filter === undefined) return undefined
  const conjuncts = "and" in filter ? filter.and : [filter]
  for (const conjunct of conjuncts) {
    if (
      "attribute" in conjunct &&
      conjunct.attribute === parentName &&
      conjunct.op === "eq"
    ) {
      return conjunct.value
    }
  }
  return undefined
}
