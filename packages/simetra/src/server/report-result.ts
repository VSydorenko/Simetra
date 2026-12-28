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
import type { ReportAccess, ReportMoments } from "./report-access"
import {
  isReferenceColumn,
  reportNumbers,
  type CrossingNumbers,
  type NumbersPair,
} from "./report-numbers"
import {
  reportCrossing,
  type ReportGroup,
  type ReportPart,
  type ResolvedReport,
} from "./report"

/**
 * Результат звіту з його чисел (спека звітів §5.4 «Порядок», §5.5): назви
 * посилань тим самим знімком, рядки деревом і зліпок. Арифметики чисел у JS
 * немає, порівняння — за десятковим текстом, правилом порядку списку
 * (`compareRows` T0).
 */

/**
 * Рядок або колонка блоку: ключ із назвами й те, за чим вони стоять. Рядок
 * береться з підсумкової колонки, колонка — з рядка підсумку.
 */
interface Line extends Pick<NumbersPair, "raw" | "place"> {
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
  direction: Direction,
  collator: FilterCollator,
  targets: Targets
): Comparator[] {
  if (reportStandardFieldOf(group.field) === "recorder") {
    // Місце в часі рахує база тим самим вікном, що й залишок; схований
    // документ стоїть за ним теж: інакше число не наростало б за рядками.
    const sign = direction === "desc" ? -1 : 1
    return [(a, b) => sign * (a.place! - b.place!)]
  }
  const column = resolved.columns.get(group.field)!
  const valueOf = ({ key }: Line) => key.at(-1)!.value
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
 * Порівняння братів рівня, який додає групу `group`. Показник упорядковує лише
 * рядки: колонки періодів мусять іти за часом.
 */
function siblings(
  resolved: ResolvedReport,
  group: ReportGroup,
  collator: FilterCollator,
  targets: Targets
): Comparator {
  const byField = (direction: Direction) =>
    fieldSteps(resolved, group, direction, collator, targets)
  const order = resolved.settings.order ?? []
  const measures = new Set(resolved.report.measures.map(({ id }) => id))
  const steps = order.flatMap(({ by, direction }) => {
    if (by === group.field) return byField(direction)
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
  // Поле групи різне в кожного з братів, тож порядок повний і сталий.
  if (!order.some(({ by }) => by === group.field)) steps.push(...byField("asc"))
  return (a, b) => {
    for (const compare of steps) {
      const result = compare(a, b)
      if (result !== 0) return result
    }
    return 0
  }
}

/**
 * Рядок за шляхом у дереві. Десяткове число ключа на різних рівнях база може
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

/** Дерево рядків чи колонок пласко: батько перед дітьми, підсумок перший. */
function inOrder(
  resolved: ResolvedReport,
  groups: readonly ReportGroup[],
  lines: readonly Line[],
  targets: Targets,
  collator: FilterCollator
): Line[] {
  const children = new Map<string, Line[]>()
  let root: Line | undefined
  for (const line of lines) {
    if (line.key.length === 0) {
      root = line
      continue
    }
    const parent = pathOf(resolved, line.key.slice(0, -1))
    const siblings = children.get(parent)
    if (siblings === undefined) children.set(parent, [line])
    else siblings.push(line)
  }
  const compare = groups.map((group) =>
    siblings(resolved, group, collator, targets)
  )
  const out: Line[] = []
  const visit = (line: Line) => {
    out.push(line)
    const own = children.get(pathOf(resolved, line.key))
    own?.sort(compare[line.key.length]).forEach(visit)
  }
  if (root !== undefined) visit(root)
  // Загублений рядок читався б як менший підсумок.
  if (out.length !== lines.length)
    throw new Error("a row of the report has no parent")
  return out
}

/**
 * Рядки, які лишає відбір за показниками: підсумок завжди, решта — коли умова
 * діє над підсумковою колонкою рядка або під ним стоїть показаний рядок. Чисел
 * він не міняє: підсумок дорівнює своїй розшифровці, а не сумі показаного.
 */
function passing({ having }: ResolvedReport, lines: Line[]): Line[] {
  if (having === undefined) return lines
  const kept: Line[] = []
  const holds = ({ cell: cellOf }: Line) =>
    having.holds(
      Object.fromEntries(
        having.measures.map((id) => {
          const cell = cellOf!(id)
          return [id, "value" in cell ? cell.value : null]
        })
      )
    )
  // Знизу вгору: батько стоїть перед дітьми, тож останній показаний, коли він
  // глибший, — під цим рядком.
  for (const line of [...lines].reverse()) {
    const level = line.key.length
    if (level === 0 || level < (kept.at(-1)?.key.length ?? 0) || holds(line))
      kept.push(line)
  }
  return kept.reverse()
}

/** Рядки чи колонки одного блоку, ще без назв і порядку. */
type Lines = ReadonlyMap<string, NumbersPair>

/** Частина, прочитана з бази: перетин стоїть за блоком рядків і колонок. */
interface PartNumbers {
  part: ReportPart
  /** У списку «блок колонок» один і груп не має. */
  crossings: CrossingNumbers[][]
  rows: Lines[]
  cols: Lines[]
}

/**
 * Рядки й колонки блоку — об'єднання ключів з усіх його перетинів: вони читають
 * різні джерела, і рух, який в одному звівся до нуля, в іншому рядок дає.
 */
function linesOf(
  resolved: ResolvedReport,
  part: ReportPart,
  crossings: CrossingNumbers[][]
): PartNumbers {
  const union = (
    of: readonly CrossingNumbers[],
    own: "row" | "col",
    other: "row" | "col"
  ): Lines => {
    const lines = new Map<string, NumbersPair>()
    for (const { pairs } of of)
      for (const pair of pairs) {
        if (pair[other].length > 0) continue
        const path = pathOf(resolved, pair[own])
        if (!lines.has(path)) lines.set(path, pair)
      }
    return lines
  }
  return {
    part,
    crossings,
    rows: crossings.map((across) => union(across, "row", "col")),
    cols: crossings[0]!.map((_, c) =>
      union(
        crossings.map((across) => across[c]!),
        "col",
        "row"
      )
    ),
  }
}

/** Частина результату: колонки спільні для рядків усіх блоків. */
function partOf(
  resolved: ResolvedReport,
  { part, crossings, rows, cols }: PartNumbers,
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
  const isTable = part.cols.length > 0
  // Колонка списку — підсумок рядка: вона є, хоч би що дала база.
  const heads = isTable
    ? cols.flatMap((lines, block) =>
        inOrder(
          resolved,
          part.cols[block]!,
          [...lines.values()].map((pair) => ({
            ...pair,
            key: naming(pair.col),
          })),
          targets,
          collator
        ).map(({ key }) => ({ block, key, path: pathOf(resolved, key) }))
      )
    : [{ block: 0, key: [], path: pathOf(resolved, []) }]
  const columns = heads.flatMap((head) =>
    part.shown.map((measure) => ({ ...head, measure }))
  )
  return {
    columns: columns.map(({ block, key, measure }, i) => ({
      // Список має по колонці на показник, а в таблиці їх стільки, скільки
      // ланцюгів.
      id: isTable ? `c${i}` : measure,
      ...{ block, measure, path: key },
    })),
    rows: rows.flatMap((lines, block) => {
      const across = crossings[block]!
      // Той самий `pathOf` зводить пари з рядками й колонками: `1.0` і `1.00` —
      // одна група, хоч база пише їх на різних рівнях по-різному.
      const pairs = across.map(
        (crossing) =>
          new Map(
            crossing.pairs.map(({ row, col, values }) => [
              `${pathOf(resolved, row)} ${pathOf(resolved, col)}`,
              values,
            ])
          )
      )
      const ordered = inOrder(
        resolved,
        part.rows[block]!,
        [...lines.values()].map((pair) => ({
          ...pair,
          key: naming(pair.row),
          // Порядок і відбір — за підсумковою колонкою першого блоку.
          cell: (id) =>
            across[0]!.cellOf(
              { row: pair.row.length, col: 0 },
              id,
              pair.values
            ),
        })),
        targets,
        collator
      )
      return passing(resolved, ordered).map(({ key }) => {
        const own = pathOf(resolved, key)
        return {
          block,
          level: key.length,
          key,
          cells: columns.map(({ block: col, key: head, path, measure }) =>
            across[col]!.cellOf(
              { row: key.length, col: head.length },
              measure,
              pairs[col]!.get(`${own} ${path}`) ??
                // Підсумок рядка чи колонки від сусіднього блоку не залежить.
                (head.length === 0
                  ? lines.get(own)
                  : key.length === 0
                    ? cols[col]!.get(path)
                    : undefined
                )?.values
            )
          ),
        }
      })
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
  run: ReadStatementRunner
): Promise<ReportResult | { error: CommandError }> {
  const parts: PartNumbers[] = []
  // Межі — на весь звіт: кожен наступний оператор дістає залишок пар, а
  // клітинки лічаться до побудови, бо в розрідженій таблиці їх на порядки
  // більше за пари.
  let pairs = REPORT_ROWS_MAX
  let cells = REPORT_CELLS_MAX
  for (const [p, part] of resolved.parts.entries()) {
    const crossings: CrossingNumbers[][] = []
    for (const rows of part.rows) {
      const across: CrossingNumbers[] = []
      for (const cols of part.cols.length === 0 ? [[]] : part.cols) {
        const numbers = await reportNumbers(
          catalog,
          reportCrossing(resolved, part, rows, cols),
          access,
          moments,
          run,
          { part: p, max: pairs }
        )
        if ("error" in numbers) return numbers
        pairs -= numbers.pairs.length
        across.push(numbers)
      }
      crossings.push(across)
    }
    const numbers = linesOf(resolved, part, crossings)
    const sizeOf = (blocks: readonly Lines[]) =>
      blocks.reduce((sum, { size }) => sum + size, 0)
    // Колонка списку є й без жодного рядка бази.
    const chains = part.cols.length === 0 ? 1 : sizeOf(numbers.cols)
    const columns = chains * part.shown.length
    if (columns > REPORT_COLUMNS_MAX)
      return tooMany(resolved, `settings.parts.${p}.cols`)
    cells -= sizeOf(numbers.rows) * columns
    if (cells < 0) return tooMany(resolved, `settings.parts.${p}`)
    parts.push(numbers)
  }
  const targets = await targetsOf(
    catalog,
    parts
      .flatMap(({ rows, cols }) => [...rows, ...cols])
      .flatMap((lines) => [...lines.values()])
      .flatMap(({ row, col }) => [row, col]),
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
