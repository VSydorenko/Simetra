import type { Node } from "libpg-query"
import type { SqlParser } from "simetra/compiler"
import { isObjectTable, quoteIdent, type CatalogColumn } from "simetra/model"
import type { KeyFacts } from "./group-rules-facts"
import type { ReplayOutcome } from "./group-rules-replay"
import {
  bareOf,
  columnIn,
  columnsOf,
  DEFAULT_OPCLASS,
  desiredObjects,
  ENUM_OPCLASS,
  imageOf,
  keyOf,
  sameMeaning,
  tableAt,
  typeChange,
  typeParts,
  type Court,
  type Sides,
  type TypeChange,
} from "./group-rules-expressions"
import { strings } from "./promotion/replacements"

/** Суд унікальності групи (спека промоції §8.1). */

/** Не відкладена — найстрогіша. */
const deferral = (k: Pick<KeyFacts, "deferrable" | "deferred">): number =>
  k.deferrable ? (k.deferred ? 2 : 1) : 0

/** Тексти виразів ключа й предиката індексу (`readEquivalenceObjects`). */
function indexTexts(
  key: string | undefined
): { keys: readonly string[]; where: string | null } | undefined {
  const parts = key === undefined ? [] : (JSON.parse(key) as unknown[])
  // Ключ обмеження — `[вид, текст]`: виразів і предиката воно не має
  return parts.length < 10
    ? undefined
    : { keys: parts[4] as string[], where: parts[9] as string | null }
}

/** Дерева виразів ключа й предиката старого індексу, у старих назвах. */
function indexTrees(definition: string, parse: SqlParser) {
  const parsed = parse(definition)
  const stmt = parsed.ok ? parsed.statements[0]?.stmt : undefined
  return stmt !== undefined && "IndexStmt" in stmt
    ? {
        keys: (stmt.IndexStmt.indexParams ?? []).map((n) =>
          "IndexElem" in n ? n.IndexElem.expr : undefined
        ),
        where: stmt.IndexStmt.whereClause,
      }
    : { keys: [], where: undefined }
}

/**
 * Чи тримає стару унікальність якась бажана: той самий ключ чи його підмножина
 * без слабшої умови. Обмеження, індекс і первинний ключ взаємозамінні. Стара
 * колонка, якої бажане правило не читає, не заважає: без неї воно строгіше.
 */
export function heldUnique(
  c: Court,
  s: Sides,
  was: KeyFacts,
  variants: readonly ReplayOutcome[]
): boolean {
  const trees = indexTrees(was.definition, c.parse)
  return c.desiredRules.rules.some((r) => {
    if (r.schema !== s.table.schema || r.table !== s.table.to) return false
    if (
      r.kind !== "primaryKey" &&
      r.kind !== "index" &&
      !(r.kind === "constraint" && r.facts.type !== "c")
    )
      return false
    const facts = r.facts as KeyFacts
    return holds(c, s, was, trees, variants, {
      ...facts,
      texts: indexTexts(
        desiredObjects(c, s, "index").find((o) => o.name === r.name)?.key
      ),
    })
  })
}

/** Унікальність нового боку; `texts` — друк її виразів і предиката. */
type NewKey = Omit<KeyFacts, "type" | "definition" | "columns"> & {
  texts: ReturnType<typeof indexTexts>
}

