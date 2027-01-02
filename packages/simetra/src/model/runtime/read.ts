import { z } from "zod"
import {
  TURNOVER_PERIODICITIES,
  type VirtualTableKind,
} from "../kinds/standard"
import { metadataRefSchema } from "../schemas/metadata-ref"
import { LIMIT_REASONS } from "./errors"
import { strictMoment } from "./moment"
import type { rightsValueSchema } from "./rights-snapshot"

/**
 * Operators of a filter condition (`docs/architecture/data-read.md`
 * «Запит читання»).
 */
export const FILTER_OPERATORS = [
  "eq",
  "ne",
  "lt",
  "lte",
  "gt",
  "gte",
  "in",
  "isNull",
  "contains",
  "startsWith",
] as const

export type FilterOperator = (typeof FILTER_OPERATORS)[number]

/** Upper bound of values in one `in` condition. */
export const FILTER_IN_MAX = 200
/** Upper bound of filter tree depth; a condition alone has depth 1. */
export const FILTER_DEPTH_MAX = 8
/** Upper bound of filter tree nodes, combinators included. */
export const FILTER_NODES_MAX = 64

/** A leaf of the filter tree: one attribute, one operator. */
export interface FilterCondition {
  attribute: string
  op: FilterOperator
  value?: unknown
}

/** A read filter: a tree of `and`, `or`, `not` over conditions. */
export type Filter =
  { and: Filter[] } | { or: Filter[] } | { not: Filter } | FilterCondition

/**
 * A leaf that holds where the person has no access to the value: a reference on
 * the path of the field names a row the person does not see. Only for a field
 * through references, and only in `where` of a list or a count of an object; any
 * other condition on such a row holds neither itself nor under `not`.
 */
// Не в `FILTER_OPERATORS`: той перелік читають звіт, опис для агента, форма
// умови й повідомлення компілятора, а цей лист ставить курсор сторінки.
export interface HiddenCondition {
  attribute: string
  op: "isHidden"
  value?: undefined
}

/** The filter of a list or a count of an object: `isHidden` is a leaf too. */
export type ObjectFilter = ConditionTree<FilterCondition | HiddenCondition>

const OBJECT_OPERATORS = [...FILTER_OPERATORS, "isHidden"] as const

/**
 * Правила листа умови: оператор, арність, `in`. Спільні для листа фільтра
 * читання й листа `visibleWhen`, щоб два контракти не розійшлися. Повертає
 * текст відмови або `undefined`.
 */
export function conditionValueProblem(
  op: (typeof OBJECT_OPERATORS)[number],
  value: unknown,
  inMax: number = FILTER_IN_MAX
): string | undefined {
  if (op === "isNull" || op === "isHidden") {
    return value === undefined ? undefined : `${op} takes no value`
  }
  if (op === "in") {
    return Array.isArray(value) && value.length > 0 && value.length <= inMax
      ? undefined
      : `in takes an array of 1 to ${inMax} values`
  }
  return value === undefined ? `${op} takes a value` : undefined
}

/**
 * The leaf of a filter tree with the operator rules of a read filter.
 * `attribute` says what the leaf may name: an attribute of a read, a field of
 * a report.
 */
export const filterConditionSchema = (
  attribute: z.ZodType<string>,
  inMax?: number
) => conditionLeafSchema(attribute, z.enum(FILTER_OPERATORS), inMax)

function conditionLeafSchema<O extends (typeof OBJECT_OPERATORS)[number]>(
  attribute: z.ZodType<string>,
  op: z.ZodType<O>,
  inMax?: number
) {
  return z
    .strictObject({
      attribute,
      op,
      value: z.unknown().optional(),
    })
    .superRefine((condition, ctx) => {
      // `O` узагальнене, тож тип самого `condition` поля `op` не називає.
      const { op, value } = condition as { op: O; value?: unknown }
      const message = conditionValueProblem(op, value, inMax)
      if (message !== undefined) {
        // Код бачить стадія 1 у файлах; `filterSchema` його не переносить.
        ctx.addIssue({
          code: "custom",
          path: ["value"],
          message,
          params: { rule: "condition.value-invalid" },
        })
      }
    })
}

/**
 * Дерево `and`/`or`/`not` над листом: одна побудова для фільтра читання й
 * `visibleWhen`. Вузол без ключа дерева — лист.
 */
export function conditionTreeSchema<L extends z.ZodType>(
  leaf: L
): z.ZodType<ConditionTree<z.infer<L>>> {
  const node: z.ZodType<ConditionTree<z.infer<L>>> = z.lazy(() =>
    z.union([
      z.strictObject({ and: z.array(node).min(1) }),
      z.strictObject({ or: z.array(node).min(1) }),
      z.strictObject({ not: node }),
      leaf,
    ])
  )
  return node
}

