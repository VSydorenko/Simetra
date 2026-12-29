import {
  compileFilter,
  reportCellAttribute,
  reportFieldBases,
  reportFilterSides,
  reportKeyLevels,
  reportKeyParts,
  reportNodes,
  reportPlace,
  type CatalogEntry,
  type CatalogEntryAttribute,
  type CatalogEntryReport,
  type CatalogIndex,
  type FilterCollator,
  type ReportFieldPaths,
  type ReportKeyPart,
  type ReportNode,
  type ReportResultPart,
  type ReportRule,
  type ReportSettings,
} from "simetra/model"
import {
  localizedText,
  numberText,
  periodText,
  resolveText,
  valueText,
  type ValueTextOptions,
} from "simetra/ui/model"
import {
  nodeTitle,
  nodeTitles,
  reportColumns,
  type ReportOf,
} from "./report-fields"
import type {
  SheetCell,
  SheetHead,
  SheetPart,
  SheetRow,
  SheetStyle,
  SheetView,
} from "./types"

/*
 * Частина результату звіту → готова таблиця аркуша. Чиста функція: числа, їхній
 * порядок і підсумки дає сервер, тут лише назви, місце «Разом» і вигляд за
 * правилами оформлення. Єдине місце, що знає форму результату.
 */

type Settings = ReportSettings["parts"][number]
type Variant = CatalogEntryReport["variants"][number]

/** A part of the settings the numbers were formed with. */
export interface PartSettings extends Settings {
  /** The measures of this part, also when they come from the whole report. */
  readonly measures: string[]
  /** Every filter that chose its rows: those of the whole report too. */
  readonly acting?: ReportSettings["filters"]
}

/** Частини з тим, що в них діє: показники й відбори, також коли ті спільні. */
export const partsOf = (settings: ReportSettings): PartSettings[] =>
  settings.parts.map((part, i) => {
    const { measures, filters: acting } = reportPlace(settings, i)
    return { ...part, measures, acting }
  })

/** Whether a filter by a measure chose the rows: the totals are of all of them. */
export const isByMeasure = (
  { measures }: Pick<CatalogEntryReport, "measures">,
  filters: ReportSettings["filters"]
): boolean =>
  reportFilterSides(filters, (id) => measures.some((one) => one.id === id))
    .measures.length > 0

type Path = readonly ReportKeyPart[]

/** Ключ рядка чи колонки з місцем його вузла: сусіди мають рівні ключі. */
interface Line {
  readonly node: readonly number[]
  readonly path: Path
}

/** Частини ключа за вузлами: глибину каже вузол, а не довжина ключа. */
const cut = (path: Path, level: number): Path =>
  reportKeyLevels(path).slice(0, level).flat()

/** A record a report is grouped by, as the server names it. */
export interface ReportRecord {
  readonly entry: CatalogEntry
  readonly key: string
  readonly presentation: string | null
  readonly date?: string | undefined
  /** The field takes several kinds: the name starts with the kind. */
  readonly ofPair: boolean
}

export interface SheetContext {
  readonly report: CatalogEntryReport
  readonly catalog: CatalogIndex
  readonly format: Variant["format"]
  readonly view: Pick<SheetView, "layout" | "total">
  readonly collator: FilterCollator
  readonly options: Omit<ValueTextOptions, "unknown">
  /** The name of a record, by the rule of its card and of the lists. */
  recordName(record: ReportRecord): string
  /** The title of a field or a measure in the interface language. */
  title(element: {
    readonly name: string
    readonly title?: CatalogEntryReport["title"]
  }): string
}

const NUMBER = { type: "Numeric" } as const

/** Реквізит регістра, з якого показник бере тип. */
function attributeOf(
  { report, catalog }: Pick<SheetContext, "report" | "catalog">,
  source: string,
  is: (column: CatalogEntryAttribute) => boolean
): CatalogEntryAttribute | undefined {
  const register = report.sources.find(({ id }) => id === source)?.register
  return catalog.registerById.get(register ?? "")?.movements?.columns.find(is)
}