function holds(
  c: Court,
  s: Sides,
  was: KeyFacts,
  trees: ReturnType<typeof indexTrees>,
  variants: readonly ReplayOutcome[],
  now: NewKey
): boolean {
  const count = Math.max(
    1,
    ...was.columns.map((name) => bareOf(c, s, name).length)
  )
  if (
    !now.unique ||
    !now.valid ||
    !now.ready ||
    deferral(now) > deferral(was) ||
    (was.nullsNotDistinct && !now.nullsNotDistinct)
  )
    return false
  return Array.from({ length: count }, (_, k) => k).some((k) => {
    const replayed = indexTexts(keyOf(variants[k]))
    if (
      now.predicate !== null &&
      !(
        replayed !== undefined &&
        replayed.where !== null &&
        replayed.where === now.texts?.where &&
        trees.where !== undefined &&
        sameMeaning(c, s, columnsOf(trees.where), k, trees.where)
      )
    )
      return false
    // Кожен новий ключ — зі свого старого: два реквізити однієї колонки разом
    // пропустили б повтор у кожному з них
    const used = new Set<number>()
    return now.keys.every((key, j) => {
      const i = was.keys.findIndex((old, at) => {
        if (used.has(at)) return false
        if (old.column !== null)
          return (
            key.column !== null &&
            (now.predicate === null
              ? bareOf(c, s, old.column).includes(key.column)
              : imageOf(c, s, old.column, k) === key.column) &&
            sameEquality(old, key, typeChange(c, s, old.column, key.column))
          )
        const tree = trees.keys[at]
        return (
          key.column === null &&
          tree !== undefined &&
          replayed !== undefined &&
          replayed.keys[at] === now.texts?.keys[j] &&
          old.opclass === key.opclass &&
          old.collation === key.collation &&
          sameMeaning(c, s, columnsOf(tree), k, undefined)
        )
      })
      used.add(i)
      return i >= 0
    })
  })
}

/** Чи рівність ключа-колонки та сама: за індексом, а не за колонкою. */
function sameEquality(
  was: KeyFacts["keys"][number],
  now: KeyFacts["keys"][number],
  change: TypeChange
): boolean {
  switch (change.type) {
    case "same":
      return was.opclass === now.opclass && was.collation === now.collation
    case "wider":
    case "number":
      return (
        was.opclass === DEFAULT_OPCLASS[change.from] &&
        now.opclass === DEFAULT_OPCLASS[change.to]
      )
    case "label":
      return (
        was.opclass === ENUM_OPCLASS &&
        now.opclass === DEFAULT_OPCLASS[change.to]
      )
    case "other":
      return false
  }
}

// Чим оголосити правило у виді

/**
 * Що робить із рядком `unique` реквізиту, який бере стару колонку `column`
 * (спека промоції §8.1). Виведено з правила й метаданих, тож на копії й на цілі
 * воно те саме: поле входить до `contentHash`.
 */
export type UniqueExit = {
  /**
   * Колонки старого ключа в старих назвах; поля немає, коли це рівно `column`.
   * Рядок переліку називає їх усі.
   */
  over?: string[]
} &
  /** Рядок зникає; `stricter` — нове правило відхиляє й те, що старе пускало. */
  (
    | {
        form: "unique" | "withinOwner"
        column: string
        ignoreCase?: true
        stricter?: true
      }
    /** Рядок лишається: ключ має ще носій скоупу чи умову батька. */
    | { form: "scope" | "withinParent"; column: string; ignoreCase?: true }
    | { form: "none"; cause?: UniqueCause }
  )

/**
 * Чому жодне `unique` виду не тримає старий ключ: причина, без якої вихід був
 * би. Кілька перешкод разом причини не дають — неправда в пункті згоди гірша.
 */
export type UniqueCause =
  | { reason: "computed" | "otherType"; column: string }
  | { reason: "function" | "columns" | "nullsNotDistinct" }

/**
 * Кожну форму компілятора (`addField`) тут судить той самий суд, що й справжнє
 * бажане правило: порада, яка обіцяє зникнення рядка, інакше розійшлася б з ним.
 */
export function uniqueExit(
  c: Court,
  s: Sides,
  was: KeyFacts,
  variants: readonly ReplayOutcome[]
): UniqueExit {
  const trees = indexTrees(was.definition, c.parse)
  const keyColumns = [
    ...new Set(
      was.keys.flatMap((k, i) => {
        const tree = trees.keys[i]
        return k.column ?? (tree === undefined ? [] : (columnsOf(tree) ?? []))
      })
    ),
  ]
  const over = (column?: string): Pick<UniqueExit, "over"> =>
    keyColumns.length === 0 ||
    (keyColumns.length === 1 && keyColumns[0] === column)
      ? {}
      : { over: keyColumns }
  const none = (): UniqueExit => {
    const cause = causeOf(c, s, was, trees, variants)
    return {
      form: "none",
      ...over(),
      ...(cause === undefined ? {} : { cause }),
    }
  }
  const exits = keptForms(c, s, was, trees, variants)
  // Спершу та сама форма, далі чесне «лишиться», строгіше правило — наостанок
  const rank = (e: UniqueExit): number =>
    "stricter" in e
      ? 4
      : ["unique", "withinOwner", "scope", "withinParent"].indexOf(e.form)
  const best = exits.sort((a, b) => rank(a) - rank(b))[0]
  return best === undefined || best.form === "none"
    ? none()
    : { ...best, ...over(best.column) }
}