/** The tree of `and`, `or`, `not` over leaves of type `L`. */
export type ConditionTree<L> =
  | { and: ConditionTree<L>[] }
  | { or: ConditionTree<L>[] }
  | { not: ConditionTree<L> }
  | L

// Порядок гілок вузла `conditionTreeSchema`: гілку вузла обирає наявний ключ.
const NODE_KEYS = ["and", "or", "not", "attribute"] as const

const objectAt = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

// Рахує до розбору й зупиняється на першому перевищенні: вороже дерево
// глибиною в тисячі не доходить до рекурсивного розбору Zod. Спільна для
// схеми й T4: ядро перевіряє фільтр з keyset-умовою до надсилання.
/**
 * Whether a filter tree stays within {@link FILTER_DEPTH_MAX} levels and
 * {@link FILTER_NODES_MAX} nodes. Safe on any input: it stops at the first
 * excess.
 */
export function filterWithinLimits(root: unknown): boolean {
  let nodes = 0
  const walk = (value: unknown, depth: number): boolean => {
    if (++nodes > FILTER_NODES_MAX || depth > FILTER_DEPTH_MAX) return false
    const node = objectAt(value)
    if (node === undefined) return true
    // Усі наявні ключі, а не перший: вузол з `and` і `or` (чи `not`) суворий
    // union однаково відхилить, але лише після рекурсії Zod у глибину другого.
    for (const key of ["and", "or"] as const) {
      const children = node[key]
      if (
        Array.isArray(children) &&
        !children.every((child) => walk(child, depth + 1))
      ) {
        return false
      }
    }
    return "not" in node ? walk(node.not, depth + 1) : true
  }
  return walk(root, 1)
}

const valueAt = (root: unknown, path: readonly PropertyKey[]): unknown =>
  path.reduce<unknown>(
    (value, key) =>
      typeof value === "object" && value !== null
        ? (value as Record<PropertyKey, unknown>)[key]
        : undefined,
    root
  )

/**
 * Точне місце відмови. Суворий union Zod 4 на невідомому операторі чи полі
 * дає `invalid_union` на самому вузлі й губить шлях усередині; гілку вузла
 * обирає наявний ключ, тож шлях іде в помилки саме цієї гілки. Вузол без
 * жодного з ключів — невідомий вузол: відмова на його шляху.
 */
function located(
  issue: z.core.$ZodIssue,
  root: unknown,
  base: readonly PropertyKey[]
): { path: PropertyKey[]; message: string } {
  const path = [...base, ...issue.path]
  if (issue.code !== "invalid_union") return { path, message: issue.message }
  const node = objectAt(valueAt(root, path))
  const branch =
    node === undefined ? -1 : NODE_KEYS.findIndex((key) => key in node)
  const [inner] = branch === -1 ? [] : (issue.errors[branch] ?? [])
  return inner === undefined
    ? { path, message: "unknown filter node" }
    : located(inner, root, path)
}

/** Судить дерево за `judge`, а описує його й віддає значення за `shape`. */
function judgedFilter<T>(
  judge: z.ZodType<T>,
  shape: z.ZodType<T>
): z.ZodType<T> {
  return z.preprocess((value, ctx) => {
    if (!filterWithinLimits(value)) {
      ctx.addIssue({
        code: "custom",
        message: `filter exceeds ${FILTER_DEPTH_MAX} levels or ${FILTER_NODES_MAX} nodes`,
      })
      return value
    }
    const parsed = judge.safeParse(value)
    if (!parsed.success) {
      const [issue] = parsed.error.issues
      if (issue !== undefined) {
        ctx.addIssue({ code: "custom", ...located(issue, value, []) })
      }
    }
    return value
  }, shape)
}

/**
 * Фільтри з межею значень `in`, яку дає вхід: `object` — списку й лічильника
 * об'єкта, `plain` — решти форм. Форма дерева в них одна: схема входу
 * інструмента агента несе її раз, у `$defs`, і `isHidden` у ній не називає.
 */
function filterSchemasOf(inMax: number): {
  plain: z.ZodType<Filter>
  object: z.ZodType<ObjectFilter>
} {
  const object: z.ZodType<ObjectFilter> = conditionTreeSchema(
    conditionLeafSchema(
      z.string(),
      z.enum(OBJECT_OPERATORS).meta({ enum: [...FILTER_OPERATORS] }),
      inMax
    )
  ) as z.ZodType<ObjectFilter>
  const plain = conditionTreeSchema(filterConditionSchema(z.string(), inMax))
  return {
    plain: judgedFilter(plain, object as z.ZodType<Filter>),
    object: judgedFilter(object, object),
  }
}

/**
 * A read filter tree (`docs/architecture/data-read.md` «Запит читання»): `{ and
 * }`, `{ or }`, `{ not }` and `{ attribute, op, value? }`, bounded in depth,
 * nodes and `in` values.
 */
