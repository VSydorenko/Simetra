import {
  LIMIT_REASONS,
  REPORT_CELLS_MAX,
  REPORT_COLUMNS_MAX,
  REPORT_ROWS_MAX,
  compareRows,
  fieldOrderable,
  filterCollator,
  reportCellAttribute,
  reportGroupKey,
  reportRef,
  reportStandardFieldOf,
  standardElementId,
  type CommandError,
  type FieldDescriptor,
  type FilterCollator,
  type OrderBy,
  type ReportCell,
  type ReportKeyPart,
  type ReportKeyValue,
  type ReportResult,
  type ReportResultPart,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeObject,
} from "simetra/model"
import { ident, tableOf, type ReadStatementRunner } from "./read"
import {
  momentOf,
  type DocumentMoments,
  type ReportAccess,
  type ReportMoments,
} from "./report-access"
import {
  isReferenceColumn,
  reportCellsOf,
  reportNumbers,
  type NumbersPair,
  type ReportCellOf,
} from "./report-numbers"
import {
  isWithin,
  reportCrossing,
  type ReportGroup,
  type ReportHaving,
  type ReportPart,
  type ReportSide,
  type ReportSideNode,
  type ResolvedReport,
} from "./report"

/**
 * Результат звіту з його чисел (спека звітів §5.4 «Порядок», §5.5): назви
 * посилань тим самим знімком, рядки деревом і зліпок. Арифметики чисел у JS
 * немає, порівняння — за десятковим текстом, правилом порядку списку
 * (`compareRows` T0).
 */

/**
 * Рядок або колонка дерева: ключ із назвами й те, за чим вони стоять. Рядок
 * береться з підсумкової колонки, колонка — з рядка підсумку.
 */
interface Line extends Pick<NumbersPair, "raw" | "place"> {
  /** Місце вузла рядка; `[]` — підсумок. */
  node: readonly number[]
  key: ReportKeyPart[]
  /** Клітинка показника, що впорядковує чи відбирає; у колонок її немає. */
  cell?: (measure: string) => ReportCell
}

/** Видимі рядки цілі за `id`; назва `null` — ціль її не має. */
type Names = ReadonlyMap<string, { presentation: string | null; date?: string }>
interface Target {
  object: RuntimeObject
  names: Names
}
type Targets = ReadonlyMap<string, Target>

const targetName = ({ kind, name }: { kind: string; name: string }) =>
  `${kind}.${name}`

const mainAttributeOf = ({ presentation, attributes }: RuntimeObject) =>
  presentation === undefined
    ? undefined
    : attributes.find(({ name }) => name === presentation.attribute)!

/** Дата об'єкта, що зветься номером: без неї назва документа неповна. */
function dateAttributeOf(object: RuntimeObject): RuntimeAttribute | undefined {
  const standard = (logicalName: string) => {
    const id = standardElementId(object.id, { logicalName })
    return object.attributes.find((attribute) => attribute.id === id)
  }
  const number = standard("number")
  return number !== undefined && number === mainAttributeOf(object)
    ? standard("date")
    : undefined
}

/**
 * Назви посилань ключів: оператор на вид цілі, під RLS читача. Рядок, якого
 * оператор не повернув, читач не бачить.
 */