/** Форми `unique` виду, за яких суд щось каже про старий ключ. */
function keptForms(
  c: Court,
  s: Sides,
  was: KeyFacts,
  trees: ReturnType<typeof indexTrees>,
  variants: readonly ReplayOutcome[]
): UniqueExit[] {
  const table = tableAt(c.physical.tables, {
    schema: s.table.schema,
    table: s.table.to,
  })
  if (table === undefined || !isObjectTable(table)) return []
  const standard = (name: string): string[] =>
    table.origin.tabularSectionId !== undefined
      ? []
      : table.columns
          .filter((x) => x.origin.standard === name)
          .map((x) => x.name)
  // Ключ самого кореня скоупу носієм для нього не є
  const carrier = table.columns
    .filter(
      (x) =>
        x.origin.scopeKindId !== undefined &&
        table.primaryKey?.columns.includes(x.name) !== true
    )
    .slice(0, 1)
    .map((x) => x.name)
  /** Чи тримає старе правило ключ `columns`; `lower` — остання під `lower()`. */
  const held = (columns: readonly string[], lower: boolean): boolean => {
    const plain = lower ? columns.slice(0, -1) : columns
    const last = lower ? columnIn(s.now, columns.at(-1)!) : undefined
    return holds(c, s, was, trees, variants, {
      keys: [
        ...plain.map((name) => keyOn(c, s, was, name)),
        ...(last === undefined
          ? []
          : [{ ...keyOn(c, s, was, last.name), column: null }]),
      ],
      texts: {
        keys: [...plain, ...(last === undefined ? [] : [lowerPrint(last)])],
        where: null,
      },
      unique: true,
      nullsNotDistinct: false,
      predicate: null,
      deferrable: false,
      deferred: false,
      valid: true,
      ready: true,
    })
  }

  const exits: UniqueExit[] = []
  for (const [i, key] of was.keys.entries()) {
    const column = key.column ?? loweredColumn(trees.keys[i])
    if (column === undefined) continue
    const lower = key.column === null
    const at = { column, ...(lower ? { ignoreCase: true as const } : {}) }
    for (const image of bareOf(c, s, column)) {
      const id = table.columns.find((x) => x.name === image)?.origin.elementId
      // `unique` має лише власний реквізит; посилання різних видів — пара колонок
      if (id === undefined) continue
      const own = table.columns
        .filter((x) => x.origin.elementId === id)
        .map((x) => x.name)
      if (lower && (own.length > 1 || !isText(columnIn(s.now, image)))) continue
      /** `undefined` — рядок лишається. */
      const exact = (lead: readonly string[]): boolean | undefined =>
        held([...lead, ...own], lower)
          ? was.keys.length === lead.length + own.length &&
            (was.predicate === null || onlyFilled(trees.where, was))
          : undefined
      const unique = exact(carrier)
      const [owner, parent] = [standard("owner"), standard("parent")]
      if (unique === true) exits.push({ form: "unique", ...at })
      if (owner.length > 0 && exact([...carrier, ...owner]) === true)
        exits.push({ form: "withinOwner", ...at })
      if (carrier.length > 0 && unique === undefined && exact([]) === true)
        exits.push({ form: "scope", ...at })
      if (
        parent.length > 0 &&
        was.predicate === null &&
        exact([...carrier, ...parent]) === true
      )
        exits.push({ form: "withinParent", ...at })
      if (unique === false)
        exits.push({ form: "unique", ...at, stricter: true })
    }
  }
  return exits
}