export const filterSchema: z.ZodType<Filter> =
  filterSchemasOf(FILTER_IN_MAX).plain

/**
 * Upper bound of one server read page of an object, of its tabular section and
 * of the keys of `known` (`docs/architecture/data-read.md` «Запит читання»). A
 * register page has its own bound, {@link REGISTER_READ_LIMIT_MAX}.
 */
export const READ_LIMIT_MAX = 200
/**
 * Upper bound of one page of a register. It differs from
 * {@link READ_LIMIT_MAX} because a view of a register is replaced whole and
 * grows by one larger request (ADR-0185), while a view of an object reads on
 * page by page.
 */
export const REGISTER_READ_LIMIT_MAX = 2_000
/** Upper bound of `offset`; deeper pages go by keyset. */
export const READ_OFFSET_MAX = 10_000
/** Upper bound of a count; past it the count comes `capped`. */
export const READ_COUNT_CAP = 10_000
/** Upper bound of `orderBy` attributes, the key aside: the key may follow last. */
export const ORDER_BY_MAX = 4

/**
 * Sort order of a page: catalog attributes, then the key. The key goes only
 * last; without it the server appends the key ascending.
 */
export const orderBySchema = z
  .array(
    z.strictObject({
      attribute: z.string(),
      direction: z.enum(["asc", "desc"]),
      nulls: z.enum(["first", "last"]).optional(),
    })
  )
  .min(1)
  .max(ORDER_BY_MAX + 1)

export type OrderBy = z.infer<typeof orderBySchema>

/** Upper bound of `include` attributes in one read (`docs/architecture/data-read.md` «Запит читання»). */
export const INCLUDE_MAX = 16
/**
 * Upper bound of lines of one tabular section a read returns whole; past it
 * the read is refused with `tabular-too-large`, never truncated.
 */
export const TABULAR_LINES_MAX = 5_000
/** Upper bound of `groupBy` attributes in one read. */
export const GROUP_BY_MAX = 4
/** Upper bound of `sum` attributes in one read. */
export const SUM_MAX = 16
/**
 * Upper bound of groups a read over the network returns; past it the read is
 * refused with `too-many-groups`, never truncated. `ctx.read` has its own
 * ({@link HOOK_READ_LIMITS}).
 */
export const READ_GROUPS_MAX = 1_000

/**
 * Upper bound of the fields in `values` of one read by keys, by their weight: see
 * {@link fieldWeight}.
 */
export const LIST_VALUES_MAX = 32

/** Кожне ім'я — один раз: відмова на кожному дублі, за шляхом `at(i)`. */
const refineUnique = (
  names: readonly string[],
  ctx: z.RefinementCtx,
  at: (index: number) => (number | string)[],
  message = "repeated name"
): void => {
  const seen = new Set<string>()
  names.forEach((name, i) => {
    if (seen.has(name)) {
      ctx.addIssue({ code: "custom", path: at(i), message })
    }
    seen.add(name)
  })
}

// Postgres рівняє UUID без регістру: повтор в іншому регістрі дав би два збіги
// одного рядка в `unnest` і дубль рядка у відповіді.
const refineUniqueKeys = (
  keys: readonly string[],
  ctx: z.RefinementCtx,
  at: (index: number) => (number | string)[]
): void =>
  refineUnique(
    keys.map((key) => key.toLowerCase()),
    ctx,
    at,
    "repeated key"
  )

/** Непорожній перелік імен, кожне — один раз. */
const uniqueNames = (max?: number) => {
  const names = z.array(z.string()).min(1)
  return (max === undefined ? names : names.max(max)).superRefine((list, ctx) =>
    refineUnique(list, ctx, (i) => [i])
  )
}

/**
 * Single-target `Ref` attributes whose target rows come along with the read,
 * each named once.
 */
export const includeSchema = uniqueNames(INCLUDE_MAX)

// Порожній перелік дозволено: це підсумок усієї вибірки одним рядком.
const groupBySchema = z
  .array(z.strictObject({ attribute: z.string() }))
  .max(GROUP_BY_MAX)
  .superRefine((list, ctx) =>
    refineUnique(
      list.map((item) => item.attribute),
      ctx,
      (i) => [i, "attribute"]
    )
  )

// Одне визначення на всі форми, як у джерела регістра: з `id` схема входу
// інструмента несе посилання раз, у `$defs`.
const readRefSchema = metadataRefSchema.meta({
  id: "ReadRef",
  description: "An object or a register by kind and logical name.",
})