async function targetsOf(
  catalog: RuntimeCatalog,
  keys: Iterable<readonly ReportKeyPart[]>,
  run: ReadStatementRunner
): Promise<Targets> {
  const ids = new Map<string, Set<string>>()
  for (const key of keys) {
    for (const { value } of key) {
      if (value.type !== "ref" || value.ref === null) continue
      const name = targetName(value.ref)
      ids.set(name, (ids.get(name) ?? new Set()).add(value.id))
    }
  }
  const targets = new Map<string, Target>()
  for (const [name, wanted] of ids) {
    const object = catalog.objects.find((o) => targetName(o) === name)!
    const main = mainAttributeOf(object)
    const date = dateAttributeOf(object)
    // Через JSON: `::text` моменту залежав би від `DateStyle` сеансу.
    const dated =
      date === undefined
        ? ""
        : `, pg_catalog.to_jsonb(t.${ident(date.column)}) #>> '{}' AS date`
    const found = await run(
      {
        text: `SELECT t.${ident(object.key)}::text AS id, ${main === undefined ? "NULL" : `t.${ident(main.column)}`}::text AS name${dated} FROM ${tableOf(object)} t WHERE t.${ident(object.key)} = ANY ($1::uuid[])`,
        params: [`{${[...wanted].join(",")}}`],
      },
      object
    )
    targets.set(name, {
      object,
      names: new Map(
        found.map((row) => [
          row.id as string,
          {
            presentation: row.name as string | null,
            ...(typeof row.date === "string" ? { date: row.date } : {}),
          },
        ])
      ),
    })
  }
  return targets
}

function named(value: ReportKeyValue, targets: Targets): ReportKeyValue {
  if (value.type !== "ref" || value.ref === null) return value
  const { ref, id } = value
  const name = targets.get(targetName(ref))!.names.get(id)
  return name === undefined
    ? { type: "hiddenRef", ref, id }
    : { type: "ref", ref, id, ...name }
}

const describe = (attribute: RuntimeAttribute): FieldDescriptor => ({
  type: attribute.type,
  attribute,
})

type Comparator = (a: Line, b: Line) => number
type Direction = OrderBy[number]["direction"]

/**
 * Один крок порядку правилом `compareRows`. Ключа, яким те правило розводить
 * рівні рядки, у кроку немає: рівні йдуть до наступного кроку.
 */
function step(
  field: FieldDescriptor,
  direction: Direction,
  collator: FilterCollator,
  valueOf: (row: Line) => unknown,
  nulls?: "last"
): Comparator {
  const compare = compareRows(
    [
      {
        attribute: "value",
        direction,
        ...(nulls === undefined ? {} : { nulls }),
      },
    ],
    new Map([["value", field]]),
    "key",
    collator
  )
  return (a, b) => compare({ value: valueOf(a) }, { value: valueOf(b) })
}

/** Місце посилання: з назвою, без назви, сховане правом, без самого значення. */
const placeOf = (value: ReportKeyValue): number =>
  value.type === "noAccess"
    ? 3
    : value.type === "hiddenRef"
      ? 2
      : value.type === "ref" && value.presentation !== null
        ? 0
        : 1

/**
 * Порядок за полем групи. Документ — за часом. Інше посилання — за назвою;
 * сховане стоїть після видимих і лише за `id`: його місце не має нічого казати
 * про назву. Цілі різних видів — групами за міткою виду. Напрям перевертає
 * назви й документи.
 */