const same = (a: Line, b: Line) => JSON.stringify(a) === JSON.stringify(b)

const above = ({ node, path }: Line, level: number): Line => ({
  ...{ node: node.slice(0, level), path: cut(path, level) },
})

/** Ключ без назв посилань: перейменований запис — та сама група. */
const identity = (path: Path) =>
  path.map(({ field, value }) =>
    value.type === "ref" || value.type === "hiddenRef"
      ? [field, value.id]
      : [field, value]
  )

/**
 * Колонки деревом: кожна раз, діти перед своїм підсумком. Порядок сусідів —
 * серверний.
 */
function leavesOf(lines: readonly Line[]): Line[] {
  const unique = lines.filter((line, i) =>
    lines.slice(0, i).every((other) => !same(other, line))
  )
  const under = (parent: Line): Line[] => {
    const level = parent.node.length
    const children: Line[] = []
    for (const line of unique) {
      if (line.node.length <= level || !same(above(line, level), parent))
        continue
      const child = above(line, level + 1)
      if (!children.some((known) => same(known, child))) children.push(child)
    }
    const own = unique.some((line) => same(line, parent)) ? [parent] : []
    return [...children.flatMap(under), ...own]
  }
  return under({ node: [], path: [] })
}

/** Колонка шапки: назви згори вниз і тотожність кожної, разом із вищими. */
interface Leaf {
  readonly names: readonly string[]
  readonly keys: readonly string[]
}

/**
 * Шапка над показниками: сусідні колонки з однаковим початком шляху — разом. За
 * ключами, а не за назвами: два недоступні записи звуться однаково, а це різні
 * групи.
 */
function headOf(
  leaves: readonly Leaf[],
  measures: readonly string[]
): SheetHead[][] {
  const names = leaves.map((leaf) => leaf.names)
  const depth = Math.max(...names.map((name) => name.length))
  const spread = measures.length
  const head: SheetHead[][] = []
  for (let level = 0; level < depth; level++) {
    const line: SheetHead[] = []
    for (let i = 0; i < names.length;) {
      const name = names[i]!
      let next = i + 1
      if (level < name.length) {
        const isLast = level === name.length - 1
        while (
          !isLast &&
          next < names.length &&
          names[next]!.length > level + 1 &&
          leaves[next]!.keys[level] === leaves[i]!.keys[level]
        )
          next++
        line.push({
          key: `${level}:${i}`,
          text: name[level]!,
          colSpan: (next - i) * spread,
          rowSpan: isLast ? depth - level : 1,
          isLeaf: isLast && spread === 1,
        })
      }
      i = next
    }
    head.push(line)
  }
  if (spread > 1 || depth === 0)
    head.push(
      names.flatMap((_, i) =>
        measures.map((text, j) => ({
          key: `m:${i}:${j}`,
          text,
          colSpan: 1,
          rowSpan: 1,
          isLeaf: true,
        }))
      )
    )
  return head
}

/** A record that has a card, by the name the sheet shows. */
interface RecordTarget {
  readonly object: string
  readonly key: string
  readonly label: string
}