const cardQuerySchema = z
  .strictObject({
    object: readRefSchema,
    id: z.guid(),
    /** `true` — every section; otherwise the named ones. */
    tabularSections: z.union([z.literal(true), uniqueNames()]).optional(),
    include: includeSchema.optional(),
  })
  .meta({
    description:
      "A card: the whole row by `id`, lazy attributes included. `tabularSections` adds its lines, `include` the rows its single-target Ref attributes point to.",
  })

const ownerLinesQuerySchema = z
  .strictObject({
    object: readRefSchema,
    tabularSection: z.string(),
    owner: z.guid(),
  })
  .meta({
    description:
      "All lines of the tabular section of one owner (`owner` is its id), with `ownerVersion`.",
  })

const valuesQuerySchema = z
  .strictObject({
    object: readRefSchema,
    keys: z
      .array(z.guid())
      .min(1)
      .max(READ_LIMIT_MAX)
      .superRefine((keys, ctx) => refineUniqueKeys(keys, ctx, (i) => [i])),
    // Кожне поле важить щонайменше одиницю, тож зайве видно й без каталогу;
    // вагу посилань на кілька видів судить читання.
    values: z
      .array(z.string())
      .min(1)
      .superRefine((names, ctx) => {
        if (names.length > LIST_VALUES_MAX) {
          ctx.addIssue({
            code: "custom",
            path: [LIST_VALUES_MAX],
            message: `${LIMIT_REASONS.listValuesTooMany}: values take up to ${LIST_VALUES_MAX} fields; send the rest in another read.`,
            params: { reason: LIMIT_REASONS.listValuesTooMany },
          })
          return
        }
        refineUnique(names, ctx, (i) => [i])
      }),
  })
  .meta({
    description: `\`cells\` of rows by \`keys\`: fields through references in \`values\`, up to ${LIST_VALUES_MAX}.`,
  })

// Момент параметра — той самий строгий розбирач, що й `ctx.balances`
// `{ date }`: дата без поясу відмовляє, бо день визначає пояс проєкту.
const momentSchema = z
  .string()
  .refine((text) => strictMoment(text) !== undefined, {
    message: "moment must be an ISO date-time with an explicit zone",
  })

/**
 * Virtual tables a read may name: `sliceLast` belongs to a periodic
 * information register, the rest to an accumulation register.
 */
export const VIRTUAL_TABLE_KINDS = [
  "balance",
  "balanceAndTurnovers",
  "turnovers",
  "turnoversByPeriod",
  "sliceLast",
] as const satisfies readonly VirtualTableKind[]

const VIRTUAL_TABLE_KEY = "virtualTable"

/**
 * The `source` of a register read: the records, the movements or a virtual
 * table with its parameters. `recorder.object` is the only part that differs
 * between the logical and the wire form, so both are built here.
 */