function fieldSteps(
  resolved: ResolvedReport,
  group: ReportGroup,
  /** Місце поля від кінця ключа: рядок стоїть на вузлі з кількома полями. */
  fromEnd: number,
  direction: Direction,
  collator: FilterCollator,
  targets: Targets
): Comparator[] {
  if (reportStandardFieldOf(group.field) === "recorder") {
    // Місце в часі дає база за тим самим правилом, що й наростання залишку;
    // схований документ стоїть за ним теж: інакше число не наростало б за
    // рядками. Побайтово: рядки приходять із різних операторів.
    const sign = direction === "desc" ? -1 : 1
    return [
      ({ place: a }, { place: b }) => (a === b ? 0 : a! < b! ? -sign : sign),
    ]
  }
  const column = resolved.columns.get(group.field)!
  const valueOf = ({ key }: Line) => key.at(-fromEnd)!.value
  if (!isReferenceColumn(resolved, column)) {
    // UUID без цілі порядку для людини не має: він лише сталий.
    const descriptor: FieldDescriptor = fieldOrderable(column)
      ? describe(column)
      : { type: "Key" }
    return [
      // Обидва `NULL` у базі: без цього «немає доступу» стояло б поруч із
      // порожнім як завгодно.
      step({ type: "Key" }, "asc", collator, (row) =>
        valueOf(row).type === "noAccess" ? "1" : "0"
      ),
      step(descriptor, direction, collator, (r) =>
        r.raw.get(reportGroupKey(group))
      ),
    ]
  }
  const targetOf = (row: Line) => {
    const value = valueOf(row)
    return "ref" in value && value.ref !== null
      ? targetName(value.ref)
      : undefined
  }
  // Числовий код і номер — текст, а впорядковується як число: тим самим
  // описом, що й клітинка показника.
  const nameField = (main: RuntimeAttribute | undefined): FieldDescriptor =>
    main === undefined
      ? { type: "Key" }
      : describe(
          main.identifier === true ? reportCellAttribute(main.name) : main
        )
  const byName = new Map(
    [...targets].map(([name, { object }]) => [
      name,
      step(nameField(mainAttributeOf(object)), direction, collator, (row) => {
        const value = valueOf(row)
        return value.type === "ref" ? value.presentation : null
      }),
    ])
  )
  return [
    // Порожнє — там, де його тримає список.
    step({ type: "Key" }, direction, collator, (row) =>
      valueOf(row).type === "empty" ? null : ""
    ),
    step({ type: "Key" }, "asc", collator, (row) =>
      String(placeOf(valueOf(row)))
    ),
    step({ type: "Key" }, "asc", collator, (row) => {
      const target = targetOf(row)
      return target === undefined ? null : targets.get(target)!.object.kindLabel
    }),
    // Попередні кроки лишили одну ціль, тож її правило годиться обом.
    (a, b) => byName.get(targetOf(a) ?? "")?.(a, b) ?? 0,
    step({ type: "Key" }, "asc", collator, (row) => {
      const value = valueOf(row)
      return "id" in value ? value.id : null
    }),
  ]
}

/**
 * Порівняння рядків вузла під одним батьком. Показник упорядковує лише
 * рядки: колонки періодів мусять іти за часом.
 */
function siblings(
  resolved: ResolvedReport,
  { groups, order }: ReportSideNode,
  collator: FilterCollator,
  targets: Targets
): Comparator {
  const byField = (field: string, direction: Direction) => {
    const at = groups.findIndex((group) => group.field === field)
    return at === -1
      ? undefined
      : fieldSteps(
          resolved,
          groups[at]!,
          groups.length - at,
          direction,
          collator,
          targets
        )
  }
  const measures = new Set(resolved.report.measures.map(({ id }) => id))
  const steps = order.flatMap(({ by, direction }) => {
    const own = byField(by, direction)
    if (own !== undefined) return own
    // Поле іншого рівня в братів однакове чи відсутнє.
    if (!measures.has(by)) return []
    return [
      step(
        describe(reportCellAttribute(by)),
        direction,
        collator,
        ({ cell: cellOf }) => {
          const cell = cellOf?.(by)
          return cell !== undefined && "value" in cell ? cell.value : null
        },
        "last"
      ),
    ]
  })
  // Братів розводять лише всі поля вузла разом: без кожного, якого порядок не
  // назвав, рівні за рештою стояли б як завгодно.
  for (const { field } of groups)
    if (!order.some(({ by }) => by === field))
      steps.push(...byField(field, "asc")!)
  return (a, b) => {
    for (const compare of steps) {
      const result = compare(a, b)
      if (result !== 0) return result
    }
    return 0
  }
}

/**
 * Рядок за шляхом значень. Десяткове число ключа на різних рівнях база може
 * віддати з різним масштабом (`1.0` і `1.00` — одна група), тож зайві нулі
 * шляху не розводять. Група без значення зветься своїм видом у переліку, а
 * значення — голим текстом: число чи рядок з нею не збіжаться.
 */
const pathOf = (resolved: ResolvedReport, key: readonly ReportKeyPart[]) =>
  JSON.stringify(
    key.map(({ field, value }) => {
      if (value.type !== "value")
        return "id" in value ? [value.ref, value.id] : [value.type]
      const { castType } = resolved.columns.get(field)!
      return castType === "numeric" && String(value.value).includes(".")
        ? String(value.value).replace(/\.?0+$/, "")
        : value.value
    })
  )