/** What a group shows: its cell and its name in one line. */
export function groupWords(
  context: Pick<SheetContext, "report" | "catalog" | "options" | "recordName">
): {
  cellOf(part: ReportKeyPart): SheetCell
  nameOf(part: ReportKeyPart): string
  /**
   * The records to open: those of the pressed `fields`, else those of the deepest
   * row of the chain that has any.
   */
  targetsOf(path: Path, fields?: readonly number[]): RecordTarget[]
} {
  const { catalog, options } = context
  const attributes = reportColumns(context)
  const cellOf = ({ field, step, value }: ReportKeyPart): SheetCell => {
    switch (value.type) {
      case "empty":
        return { type: "empty" }
      case "noAccess":
        return { type: "noAccess" }
      case "hiddenRef":
        return { type: "hiddenRef", id: value.id }
      case "ref": {
        const { ref, id: key, presentation, date } = value
        const object = ref && `${ref.kind}.${ref.name}`
        const entry = object === null ? undefined : catalog.byRef.get(object)
        if (object === null || entry === undefined)
          return {
            type: "ref",
            label: presentation?.trim()
              ? presentation
              : resolveText("value.missing.unavailable", options),
            target: null,
          }
        const ofPair = attributes.get(field)?.pair !== undefined
        return {
          type: "ref",
          label: context.recordName({
            ...{ entry, key, presentation, date, ofPair },
          }),
          target: { object, key },
        }
      }
      case "value": {
        if (step !== undefined)
          return {
            type: "text",
            text: periodText(String(value.value), step, options),
          }
        const attribute = attributes.get(field)
        const shown =
          attribute === undefined
            ? undefined
            : valueText(attribute, value.value, options)
        // Поле без відомого типу показуємо, як прислав сервер.
        return shown?.type === "text" ||
          shown?.type === "empty" ||
          shown?.type === "unknown"
          ? shown
          : { type: "text", text: String(value.value) }
      }
    }
  }
  const nameOf = (part: ReportKeyPart): string => {
    const cell = cellOf(part)
    if (cell.type === "text") return cell.text
    if (cell.type === "ref") return cell.label
    return resolveText(
      cell.type === "hiddenRef"
        ? "value.hiddenRef"
        : cell.type === "empty"
          ? "value.empty"
          : cell.type === "noAccess"
            ? "value.noAccess"
            : "value.unknown",
      options
    )
  }
  const targetOf = (part: ReportKeyPart): RecordTarget[] => {
    const cell = cellOf(part)
    return cell.type === "ref" && cell.target !== null
      ? [{ ...cell.target, label: cell.label }]
      : []
  }
  return {
    ...{ cellOf, nameOf },
    targetsOf: (path, fields = []) =>
      [fields.map((i) => path[i]!), ...reportKeyLevels(path).reverse()]
        .map((parts) => parts.flatMap(targetOf))
        .find((found) => found.length > 0) ?? [],
  }
}

/**
 * Котрі з полів одного рядка варті показу. Перше — завжди. Порожнє залежне нічого
 * не каже: «Болт М8» без одиниці — той самий болт, а «Болт М8, порожньо» читалось
 * би як підсумок. Під схованим, з якого воно випливає, «немає доступу» — повтор.
 */
function shownFields(
  columns: ReportFieldPaths,
  level: Path,
  cellOf: (at: number) => Pick<SheetCell, "type">
): number[] {
  return level.flatMap(({ field, beside = [] }, i) => {
    const { type } = cellOf(i)
    if (i === 0 || (type !== "empty" && type !== "noAccess")) return [i]
    const bases = reportFieldBases(columns, field, beside).map(
      (base) => cellOf(beside.indexOf(base)).type
    )
    const isSilent =
      type === "empty"
        ? bases.length > 0
        : bases.includes("hiddenRef") || bases.includes("noAccess")
    return isSilent ? [] : [i]
  })
}

type Words = Pick<SheetContext, "report" | "catalog" | "title" | "options"> &
  ReportOf

const groupTitles = (context: Words) => (group: ReportNode) =>
  nodeTitle(context, group, context.options)

const measureTitles = ({ report, title, options }: Words) => {
  const declared = new Map(report.measures.map((one) => [one.id, one]))
  return (id: string) => {
    const found = declared.get(id)
    return found === undefined
      ? resolveText("report.goneAccess", options)
      : title(found)
  }
}

/**
 * Власна назва частини. Розробник міг не дати її мовою людини: тоді частину
 * називають її групи.
 */
const ownTitle = ({ title }: PartSettings, context: Words) =>
  typeof title === "string" ? title : localizedText(title, context.options)

const isTable = ({ cols = [] }: PartSettings) => cols.length > 0

/** Єдиний показник таблиці: у шапці з колонками його назви немає. */
const onlyMeasure = (part: PartSettings, context: Words) =>
  isTable(part) && part.measures.length === 1
    ? measureTitles(context)(part.measures[0]!)
    : undefined