// Не суворий union: Zod 4 губить у ньому шлях відмови, тож гілку обирає
// ключ `virtualTable` до розбору, як `queryFormSchema` обирає форму.
export function registerSourceSchema<const O extends z.ZodType>(object: O) {
  // Одне визначення на обидві таблиці: з `id` схема входу інструмента несе
  // документ раз, у `$defs`.
  const recorder = z
    .strictObject({ object, id: z.guid() })
    .meta({ id: "Recorder" })
  // Межа за документом — одна для залишку й зрізу. Функція віртуальної таблиці
  // бере її лише разом з моментом, а `inclusive` — лише разом з документом; інше
  // поєднання вона мовчки читає як простіше, тобто дає інше число без відмови.
  // Судить наявність поля, а не значення.
  const boundByDocument = <const K extends "balance" | "sliceLast">(
    kind: K,
    description: string
  ) =>
    z
      .strictObject({
        virtualTable: z.literal(kind),
        at: momentSchema.optional(),
        recorder: recorder.optional(),
        inclusive: z.boolean().optional(),
      })
      .superRefine((source, ctx) => {
        if (source.recorder !== undefined && source.at === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["recorder"],
            message:
              "recorder without at: the bound is a document at its moment; add at, the moment of that document, or remove recorder",
          })
        }
        if (source.inclusive !== undefined && source.recorder === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["inclusive"],
            message:
              "inclusive without recorder: it says whether the movements of that document count; add recorder and at, or remove inclusive",
          })
        }
      })
      .meta({ description })
  const balance = boundByDocument(
    "balance",
    "The balance of a balance register, now or up to and including `at`. `recorder` bounds it by that document at its moment `at`; `inclusive` counts its movements too."
  )
  // `from` і `to` обов'язкові: `null` — відкрита межа, відсутній ключ — помилка.
  const turnoverRange = <const K extends "balanceAndTurnovers" | "turnovers">(
    kind: K,
    description: string
  ) =>
    z
      .strictObject({
        virtualTable: z.literal(kind),
        from: momentSchema.nullable(),
        to: momentSchema.nullable(),
      })
      .meta({ description })
  const branches = {
    balance,
    balanceAndTurnovers: turnoverRange(
      "balanceAndTurnovers",
      "Opening balance, receipt, expense and closing balance of a balance register from `from` to `to`, both included; `null` is an open bound."
    ),
    turnovers: turnoverRange(
      "turnovers",
      "Turnovers of a turnover register from `from` to `to`, both included; `null` is an open bound."
    ),
    turnoversByPeriod: z
      .strictObject({
        virtualTable: z.literal("turnoversByPeriod"),
        from: momentSchema.nullable(),
        to: momentSchema.nullable(),
        periodicity: z.enum(TURNOVER_PERIODICITIES, {
          error: `read.periodicity-unknown: turnovers by period have no such periodicity. A row covers one period, so the periodicity is one of ${TURNOVER_PERIODICITIES.join(", ")}; pass one of them as periodicity.`,
        }),
      })
      .meta({
        description:
          "Turnovers of an accumulation register from `from` to `to`, both included (`null` is an open bound), by period: `period` is the first day of the period. `recorder` gives a row per day and document, with its earliest moment in `recorderMoment`.",
      }),
    sliceLast: boundByDocument(
      "sliceLast",
      "The last record of each key of a periodic information register, up to and including `at` or the newest; `recorder` and `inclusive` as in `balance`, only in periodicity Recorder."
    ),
  }
  return z.preprocess(
    (value, ctx) => {
      if (value === "records" || value === "movements") return value
      const source = objectAt(value)
      const name = source?.[VIRTUAL_TABLE_KEY]
      if (source === undefined) {
        ctx.addIssue({
          code: "custom",
          message: `read.source-unknown: the source names no table of a register. A source is a table or a virtual table; pass "records" for an information register that the application writes itself, "movements" for a register that documents write, or an object with virtualTable, one of ${VIRTUAL_TABLE_KINDS.join(", ")}.`,
        })
      } else if (typeof name !== "string" || !Object.hasOwn(branches, name)) {
        ctx.addIssue({
          code: "custom",
          path: [VIRTUAL_TABLE_KEY],
          message: `read.virtual-table-unknown: the platform has no such virtual table. virtualTable is one of ${VIRTUAL_TABLE_KINDS.join(", ")}; pass one of them, or make source the string "records" or "movements" to read the table itself.`,
        })
      } else {
        const parsed = branches[name as keyof typeof branches].safeParse(value)
        const [issue] = parsed.success ? [] : parsed.error.issues
        if (issue !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: issue.path,
            message: issue.message,
          })
        }
      }
      return value
    },
    z.union([
      z.literal("records").meta({
        description:
          "The records of an independent information register, one row per key.",
      }),
      z.literal("movements").meta({
        description:
          "The movements of a register that documents write, one row each.",
      }),
      balance,
      branches.balanceAndTurnovers,
      branches.turnovers,
      branches.turnoversByPeriod,
      branches.sliceLast,
    ])
  )
}

// Одне визначення на три форми: з `id` схема входу інструмента несе джерело раз,
// у `$defs`, а не в кожній формі регістра.
const logicalSourceSchema = registerSourceSchema(readRefSchema).meta({
  id: "RegisterSource",
})

/** The forms of a read, in the order {@link queryFormSchema} expects. */
export type QueryForms = readonly [
  card: z.ZodType,
  list: z.ZodType,
  count: z.ZodType,
  ownerLines: z.ZodType,
  sectionList: z.ZodType,
  sectionCount: z.ZodType,
  registerPage: z.ZodType,
  registerCount: z.ZodType,
  groups: z.ZodType,
  registerGroups: z.ZodType,
  values: z.ZodType,
]

/**
 * Форму обирає наявний ключ: `register` — форми регістра (`groupBy` — групи,
 * `count` — лічильник, інакше сторінка); `groupBy` — групи об'єкта;
 * `tabularSection` — форми ТЧ (`owner` — «ТЧ власника», `count` — лічильник,
 * інакше сторінка); `id` — картка, `keys` чи `values` — значення за ключами,
 * `count` — лічильник, інакше список. `register` перевіряється першим: `{ register, id }`
 * не картка, а форма регістра з зайвим ключем. `groupBy` перемагає решту
 * ключів: відмова тоді називає зайвим чужий ключ, а не відсутній
 * `limit`. Індекс — у порядку {@link QueryForms}.
 */
function formIndex(value: unknown): number {
  const query = objectAt(value) ?? {}
  if ("register" in query) {
    if ("groupBy" in query) return 9
    return "count" in query ? 7 : 6
  }
  if ("groupBy" in query) return 8
  if ("tabularSection" in query) {
    if ("owner" in query) return 3
    return "count" in query ? 5 : 4
  }
  if ("id" in query) return 0
  if ("keys" in query || "values" in query) return 10
  return "count" in query ? 2 : 1
}