/** Рядок чи колонка в частині: у сусідніх вузлах той самий ключ — інший рядок. */
const lineId = (
  resolved: ResolvedReport,
  node: readonly number[],
  key: readonly ReportKeyPart[]
) => `${node.join(".")} ${pathOf(resolved, key)}`

/**
 * Дерево рядків чи колонок пласко: під рядком усі рядки першого вузла в ньому,
 * тоді другого; підсумок перший.
 */
function inOrder(
  resolved: ResolvedReport,
  { nodes }: ReportSide,
  lines: readonly Line[],
  targets: Targets,
  collator: FilterCollator
): Line[] {
  // За своїм вузлом і ключем батька: той коротший на стільки значень, скільки
  // полів має вузол.
  const widths = new Map(
    nodes.map(({ node, groups }) => [node.join("."), groups.length])
  )
  const children = new Map<string, Line[]>()
  let root: Line | undefined
  for (const line of lines) {
    if (line.node.length === 0) {
      root = line
      continue
    }
    const width = widths.get(line.node.join("."))!
    const at = lineId(resolved, line.node, line.key.slice(0, -width))
    const siblings = children.get(at)
    if (siblings === undefined) children.set(at, [line])
    else siblings.push(line)
  }
  const sorted = nodes.map((one) => ({
    node: one.node,
    compare: siblings(resolved, one, collator, targets),
  }))
  const out: Line[] = []
  const visit = (line: Line) => {
    out.push(line)
    for (const { node, compare } of sorted) {
      if (node.length !== line.node.length + 1 || !isWithin(node, line.node))
        continue
      children
        .get(lineId(resolved, node, line.key))
        ?.sort(compare)
        .forEach(visit)
    }
  }
  if (root !== undefined) visit(root)
  // Загублений рядок читався б як менший підсумок.
  if (out.length !== lines.length)
    throw new Error("a row of the report has no parent")
  return out
}

/** Чи діє відбір за показниками над підсумковою колонкою рядка. */
const holds = ({ measures, holds }: ReportHaving, { cell: cellOf }: Line) =>
  holds(
    Object.fromEntries(
      measures.map((id) => {
        const cell = cellOf!(id)
        return [id, "value" in cell ? cell.value : null]
      })
    )
  )

/**
 * Рядки, які лишають відбори за показниками. Спершу відбір поля: його рядок
 * відпадає з усім, що під ним. Тоді відбір частини: підсумок є завжди, решта —
 * коли умова діє або під рядком стоїть показаний. Чисел вони не міняють:
 * підсумок дорівнює своїй розшифровці, а не сумі показаного.
 */
function passing(
  { having, rows: { nodes } }: ReportPart,
  lines: readonly Line[]
): Line[] {
  // Рядки йдуть обходом, тож усе під відкинутим стоїть одразу за ним.
  let dropped = Infinity
  const left = lines.filter((line) => {
    const level = line.node.length
    if (level > dropped) return false
    const own = nodes.find(
      ({ node }) => node.length === level && isWithin(line.node, node)
    )?.having
    dropped = own === undefined || holds(own, line) ? Infinity : level
    return dropped === Infinity
  })
  if (having === undefined) return left
  const kept: Line[] = []
  // Знизу вгору: батько стоїть перед дітьми, тож останній показаний, коли він
  // глибший, — під цим рядком.
  for (const line of left.reverse()) {
    const level = line.node.length
    if (
      level === 0 ||
      level < (kept.at(-1)?.node.length ?? 0) ||
      holds(having, line)
    )
      kept.push(line)
  }
  return kept.reverse()
}

/** Рядки чи колонки частини за `lineId`, ще без назв і порядку. */
type Lines = Map<string, { node: readonly number[]; pair: NumbersPair }>