/**
 * Назви частин звіту: своя, а без неї частину називають її групи. Це ім'я
 * таблиці для диктора й у вікні налаштувань, тож двох однакових не буває: різнять їх показники, а коли
 * й вони ті самі — номер. Єдину частину без своєї назви називає сам звіт.
 */
export function partNames(
  parts: readonly PartSettings[],
  context: Words
): (string | undefined)[] {
  const titleOf = groupTitles(context)
  const measureOf = measureTitles(context)
  const titled = (part: PartSettings) => ownTitle(part, context)
  // Вкладені групи — через «/», сусідні гілки — через «і»: це різні таблиці.
  const side = (nodes: readonly ReportNode[]) =>
    nodes.length === 0
      ? resolveText("result.total", context.options)
      : reportNodes(nodes)
          .flatMap(({ chain, isLeaf }) =>
            isLeaf ? [chain.map(titleOf).join(" / ")] : []
          )
          .join(` ${resolveText("report.and", context.options)} `)
  const own = (part: PartSettings) => {
    const measure = onlyMeasure(part, context)
    return measure === undefined ? [] : [measure]
  }
  if (parts.length < 2) return parts.map((part) => titled(part) || own(part)[0])
  const bases = parts.map((part) =>
    [part.rows, ...(isTable(part) ? [part.cols!] : [])].map(side).join(" × ")
  )
  const twice = (names: readonly string[], name: string) =>
    names.filter((other) => other === name).length > 1
  const names = parts.map(
    (part, i) =>
      titled(part) ||
      [
        bases[i]!,
        ...(twice(bases, bases[i]!)
          ? [part.measures.map(measureOf).join(", ")]
          : own(part)),
      ].join(" · ")
  )
  return names.map((name, i) =>
    twice(names, name)
      ? `${name} (${names.slice(0, i + 1).filter((one) => one === name).length})`
      : name
  )
}

/** The tables of a report result, one per part of its settings. */
export function sheetParts(
  parts: readonly PartSettings[],
  results: readonly ReportResultPart[],
  context: SheetContext
): SheetPart[] {
  const names = partNames(parts, context)
  return results.map((result, i) => ({
    ...sheetPart(String(i), parts[i]!, result, context),
    name: names[i],
    title: ownTitle(parts[i]!, context) || undefined,
    onlyMeasure: onlyMeasure(parts[i]!, context),
  }))
}