/**
 * A read query schema over its forms: the form is picked by its keys
 * before parsing, so a refusal keeps its path. Shared by the logical and the
 * wire form of a read, so both pick a form by one rule.
 */
// Не суворий union: Zod 4 губить у ньому шлях відмови (`invalid_union` на
// корені), тож union лишається лише для типу й JSON-схеми входу MCP.
export function queryFormSchema<const F extends QueryForms>(forms: F) {
  return z.preprocess((value, ctx) => {
    const parsed = forms[formIndex(value)]!.safeParse(value)
    if (!parsed.success) {
      const [issue] = parsed.error.issues
      if (issue !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: issue.path,
          message: issue.message,
          // Причина відмови форми — теж: за нею клієнт знає, що робити далі.
          ...(issue.code === "custom" && issue.params !== undefined
            ? { params: issue.params }
            : {}),
        })
      }
    }
    return value
  }, z.union(forms))
}

/** Upper bounds of one read that its entrance sets. */
export interface ReadLimits {
  /** Values of one `in`. */
  readonly in: number
  /** Rows of a page of an object or of a tabular section. */
  readonly page: number
  /** Rows of a page of a register. */
  readonly registerPage: number
  /** Groups of a read with `groupBy`. */
  readonly groups: number
}

/** The bounds of every read that comes over the network. */
export const READ_LIMITS: ReadLimits = {
  in: FILTER_IN_MAX,
  page: READ_LIMIT_MAX,
  registerPage: REGISTER_READ_LIMIT_MAX,
  groups: READ_GROUPS_MAX,
}

/**
 * The bounds of `ctx.read` in a hook: as many keys, rows and groups as a tabular
 * section may have lines. One read then finds the prices of a whole document or
 * the sums of all objects of a report field, and no line is lost to a page. The code is the application's own, not a request.
 */
export const HOOK_READ_LIMITS: ReadLimits = {
  in: TABULAR_LINES_MAX,
  page: TABULAR_LINES_MAX,
  registerPage: TABULAR_LINES_MAX,
  groups: TABULAR_LINES_MAX,
}

/**
 * The schema of a server read under the bounds of its entrance. One builder, so
 * a form or a rule cannot differ between a request and a hook.
 */
export function readQuerySchemaOf(limits: ReadLimits) {
  const { plain: filter, object: objectFilter } = filterSchemasOf(limits.in)
  const listQuerySchema = z
    .strictObject({
      object: readRefSchema,
      where: objectFilter.optional(),
      orderBy: orderBySchema.optional(),
      offset: z.int().min(0).max(READ_OFFSET_MAX).optional(),
      limit: z.int().min(1).max(limits.page),
      include: includeSchema.optional(),
    })
    .meta({
      description:
        "A page of rows without lazy attributes. The key sorts last; past the offset limit sort by the key alone and continue with a `where` on it.",
    })
  const countQuerySchema = z
    .strictObject({
      object: readRefSchema,
      where: objectFilter.optional(),
      count: z.literal(true),
    })
    .meta({
      description: `A count of rows; past ${READ_COUNT_CAP} it stops and comes \`capped\`. For an exact number use \`groupBy: []\`.`,
    })
  const groupsQuerySchema = z
    .strictObject({
      object: readRefSchema,
      where: filter.optional(),
      groupBy: groupBySchema,
      sum: uniqueNames(SUM_MAX).optional(),
    })
    .meta({
      description:
        "Groups with an exact `count` and optional sums, whole or refused with too-many-groups; no order or paging. `groupBy: []` is one total row. A `null` key is a group of its own.",
    })
  const sectionListQuerySchema = z
    .strictObject({
      object: readRefSchema,
      tabularSection: z.string(),
      where: filter.optional(),
      orderBy: orderBySchema.optional(),
      offset: z.int().min(0).max(READ_OFFSET_MAX).optional(),
      limit: z.int().min(1).max(limits.page),
    })
    .meta({
      description:
        "A page of lines of a tabular section over all owners; the owner is the attribute `parent`.",
    })
  const sectionCountQuerySchema = z
    .strictObject({
      object: readRefSchema,
      tabularSection: z.string(),
      where: filter.optional(),
      count: z.literal(true),
    })
    .meta({
      description:
        "A count of lines of a tabular section over all owners, capped like a count of rows.",
    })
  const registerPageQuerySchema = z
    .strictObject({
      register: readRefSchema,
      source: logicalSourceSchema,
      where: filter.optional(),
      orderBy: orderBySchema.optional(),
      offset: z.int().min(0).max(READ_OFFSET_MAX).optional(),
      limit: z.int().min(1).max(limits.registerPage),
    })
    .meta({ description: "A page of a register `source`." })
  const registerCountQuerySchema = z
    .strictObject({
      register: readRefSchema,
      source: logicalSourceSchema,
      where: filter.optional(),
      count: z.literal(true),
    })
    .meta({
      description: `A count of the rows of a register \`source\`; past ${READ_COUNT_CAP} it stops and comes \`capped\`.`,
    })
  const registerGroupsQuerySchema = z
    .strictObject({
      register: readRefSchema,
      source: logicalSourceSchema,
      where: filter.optional(),
      groupBy: groupBySchema,
      sum: uniqueNames(SUM_MAX).optional(),
    })
    .meta({
      description:
        "Groups of a register `source`, by the rules of the groups of an object.",
    })
  return queryFormSchema([
    cardQuerySchema,
    listQuerySchema,
    countQuerySchema,
    ownerLinesQuerySchema,
    sectionListQuerySchema,
    sectionCountQuerySchema,
    registerPageQuerySchema,
    registerCountQuerySchema,
    groupsQuerySchema,
    registerGroupsQuerySchema,
    valuesQuerySchema,
  ])
}