/** Частина, прочитана з бази: перетини ланцюгів зведено в одне дерево. */
interface PartNumbers {
  part: ReportPart
  cellOf: ReportCellOf
  rows: Lines
  cols: Lines
  /** Пари за `pairId`; пари, якої тут немає, не дав жоден перетин. */
  pairs: ReadonlyMap<string, NumbersPair["values"]>
}

const pairId = (row: string, col: string) => `${row} ${col}`

/**
 * Перетини частини, зведені докупи. Рядок вузла, під яким кілька сусідів,
 * рахує кожен ланцюг: показано його раз, у межу він іде раз, а рядки й пари —
 * об'єднання з усіх. Ланцюги читають різні джерела, тож рух, який в одному
 * звівся до нуля, в іншому рядок дає; число спільної пари в усіх одне.
 */
async function partNumbers(
  catalog: RuntimeCatalog,
  resolved: ResolvedReport,
  access: ReportAccess,
  moments: ReportMoments,
  documents: DocumentMoments,
  run: ReadStatementRunner,
  { p, part, left }: { p: number; part: ReportPart; left: number }
): Promise<PartNumbers | { error: CommandError }> {
  const [rows, cols]: [Lines, Lines] = [new Map(), new Map()]
  const pairs = new Map<string, NumbersPair["values"]>()
  // Скільки пар дало місце: їх наступний ланцюг через нього поверне знову.
  const known = new Map<
    string,
    { row: readonly number[]; col: readonly number[]; count: number }
  >()
  for (const row of part.rows.chains)
    for (const col of part.cols.chains) {
      const repeated = [...known.values()]
        .filter(
          (at) => isWithin(row.node, at.row) && isWithin(col.node, at.col)
        )
        .reduce((sum, { count }) => sum + count, 0)
      const numbers = await reportNumbers(
        catalog,
        reportCrossing(resolved, part, row, col),
        access,
        moments,
        documents,
        run,
        { part: p, max: left - pairs.size + repeated }
      )
      if ("error" in numbers) return numbers
      for (const pair of numbers) {
        const { at } = pair
        const own = lineId(resolved, at.row, pair.row)
        const head = lineId(resolved, at.col, pair.col)
        const id = pairId(own, head)
        if (pairs.has(id)) continue
        pairs.set(id, pair.values)
        const place = pairId(at.row.join("."), at.col.join("."))
        known.set(place, {
          ...at,
          count: (known.get(place)?.count ?? 0) + 1,
        })
        if (at.col.length === 0) rows.set(own, { node: at.row, pair })
        if (at.row.length === 0) cols.set(head, { node: at.col, pair })
      }
      if (pairs.size > left)
        return tooMany(resolved, `settings.parts.${p}.rows`)
    }
  const cellOf = reportCellsOf(
    part,
    resolved.columns,
    part.balance &&
      part.document !== undefined &&
      momentOf(documents, part.document) === null
  )
  return { part, cellOf, rows, cols, pairs }
}