/** The table of one part; its name depends on the other parts. */
function sheetPart(
  key: string,
  settings: PartSettings,
  result: ReportResultPart,
  context: SheetContext
): Omit<SheetPart, "name" | "title" | "onlyMeasure"> {
  const { report, options, view } = context
  const { measures } = settings
  const total = resolveText("result.total", options)
  const isTable = (settings.cols?.length ?? 0) > 0
  const attributes = reportColumns(context)
  const groupTitle = groupTitles(context)
  const measureTitle = measureTitles(context)
  const measureType = new Map(
    report.measures.map((one) => [
      one.id,
      "formula" in one
        ? { ...NUMBER, scale: one.scale }
        : (attributeOf(
            context,
            one.source,
            (column) => column.id === one.resource
          ) ?? NUMBER),
    ])
  )

  const { cellOf: groupCell, nameOf } = groupWords(context)

  // Колонки: порядок показу й місце кожної в рядку сервера. Клітинки рядка
  // переставляє той самий перелік, тож число не опиниться під чужою назвою.
  const given = result.columns.map(({ node, path }): Line => ({
    ...{ node, path: reportKeyParts(settings.cols, node, path) },
  }))
  const leaves = leavesOf(given)
  const order = leaves.flatMap((leaf) =>
    measures.map((measure) =>
      result.columns.findIndex(
        (one, i) => one.measure === measure && same(given[i]!, leaf)
      )
    )
  )
  const heads = leaves.map((leaf): Leaf => {
    if (!isTable) return { names: [], keys: [] }
    const { node, path } = leaf
    const names = reportKeyLevels(path).map((level) =>
      shownFields(attributes, level, (i) => groupCell(level[i]!))
        .map((i) => nameOf(level[i]!))
        .join(", ")
    )
    return {
      names: isLeaf(settings.cols, node) ? names : [...names, total],
      keys: node.map((_, i) => lineKey(above(leaf, i + 1))),
    }
  })
  const head = headOf(heads, measures.map(measureTitle))
  const columns = order.map((from, i) => {
    const leaf = Math.floor(i / measures.length)
    const measure = measures[i % measures.length]!
    return {
      ...{ id: result.columns[from]?.id ?? `none:${i}`, measure },
      ...{ title: measureTitle(measure), ...leaves[leaf]! },
      over: heads[leaf]!.names.join(" · "),
    }
  })

  // Спільні правила стоять у вигляді звіту, а не в налаштуваннях, з якими числа.
  const body = { measures, format: context.format, parts: [settings] }
  const tested = (rule: ReportRule) => {
    const { attribute } = rule.when
    const isMeasure = measureType.has(attribute)
    // Клітинку показника судить той самий опис, що й компілятор: десятковий
    // текст, хоч би яким був ресурс.
    const type = isMeasure
      ? reportCellAttribute(attribute)
      : attributes.get(attribute)
    return {
      ...rule,
      isMeasure,
      test:
        type === undefined
          ? () => false
          : compileFilter(
              rule.when,
              new Map([[attribute, { type: type.type, attribute: type }]]),
              context.collator
            ),
    }
  }
  type Rule = ReturnType<typeof tested>
  // Умова готується раз на вузол: рядків під ним може бути десять тисяч.
  const known = new Map<string, readonly Rule[]>()
  const rulesOfRow = (node: readonly number[]): readonly Rule[] => {
    const key = node.join(".")
    const found =
      known.get(key) ?? reportPlace(body, 0, node).format.map(tested)
    known.set(key, found)
    return found
  }
  /** Колонки, поле яких має власні правила: решту вже застосовано до рядка. */
  const inPart = reportPlace(body, 0).format.length
  const ruled = leaves.flatMap(({ node, path }, at) => {
    const own = reportPlace(body, 0, [], node).format.slice(inPart)
    const under = measures.map((_, i) => at * measures.length + i)
    return own.length === 0 ? [] : [{ path, under, rules: own.map(tested) }]
  })
  /** Котрі з чисел рядка проходять правило за показником. */
  const numbersOf = (
    { when: { attribute }, test }: Rule,
    row: Row,
    among: readonly number[]
  ) =>
    among.filter((i) => {
      const cell = row.cells[order[i]!]
      return (
        columns[i]!.measure === attribute &&
        cell !== undefined &&
        "value" in cell &&
        test({ [attribute]: cell.value })
      )
    })
  /** Котрі з груп ланцюга проходять правило за полем. */
  const groupsOf = ({ when: { attribute }, test }: Rule, path: Path) =>
    path.flatMap(({ field, value }, i) =>
      field === attribute &&
      // Умова про невидимий рядок не каже нічого, як і відбір.
      value.type !== "noAccess" &&
      test({ [attribute]: conditionValue(value, attributes.get(field)) })
        ? [i]
        : []
    )
  const all = columns.map((_, i) => i)

  const styled = (
    groups: SheetCell[],
    cells: SheetCell[],
    row: Row & Line
  ): Styled => {
    const last = lastLevel(row.path)
    const groupStyles = groups.map((): SheetStyle | undefined => undefined)
    const cellStyles = cells.map((): SheetStyle | undefined => undefined)
    // За порядком: на одній клітинці діє останнє правило.
    for (const rule of rulesOfRow(row.node)) {
      const { style, isMeasure } = rule
      const hit = isMeasure
        ? numbersOf(rule, row, all)
        : groupsOf(rule, row.path)
      if (hit.length === 0) continue
      if (style === "highlight") {
        groupStyles.fill(style)
        cellStyles.fill(style)
      } else if (isMeasure) for (const i of hit) cellStyles[i] = style
      // Колір — лише рядкові самого поля: у рядках під ним поле — чужа назва.
      // Сходинками назва рядка одна, тож і колір у неї один.
      else {
        const own = last.filter((i) => hit.includes(i))
        const under = view.layout === "steps" && own.length > 0 ? last : own
        for (const i of under) groupStyles[i] = style
      }
    }
    // Правило поля колонок бачить у рядку лише свою колонку. Назва групи стоїть
    // у шапці, а вигляду шапка не має: умова на назву фарбує числа під нею.
    for (const { path, under, rules } of ruled)
      for (const rule of rules) {
        const { style, isMeasure } = rule
        const isAll = style === "highlight"
        const hit = isMeasure
          ? numbersOf(rule, row, under)
          : groupsOf(rule, path)
        if (hit.length === 0) continue
        const isOwn = lastLevel(path).some((i) => hit.includes(i))
        if (!isMeasure && !isAll && !isOwn) continue
        for (const i of isMeasure && !isAll ? hit : under) cellStyles[i] = style
      }
    const paint = (list: SheetCell[], styles: (SheetStyle | undefined)[]) =>
      list.map((cell, i) =>
        styles[i] === undefined ? cell : { ...cell, style: styles[i] }
      )
    return {
      groups: paint(groups, groupStyles),
      cells: paint(cells, cellStyles),
    }
  }

  // Рядки вже стоять обходом дерева; підсумок частини один, місце йому дає вигляд.
  const totals = result.rows.filter(({ node }) => node.length === 0)
  const rest = result.rows.filter(({ node }) => node.length > 0)
  const hasNoRows = settings.rows.length > 0 && rest.length === 0
  const ordered =
    view.total === "top" ? [...totals, ...rest] : [...rest, ...totals]
  const titlesOf = (node: ReportNode) => nodeTitles(context, node, options)
  const and = ` ${resolveText("report.and", options)} `
  const nameColumns = nameColumnsOf(settings.rows, titlesOf, and)
  const isSteps = view.layout === "steps" || nameColumns.length === 0
  /** Що з ланцюга рядка стоїть у кожній колонці назв. */
  const namesOf = (
    path: Path,
    groups: readonly SheetCell[]
  ): Pick<SheetRow, "own" | "names"> => {
    const levels = reportKeyLevels(path)
    let from = 0
    const shown = levels.map((level) => {
      const start = from
      from += level.length
      return shownFields(attributes, level, (i) => groups[start + i]!).map(
        (i) => ({ i, at: start + i })
      )
    })
    const own = (shown.at(-1) ?? []).map(({ at }) => at)
    return {
      own,
      names: isSteps
        ? [own]
        : nameColumns.map(({ level, field }) =>
            (shown[level] ?? []).flatMap(({ i, at }) => (i === field ? at : []))
          ),
    }
  }
  const rows = ordered.map((row, i): SheetRow => {
    const { node } = row
    const path = reportKeyParts(settings.rows, node, row.key)
    const cells = order.map((from): SheetCell => {
      const cell = row.cells[from]
      if (cell === undefined || "missing" in cell)
        return { type: "missing", reason: cell?.missing ?? "none" }
      const type = measureType.get(result.columns[from]!.measure) ?? NUMBER
      return { type: "text", text: numberText(type, cell.value, options) }
    })
    const before = ordered[i - 1]?.node[0]
    const groups = path.map(groupCell)
    return {
      ...{ key: lineKey({ node, path }), node, path, level: node.length },
      isLeaf: isLeaf(settings.rows, node),
      startsBlock:
        before !== undefined && node.length > 0 && node[0] !== before,
      valueAt: (column) => {
        const cell = row.cells[order[column]!]
        return cell !== undefined && "value" in cell ? cell.value : undefined
      },
      ...namesOf(path, groups),
      ...styled(groups, cells, { ...row, path }),
    }
  })

  const levels = levelsOf(settings.rows, titlesOf, and)
  // Дані є, коли підсумок має число, крім нуля, або є колонки груп: їх дають дані до
  // відбору. Самі нулі сервер віддає й тоді, коли рухів немає.
  const isFiltered =
    hasNoRows &&
    // Відбір поля не міняє підсумку, тож сховати всі рядки може й відбір за полем.
    (isByMeasure(report, settings.acting) ||
      settings.rows.some(({ filters = [] }) => filters.length > 0)) &&
    (result.columns.some(({ path }) => path.length > 0) ||
      result.rows.some(({ cells }) =>
        cells.some((cell) => "value" in cell && /[1-9]/.test(cell.value))
      ))
  const isEmpty = hasNoRows && !isFiltered

  return {
    ...{ key, isTable, filters: settings.filters ?? [] },
    fields: [...reportNodes(settings.rows), ...reportNodes(settings.cols)]
      .map(({ chain }) => chain.at(-1)!)
      .flatMap((node) =>
        node.filters === undefined || node.filters.length === 0
          ? []
          : [{ title: groupTitle(node), filters: node.filters }]
      ),
    corner: isSteps ? [levels] : nameColumns.map(({ title }) => [title]),
    head,
    columns,
    rows: isEmpty ? [] : rows,
    depth: levels.length,
    ...{ isEmpty, isFiltered },
  }
}