/**
 * A server read (`docs/architecture/data-read.md` «Запит читання»): a card by
 * id (with its tabular sections), a page by filter tree, a capped count, or
 * groups with exact counts and sums; a card and a page may include the rows of
 * `Ref` targets. Fields through references come beside the rows of a page, or
 * alone for rows named by keys. A tabular section is read as the lines of one owner, a page or
 * a count. Groups cover every row the user may see, in all their tenants: for
 * one tenant `where` names the scope attribute, for a total per tenant
 * `groupBy` does. Sums over register `movements` add the columns as they are,
 * without the sign of the movement kind or `active`; a balance or a turnover
 * comes from the virtual table.
 */
export const readQuerySchema = readQuerySchemaOf(READ_LIMITS)

/** Every read form the server accepts: object forms and register forms. */
export type ServerReadQuery = z.infer<typeof readQuerySchema>

/** Register read forms (told apart by the `register` key). */
export type RegisterReadQuery = Extract<ServerReadQuery, { register: unknown }>

/**
 * Object read forms only; register forms are `ServerReadQuery`. The T4 core
 * reads a register page as a read part of its own.
 */
export type ReadQuery = Exclude<ServerReadQuery, { register: unknown }>

/**
 * The cell of a field through references that is itself a reference: the key of
 * the row and the parts of its name. An empty reference is `null`.
 */
export interface ReferenceCell {
  /** `"<Kind>.<Name>"`; only in a field that refers to several kinds. */
  type?: string
  id: string
  /** `null` — the row has no name. */
  name: string | null
  /** The date of a document named by its number: UTC, as a `DateTime` in a row. */
  date?: string
}

/**
 * The values of fields beside a row, by field name: a field through references
 * is not in the row itself. A field that is a reference to an object holds a
 * {@link ReferenceCell}. `hidden` names the fields the person has no access
 * to; `values` holds `null` for them, and never the key of the hidden row.
 */
export interface ReadCells {
  readonly values: Readonly<Record<string, unknown>>
  readonly hidden?: readonly string[]
}

/** Rows of a read in the logical form: decoded, keyed by logical names. */
export interface ReadRows {
  rows: Record<string, unknown>[]
  /**
   * The fields through references that a list or a read by keys names
   * ({@link cellFields}): one entry per row, in the order of `rows`. Absent when
   * it names none.
   */
  cells?: ReadCells[]
  /** Rows of included targets keyed `"<kind>.<name>"`. */
  included?: Record<string, Record<string, unknown>[]>
  /** The owner version read by the same statement as the tabular rows. */
  ownerVersion?: number
  /**
   * The page was cut by the response budget: more rows exist. Only a page can
   * carry it, and only through the data handler's response budget — the
   * server read engine itself never sets it.
   */
  more?: true
}

/** A count under RLS; `capped` — there are more than {@link READ_COUNT_CAP}. */
export interface ReadCount {
  count: number
  capped?: true
}

/**
 * The groups of a read: one entry per distinct key of the grouped attributes,
 * with the exact row count and the requested sums. The key is complete: an
 * empty value is `null` and a group of its own. A sum of an `Integer`,
 * `SmallInt` or `BigInt` attribute is a `bigint` (although an `Integer` value
 * in a row is a `number`), a sum of a `Numeric` is a string, and a group
 * without any non-empty value sums to `null`, not to zero. The server promises
 * no order of the groups: the set is complete and the consumer sorts it.
 */
export interface ReadGroups {
  groups: {
    key: Record<string, unknown>
    count: number
    sum?: Record<string, bigint | string | null>
  }[]
}

export type ReadResult = ReadRows | ReadCount | ReadGroups

/** The result shape of a query: groups, a count, or rows for any other form. */
export type ReadResultOf<Q> = Q extends { groupBy: unknown }
  ? ReadGroups
  : Q extends { count: true }
    ? ReadCount
    : ReadRows