function causeOf(
  c: Court,
  s: Sides,
  was: KeyFacts,
  trees: ReturnType<typeof indexTrees>,
  variants: readonly ReplayOutcome[]
): UniqueCause | undefined {
  /** Чи дав би форму ключ без перешкоди. */
  const would = (
    changed: Partial<KeyFacts>,
    its: ReturnType<typeof indexTrees> = trees,
    replayed: readonly ReplayOutcome[] = variants
  ): boolean =>
    keptForms(c, s, { ...was, ...changed }, its, replayed).length > 0
  const plain = { keys: [undefined], where: trees.where }
  if (was.nullsNotDistinct)
    return would({ nullsNotDistinct: false })
      ? { reason: "nullsNotDistinct" }
      : undefined
  const [key, ...more] = was.keys
  if (more.length > 0)
    return was.keys.some(
      // Повтор стоїть за місцем ключа, тож для одного ключа його немає
      (one) =>
        one.column !== null &&
        would({ keys: [one], columns: [one.column] }, plain, [])
    )
      ? { reason: "columns" }
      : undefined
  const [tree] = trees.keys
  const column = key!.column ?? loweredColumn(tree)
  if (column === undefined) {
    const [only, ...others] = tree === undefined ? [] : (columnsOf(tree) ?? [])
    return only !== undefined &&
      others.length === 0 &&
      would({ keys: [{ ...key!, column: only }], columns: [only] }, plain, [])
      ? { reason: "function" }
      : undefined
  }
  const images = bareOf(c, s, column)
  if (images.length === 0) return { reason: "computed", column }
  return images.every((to) => typeChange(c, s, column, to).type === "other")
    ? { reason: "otherType", column }
    : undefined
}

const isText = (column: CatalogColumn): boolean =>
  ["text", "character varying"].includes(typeParts(column.type).base)

/** Ключ, який компілятор дав би колонці: типові клас і порядок сортування. */
function keyOn(
  c: Court,
  s: Sides,
  was: KeyFacts,
  name: string
): KeyFacts["keys"][number] {
  const column = columnIn(s.now, name)
  // Тип поза переліком має один клас btree, тож він той, що й у старого ключа
  const old = was.keys.find(
    (k) => k.column !== null && bareOf(c, s, k.column).includes(name)
  )
  const { collation } = column
  return {
    column: name,
    opclass: DEFAULT_OPCLASS[typeParts(column.type).base] ?? old?.opclass ?? "",
    collation:
      collation !== undefined
        ? `${quoteIdent(collation.schema ?? "pg_catalog")}.${quoteIdent(collation.name)}`
        : isText(column)
          ? 'pg_catalog."default"'
          : (old?.collation ?? null),
  }
}

/** Як Postgres друкує `lower(<колонка>)` ключа індексу. */
const lowerPrint = (column: CatalogColumn): string =>
  typeParts(column.type).base === "text"
    ? `lower(${quoteIdent(column.name)})`
    : `lower((${quoteIdent(column.name)})::text)`

/** Колонка виразу `lower(<колонка>)`, зокрема з приведенням до `text`. */
function loweredColumn(tree: Node | undefined): string | undefined {
  if (tree === undefined || !("FuncCall" in tree)) return undefined
  const { funcname, args = [] } = tree.FuncCall
  if (strings(funcname).at(-1) !== "lower" || args.length !== 1)
    return undefined
  const [only] = args
  const arg =
    only !== undefined && "TypeCast" in only ? only.TypeCast.arg : only
  return arg !== undefined && "ColumnRef" in arg
    ? columnsOf(arg)?.[0]
    : undefined
}

/** `WHERE <колонка ключа> IS NOT NULL`: порожні й так не збігаються. */
const onlyFilled = (where: Node | undefined, was: KeyFacts): boolean =>
  where !== undefined &&
  "NullTest" in where &&
  where.NullTest.nulltesttype === "IS_NOT_NULL" &&
  where.NullTest.arg !== undefined &&
  "ColumnRef" in where.NullTest.arg &&
  was.keys.some((k) => k.column === columnsOf(where)?.[0])