/** Місце й ключ рядка чи колонки текстом. */
const lineKey = ({ node, path }: Line) => JSON.stringify([node, identity(path)])

/** Чи найглибший це вузол своєї гілки; підсумок — лише там, де полів немає. */
function isLeaf(
  nodes: readonly ReportNode[] = [],
  node: readonly number[]
): boolean {
  let inside: readonly ReportNode[] = nodes
  for (const index of node) inside = inside[index]?.rows ?? []
  return inside.length === 0
}

type Row = ReportResultPart["rows"][number]
type Styled = Pick<SheetRow, "groups" | "cells">

/** Значення групи таким, яким його читає суддя умов. */
function conditionValue(
  value: Exclude<ReportKeyPart["value"], { type: "noAccess" }>,
  attribute: CatalogEntryAttribute | undefined
): unknown {
  if (value.type === "value") return value.value
  if (value.type === "empty") return null
  if (attribute?.pair === undefined) return value.id
  return value.ref === null
    ? null
    : { type: `${value.ref.kind}.${value.ref.name}`, id: value.id }
}

/** Місця в ключі, які називають сам рядок чи колонку: значення його вузла. */
const lastLevel = (path: Path): number[] => {
  const { length } = reportKeyLevels(path).at(-1) ?? []
  return Array.from({ length }, (_, i) => path.length - length + i)
}