/**
 * Upper bound of parts in one `read` request (`docs/architecture/data-read.md`
 * «Конверт і обробник»).
 */
export const READ_BATCH_MAX = 16
/**
 * Upper bound of database statements of the parts and `include` targets of
 * one `read` request; past it the request fails with `batch-too-large`
 * before the database.
 */
export const READ_BATCH_STATEMENTS_MAX = 32
/**
 * Upper bound of different fields through references that the order and the
 * condition of one read name together; {@link foreignFields} counts them.
 */
export const READ_FOREIGN_FIELDS_MAX = 16
/**
 * Upper bound of reads of one `read` request whose order or condition names a
 * field through references: a list and its count.
 */
export const READ_BATCH_FOREIGN_MAX = 2
/** Upper bound of reads by `keys` in one `read` request. */
export const READ_BATCH_VALUES_MAX = 1

/** The row version epoch of a database: 64 lowercase hex (a hash). */
export const versionEpochSchema = z.string().regex(/^[0-9a-f]{64}$/)

// Версія — текст, як колонка версії у формі передачі: `bigint` бази JSON
// числом не несе. Нуль версією не буває, тож нижня межа — 1.
const knownVersionSchema = z
  .string()
  .regex(/^[1-9]\d{0,15}$/)
  .refine((version) => Number.isSafeInteger(Number(version)), {
    message: "version past 2^53 - 1",
  })

/**
 * Rows the client already holds, for a conditional read
 * (`docs/architecture/data-read.md` «Умовне читання й епоха версій»): the epoch
 * they were read in and, position by position, a key and its version. Only a
 * part of a `read` request carries it, never `ReadQuery`.
 */
export const knownSchema = z
  .strictObject({
    epoch: versionEpochSchema,
    keys: z.array(z.guid()).max(READ_LIMIT_MAX),
    versions: z.array(knownVersionSchema).max(READ_LIMIT_MAX),
  })
  .superRefine((known, ctx) => {
    if (known.keys.length !== known.versions.length) {
      ctx.addIssue({
        code: "custom",
        path: ["versions"],
        message: "versions must match keys one to one",
      })
    }
    refineUniqueKeys(known.keys, ctx, (i) => ["keys", i])
  })

export type KnownVersions = z.infer<typeof knownSchema>

/**
 * Whether a read query form may carry `known`: a list or a card, without
 * `tabularSections`; `include` is allowed. A register form, a groups form and a
 * read of values by keys never carry it. Any other form is refused with
 * `reason: "known-form"`.
 */
// Маркер заміняє рядок шапки за ключем; ТЧ, лічильник і групи ключа рядка не
// мають, а частина значень рядка не несе.
// З `include` маркер несе колонки посилань, тож id цілей відомі. Форму
// визначають ключі, як і `formIndex`.
export function knownFormAllowed(query: object): boolean {
  return ![
    "tabularSection",
    "count",
    "tabularSections",
    "register",
    "groupBy",
    "keys",
    "values",
  ].some((key) => Object.hasOwn(query, key))
}

/**
 * A read query as one part of a `read` request, with the rows it knows. `Q`
 * — the forms of the side: the default is the object forms; the server and a
 * register page of T4 take `ServerReadQuery`. A register form never knows rows.
 */
export interface ReadQueryPart<Q extends ServerReadQuery = ReadQuery> {
  type: "query"
  query: Q
  known?: KnownVersions
}

/** The rights snapshot as one part; `known` — the `rightsVersion` the client holds. */
export interface ReadRightsPart {
  type: "rights"
  known?: string
}

/**
 * One part of a `read` request (`docs/architecture/data-read.md`
 * «Конверт і обробник»), told apart by `type`.
 */
export type ReadPart = ReadQueryPart | ReadRightsPart

/** One part of a `read` request the server reads: object and register forms. */
export type ServerReadPart = ReadQueryPart<ServerReadQuery> | ReadRightsPart

/**
 * A row the server left out because the client holds it
 * (`docs/architecture/data-read.md` «Умовне читання й епоха версій»): `known` —
 * its position in the part's `known`; `copies` — the values of the object's
 * `copy` attributes by logical name, which the client cannot keep, and, in a
 * read with `include`, the values of the reference attributes it lists.
 */
export interface KnownMarker {
  known: number
  copies?: Record<string, unknown>
}

/** The value of a query part: a count, groups, or rows among which may be markers. */
export type ReadQueryValue =
  | ReadCount
  | ReadGroups
  | (Omit<ReadRows, "rows"> & {
      rows: Array<Record<string, unknown> | KnownMarker>
    })

/** The value of one read part: a query value or the value of a `rights` part. */
export type ReadPartValue = ReadQueryValue | z.infer<typeof rightsValueSchema>