/** Частина результату: колонки спільні для рядків усіх вузлів. */
function partOf(
  resolved: ResolvedReport,
  { part, cellOf, rows, cols, pairs }: PartNumbers,
  targets: Targets,
  collator: FilterCollator
): ReportResultPart {
  // Те саме десяткове число база пише на різних рівнях і в різних перетинах
  // по-різному, а екран зводить дерево колонок за рівністю ключів: запис на
  // всю частину один, перший.
  const written = new Map<string, ReportKeyValue>()
  const naming = (key: readonly ReportKeyPart[]) =>
    key.map((one) => {
      const id = `${one.field} ${pathOf(resolved, [one])}`
      const value = written.get(id) ?? named(one.value, targets)
      written.set(id, value)
      return { ...one, value }
    })
  const valuesOf = (key: readonly ReportKeyPart[]) =>
    key.map(({ value }) => value)
  const isTable = part.cols.nodes.length > 0
  // Колонка списку — підсумок рядка: вона є, хоч би що дала база.
  const heads: Pick<Line, "node" | "key">[] = isTable
    ? inOrder(
        resolved,
        part.cols,
        [...cols.values()].map(({ node, pair }) => ({
          ...{ node, raw: pair.raw, key: naming(pair.col) },
          ...(pair.place === undefined ? {} : { place: pair.place }),
        })),
        targets,
        collator
      )
    : [{ node: [], key: [] }]
  const columns = heads.flatMap(({ node, key }) =>
    part.shown.map((measure) => ({
      ...{ node, key, measure, id: lineId(resolved, node, key) },
    }))
  )
  const ordered = inOrder(
    resolved,
    part.rows,
    [...rows.values()].map(({ node, pair }) => ({
      ...{ node, raw: pair.raw, key: naming(pair.row) },
      ...(pair.place === undefined ? {} : { place: pair.place }),
      // Порядок і відбір — за підсумковою колонкою.
      cell: (id) => cellOf(node, [], id, pair.values),
    })),
    targets,
    collator
  )
  return {
    columns: columns.map(({ node, key, measure }, i) => ({
      // Список має по колонці на показник, а в таблиці їх стільки, скільки
      // ланцюгів.
      id: isTable ? `c${i}` : measure,
      ...{ node: [...node], measure, path: valuesOf(key) },
    })),
    rows: passing(part, ordered).map(({ node, key }) => {
      const own = lineId(resolved, node, key)
      return {
        ...{ node: [...node], key: valuesOf(key) },
        cells: columns.map(({ node: head, id, measure }) =>
          cellOf(node, head, measure, pairs.get(pairId(own, id)))
        ),
      }
    }),
  }
}

const tooMany = (
  { report }: ResolvedReport,
  path: string
): { error: CommandError } => ({
  error: {
    code: "command.invalid",
    reason: LIMIT_REASONS.tooManyGroups,
    path,
    pathKind: "structural",
    object: reportRef(report),
  },
})

/**
 * Forms the result in the caller's transaction, after the judgment and the
 * moments: the numbers, the names of the references they are grouped by, the
 * order of the rows and of the columns and the snapshot of what was applied.
 */
export async function reportResult(
  catalog: RuntimeCatalog,
  resolved: ResolvedReport,
  access: ReportAccess,
  moments: ReportMoments,
  documents: DocumentMoments,
  run: ReadStatementRunner
): Promise<ReportResult | { error: CommandError }> {
  const parts: PartNumbers[] = []
  // Межі — на весь звіт: кожен наступний оператор дістає залишок пар, а
  // клітинки лічаться до побудови, бо в розрідженій таблиці їх на порядки
  // більше за пари.
  let pairs = REPORT_ROWS_MAX
  let cells = REPORT_CELLS_MAX
  for (const [p, part] of resolved.parts.entries()) {
    const numbers = await partNumbers(
      catalog,
      resolved,
      access,
      moments,
      documents,
      run,
      { p, part, left: pairs }
    )
    if ("error" in numbers) return numbers
    pairs -= numbers.pairs.size
    // Колонка списку є й без жодного рядка бази.
    const heads = part.cols.nodes.length === 0 ? 1 : numbers.cols.size
    const columns = heads * part.shown.length
    if (columns > REPORT_COLUMNS_MAX)
      return tooMany(resolved, `settings.parts.${p}.cols`)
    cells -= numbers.rows.size * columns
    if (cells < 0) return tooMany(resolved, `settings.parts.${p}`)
    parts.push(numbers)
  }
  const targets = await targetsOf(
    catalog,
    parts
      .flatMap(({ rows, cols }) => [...rows.values(), ...cols.values()])
      .flatMap(({ pair: { row, col } }) => [row, col]),
    run
  )
  const collator = filterCollator(catalog.sortLanguage)
  const { report, source, settings } = resolved
  return {
    applied: {
      report: report.id,
      readHash: report.readHash,
      settings,
      period: moments,
      scopes:
        access.scopes === undefined
          ? []
          : [{ source: source.id, ids: [...access.scopes] }],
      formedAt: access.now,
    },
    parts: parts.map((part) => partOf(resolved, part, targets, collator)),
  }
}