/** Сусіди через «і», кожна назва раз: кома стоїть між полями одного рядка. */
const beside = (titles: readonly string[], and: string) =>
  [...new Set(titles)].join(and)

/** Поля кожного рівня рядків одним текстом. */
function levelsOf(
  nodes: readonly ReportNode[],
  titlesOf: (node: ReportNode) => string[],
  and: string
): string[] {
  const levels: string[][] = []
  for (const { node, chain } of reportNodes(nodes))
    (levels[node.length - 1] ??= []).push(titlesOf(chain.at(-1)!).join(", "))
  return levels.map((titles) => beside(titles, and))
}

/**
 * Колонки назв, коли кожне поле має свою: рівень займає стільки, скільки полів у
 * найширшого з сусідів, а вужчий лишає зайві порожніми.
 */
function nameColumnsOf(
  nodes: readonly ReportNode[],
  titlesOf: (node: ReportNode) => string[],
  and: string
): { level: number; field: number; title: string }[] {
  const levels: string[][][] = []
  for (const { node, chain } of reportNodes(nodes)) {
    const level = (levels[node.length - 1] ??= [])
    titlesOf(chain.at(-1)!).forEach((title, i) => (level[i] ??= []).push(title))
  }
  return levels.flatMap((fields, level) =>
    fields.map((titles, field) => ({
      ...{ level, field, title: beside(titles, and) },
    }))
  )
}
