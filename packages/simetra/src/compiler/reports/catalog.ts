import {
  KIND_REGISTRY,
  REPORT_FORM_VERSION,
  parseExpression,
  reportRecorderAvailable,
  reportStandardColumns,
  type CatalogReportFormula,
  type ConditionTree,
  type MetadataRef,
  type ReferenceRole,
  type Report,
  type ReportMeasure,
  type ReportNode,
  type ReportVariant,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeObject,
  type RuntimeRegister,
  type RuntimeReport,
  type ValueType,
} from "simetra/model"
import {
  canonicalExpr,
  canonicalize,
  referencesByFile,
  targetAt,
  type FileReferences,
} from "../canonical"
import type { CompiledModel, SourceObject } from "../compile"
import type { RegisterContract } from "../contracts"
import { compareStrings, toPointer } from "../diagnostics"
import { present } from "../present"
import { sha256HexSync } from "../sha256"

// Розділ `reports` каталогу. Будівник іде раніше за перевірки звіту (каталог
// рантайму потрібен і їм), тож на звіті, який вони відхилять, він не падає, а
// пропускає його: компіляція все одно не пройде. Так само без запису регістра:
// каталог без функцій прав його не має, а звіт там відмовляється до бази.
// Поля читаються по одному, без spread: ратчет метамоделі рахує спред
// прочитаним усіма полями.

/**
 * Віртуальна таблиця регістра, що описує джерело звіту: її вид іде в запис
 * джерела, а колонки дають значення й колонки показників. Яку функцію читати,
 * вирішує `turnoversOf` на сервері.
 */
export function reportTableOf(contract: RegisterContract) {
  return (
    contract.virtualTables.find((t) => t.kind === "balanceAndTurnovers") ??
    contract.virtualTables.find((t) => t.kind === "turnovers")
  )
}

/** Потрібне посилання: без нього звіту в розділі немає. */
class Unresolved extends Error {}

type Lookup = (path: (string | number)[], role: ReferenceRole) => string

function known<T>(value: T | undefined): T {
  if (value === undefined) throw new Unresolved()
  return value
}

type ContractTable = RegisterContract["virtualTables"][number]

/** Колонка міри ресурсу — за джерелом колонки в контракті, а не за іменем. */
const measureColumn = (
  table: ContractTable | undefined,
  resource: string,
  measure: string
): string =>
  known(
    known(table).columns.find(
      (c) => c.source?.resourceId === resource && c.source.measure === measure
    )
  ).name

/** Колонки кожного ресурсу регістра: правило нуля звіту судить усі. */
function resourcesOf(
  register: RuntimeRegister,
  contract: RegisterContract
): RuntimeReport["sources"][number]["resources"] {
  const tableBy = (kind: ContractTable["kind"]) =>
    contract.virtualTables.find((t) => t.kind === kind)
  const byPeriod = tableBy("turnoversByPeriod")
  const balance = tableBy("balance")
  return register.fields
    .filter(({ role }) => role === "resource")
    .map((field) => {
      const resource = known(field.id)
      const turnover = (measure: string) =>
        measureColumn(byPeriod, resource, measure)
      return balance === undefined
        ? { resource, turnover: turnover("turnover") }
        : {
            resource,
            // Таблиця `balance` має одну міру ресурсу — залишок на момент.
            balance: measureColumn(balance, resource, "closing"),
            receipt: turnover("receipt"),
            expense: turnover("expense"),
          }
    })
}

type Condition = NonNullable<ReportVariant["filters"]>[number]["where"]
type ResolvedCondition = NonNullable<
  RuntimeReport["variants"][number]["filters"]
>[number]["where"]

// Форму значення вже прийняла перевірка умов звіту.
type FormatValue =
  RuntimeReport["variants"][number]["format"][number]["when"]["value"]

function conditionOf(
  tree: Condition,
  path: (string | number)[],
  target: Lookup
): ResolvedCondition {
  type Node = ConditionTree<{
    attribute: string
    op: string
    value?: unknown
  }>
  const walk = (node: Node, at: (string | number)[]): Node => {
    if ("and" in node) {
      return { and: node.and.map((c, i) => walk(c, [...at, "and", i])) }
    }
    if ("or" in node) {
      return { or: node.or.map((c, i) => walk(c, [...at, "or", i])) }
    }
    if ("not" in node) return { not: walk(node.not, [...at, "not"]) }
    return {
      attribute: target([...at, "attribute"], "report.filter"),
      op: node.op,
      // Форму значення вже прийняла перевірка умов звіту.
      ...present("value", node.value),
    }
  }
  return walk(tree as Node, path) as ResolvedCondition
}

function periodOf(
  period: ReportVariant["period"]
): RuntimeReport["variants"][number]["period"] {
  return "named" in period
    ? { named: period.named }
    : { from: period.from, to: period.to }
}

const filtersOf = (
  filters: ReportVariant["filters"],
  path: (string | number)[],
  target: Lookup
) =>
  present(
    "filters",
    filters?.map(({ where }, i) => ({
      where: conditionOf(where, [...path, "filters", i, "where"], target),
    }))
  )

const orderOf = (
  order: ReportVariant["order"],
  path: (string | number)[],
  target: Lookup
) =>
  present(
    "order",
    order?.map(({ direction }, i) => ({
      by: target([...path, "order", i, "by"], "report.order"),
      direction,
    }))
  )

const formatOf = (
  format: ReportVariant["format"],
  path: (string | number)[],
  target: Lookup
) =>
  present(
    "format",
    format?.map(({ when, style }, i) => ({
      when: {
        attribute: target(
          [...path, "format", i, "when", "attribute"],
          "report.format"
        ),
        op: when.op,
        ...present("value", when.value as FormatValue),
      },
      style,
    }))
  )

const nodesOf = (
  nodes: readonly ReportNode[],
  path: (string | number)[],
  target: Lookup
): ReportNode[] =>
  nodes.map(({ step, with: beside, rows, order, filters, format }, i) => {
    const at = [...path, i]
    return {
      field: target([...at, "field"], "report.group"),
      ...present("step", step),
      ...present(
        "with",
        beside?.map((_, n) => ({
          field: target([...at, "with", n, "field"], "report.group"),
        }))
      ),
      ...present("rows", rows && nodesOf(rows, [...at, "rows"], target)),
      ...orderOf(order, at, target),
      ...filtersOf(filters, at, target),
      ...formatOf(format, at, target),
    }
  })

function variantOf(
  variant: ReportVariant,
  v: number,
  target: Lookup
): RuntimeReport["variants"][number] {
  const at = ["variants", v]
  return {
    id: variant.id!,
    name: variant.name,
    ...present("title", variant.title),
    ...present("description", variant.description),
    period: periodOf(variant.period),
    parts: variant.parts.map((part, p) => {
      const inPart = [...at, "parts", p]
      return {
        ...present("title", part.title),
        rows: nodesOf(part.rows, [...inPart, "rows"], target),
        ...present(
          "cols",
          part.cols && nodesOf(part.cols, [...inPart, "cols"], target)
        ),
        ...present(
          "measures",
          part.measures?.map((_, i) =>
            target([...inPart, "measures", i], "report.variantMeasure")
          )
        ),
        ...orderOf(part.order, inPart, target),
        ...filtersOf(part.filters, inPart, target),
        ...formatOf(part.format, inPart, target),
      }
    }),
    measures: variant.measures.map((_, i) =>
      target([...at, "measures", i], "report.variantMeasure")
    ),
    ...filtersOf(variant.filters, at, target),
    ...orderOf(variant.order, at, target),
    screen: (variant.screen ?? []).map((_, i) =>
      target([...at, "screen", i], "report.screen")
    ),
    view: {
      palette: variant.view?.palette ?? "blue",
      layout: variant.view?.layout ?? "steps",
      total: variant.view?.total ?? "bottom",
    },
    ...{ format: [], ...formatOf(variant.format, at, target) },
  }
}

/**
 * Форма колонки для хешу — та сама, що в регістра, тож вона приходить
 * функцією: `runtime-catalog` імпортує цей модуль, а не навпаки.
 */
type ShapeOf = (
  attribute: RuntimeRegister["virtualTables"][number]["columns"][number]
) => unknown

/**
 * Факти, які виводить `runtime-catalog` для об'єктів і регістрів: звіт бере
 * ті самі, а не виводить удруге.
 */
export interface CatalogFacts {
  shapeOf: ShapeOf
  /** Роль, якій регістр відкрито на читання всім рядками. */
  publicReadOf: (
    objectId: string,
    table: RegisterContract["movements"]
  ) => unknown
  /** Чи є об'єкт записом каталогу. */
  inCatalog: (ref: MetadataRef) => boolean
  /** Опис значення, яке рахує код застосунку, а не дає колонка. */
  valueOf: (id: string, type: ValueType) => RuntimeAttribute
  /** Записи розділу `objects`: реквізити цілей полів через посилання. */
  objects: readonly RuntimeObject[]
}

/** Реквізит цілі, який називає крок шляху після `from`. */
export function throughOf(
  objects: readonly RuntimeObject[],
  from: RuntimeAttribute,
  element: string
): { object: RuntimeObject; attribute: RuntimeAttribute } | undefined {
  const object = objects.find(({ id }) => id === from.ref?.object)
  const attribute = object?.attributes.find(({ id }) => id === element)
  return object && attribute && { object, attribute }
}

/**
 * Хеш форми результату: джерела, колонки полів і показників, ресурси регістра
 * під показниками, дерева формул, `onlyBy` і масштаб формули. Ресурс входить
 * окремо від колонки: колонка підсумку не має `precision` і `scale`, а за
 * масштабом ресурсу типово округлюється формула. `replaces` не входить: форми
 * результату він не міняє. Період і документ входять, бо
 * звіт має їх без оголошення: документ — лише коли його можна взяти. Версія
 * форми входить, бо за тим самим оголошенням стара вкладка складає налаштування
 * старої форми. Поле через посилання несе ціль і форму її реквізиту, поле з
 * коду — шлях до об'єкта, форму значення й ціль посилання. Назви, підписи, розміщення швидких налаштувань і варіанти з
 * їхнім виглядом не входять: варіант — лише пропозиція налаштувань, застосовані
 * вертаються в результаті.
 */
function reportReadHashOf(
  report: Omit<RuntimeReport, "readHash">,
  standard: Readonly<Record<string, unknown>>,
  shapeOf: ShapeOf,
  columnOf: (source: string, column: string) => unknown,
  throughShapeOf: (object: string, attribute: string) => unknown,
  resourceOf: (source: string, resource: string) => unknown
): string {
  const byId = <T extends { id: string }>(list: readonly T[]) =>
    [...list].sort((a, b) => compareStrings(a.id, b.id))
  return sha256HexSync(
    canonicalize({
      form: REPORT_FORM_VERSION,
      ...present("scopeKind", report.scopeKind),
      standard,
      sources: byId(report.sources).map((s) => ({
        id: s.id,
        register: s.register,
        virtualTable: s.virtualTable,
        ...present("scopeColumn", s.scopeColumn),
      })),
      fields: byId(report.fields).map((field) =>
        "computed" in field
          ? {
              id: field.id,
              computed: {
                of: field.computed.of,
                shape: shapeOf(field.computed.attribute),
                ...present("ref", field.computed.attribute.ref?.object),
              },
            }
          : {
              id: field.id,
              from: field.from.map((f) => ({
                source: f.source,
                shape: columnOf(f.source, f.column),
                ...present(
                  "through",
                  f.through?.map(({ object, attribute }) => ({
                    object,
                    shape: throughShapeOf(object, attribute),
                  }))
                ),
              })),
            }
      ),
      measures: byId(report.measures).map((m) =>
        "formula" in m
          ? {
              id: m.id,
              formula: m.formula,
              ...present("scale", m.scale),
            }
          : {
              id: m.id,
              source: m.source,
              shape: columnOf(m.source, m.column),
              resource: resourceOf(m.source, m.resource),
              ...present(
                "onlyBy",
                m.onlyBy && [...m.onlyBy].sort(compareStrings)
              ),
            }
      ),
    })
  )
}

function reportOf(
  model: CompiledModel,
  object: SourceObject,
  references: FileReferences,
  registers: ReadonlyMap<string, RuntimeRegister>,
  facts: CatalogFacts
): RuntimeReport {
  const report = object.data as Report & { kindLabel?: string }
  const target: Lookup = (path, role) =>
    known(targetAt(references, toPointer(path), role))

  const sources = report.sources.map((source, i) => {
    const registerId = target(["sources", i, "object"], "report.source")
    const register = known(registers.get(registerId))
    const contract = known(
      model.contracts.registers.find((r) => r.registerId === registerId)
    )
    const kind = known(reportTableOf(contract)).kind
    const table = known(register.virtualTables.find((t) => t.kind === kind))
    // Носій скоупу — колонка з ім'ям виду скоупу.
    const scope = model.scopeKinds.find((k) => k.id === register.scopeKind)
    return {
      id: source.id!,
      name: source.name,
      register,
      contract,
      table,
      scope,
      scopeColumn:
        scope && known(table.columns.find((c) => c.name === scope.name)).column,
      publicRead:
        facts.publicReadOf(registerId, contract.movements) !== undefined,
    }
  })
  const sourceOf = (id: string) => known(sources.find((s) => s.id === id))

  /** Шлях до об'єкта, за `id`: чи веде він до об'єкта, судять перевірки. */
  const computedOf = (i: number, names: readonly string[]) =>
    names
      .map((_, step) =>
        target(
          ["fields", i, "computed", "of", step],
          step === 0 ? "report.dimension" : "report.targetAttribute"
        )
      )
      .join("/")
  const fields = report.fields.map((field, i) => {
    const { computed, from: taken = {} } = field
    if (computed !== undefined)
      return {
        id: field.id!,
        name: field.name,
        ...present("title", field.title),
        ...present("description", field.description),
        ...present("replaces", field.replaces),
        computed: {
          of: computedOf(i, computed.of),
          attribute: facts.valueOf(field.id!, computed.type),
        },
      }
    const from = sources.flatMap((source) => {
      const at = ["fields", i, "from", source.name]
      const names = taken[source.name]
      const isPath = Array.isArray(names)
      const element = targetAt(
        references,
        toPointer(isPath ? [...at, 0] : at),
        "report.dimension"
      )
      if (element === undefined) return []
      // Вимір каталог називає id, носій скоупу — видом скоупу.
      const attribute = known(
        element === source.scope?.id
          ? source.table.columns.find((c) => c.name === source.scope?.name)
          : source.table.columns.find((c) => c.id === element)
      )
      let last = attribute
      const through = isPath
        ? names.slice(1).map((_, step) => {
            const found = known(
              throughOf(
                facts.objects,
                last,
                target([...at, step + 1], "report.targetAttribute")
              )
            )
            last = found.attribute
            return found
          })
        : undefined
      const dimension = element === source.scope?.id ? undefined : element
      return [{ source: source.id, attribute, dimension, through }]
    })
    if (from.length === 0) throw new Unresolved()
    return {
      id: field.id!,
      name: field.name,
      // Без власної назви — назва виміру чи реквізиту його цілі з першого
      // джерела, де вона є.
      ...present(
        "title",
        field.title ??
          from
            .map((f) => (f.through?.at(-1) ?? f).attribute.title)
            .find((title) => title !== undefined)
      ),
      ...present("description", field.description),
      ...present("replaces", field.replaces),
      from: from.map((f) => ({
        source: f.source,
        attribute: f.attribute.name,
        ...present("dimension", f.dimension),
        column: f.attribute.column,
        ...present(
          "through",
          f.through?.map(({ object, attribute }) => ({
            object: object.id,
            attribute: known(attribute.id),
            column: attribute.column,
          }))
        ),
      })),
    }
  })

  const measureOf = (
    measure: ReportMeasure,
    i: number
  ): RuntimeReport["measures"][number] => {
    const header = {
      id: measure.id!,
      name: measure.name,
      ...present("title", measure.title),
      ...present("description", measure.description),
      ...present("replaces", measure.replaces),
    }
    const at = ["measures", i]
    if ("formula" in measure) {
      const pointer = toPointer([...at, "formula"])
      const forms = KIND_REGISTRY[report.kind]
        .formulas?.(report)
        .find((f) => f.pointer === pointer)?.forms
      const parsed = parseExpression(measure.formula, forms)
      if (!parsed.ok) throw new Unresolved()
      return {
        ...header,
        formula: canonicalExpr(parsed.expr, (role, token) =>
          known(targetAt(references, pointer, role, token))
        ) as CatalogReportFormula,
        ...present("scale", measure.scale),
      }
    }
    const source = sourceOf(target([...at, "source"], "report.measureSource"))
    const resource = target([...at, "resource"], "report.resource")
    return {
      ...header,
      source: source.id,
      resource,
      value: measure.value,
      ...present(
        "onlyBy",
        measure.onlyBy?.map((_, n) =>
          target([...at, "onlyBy", n], "report.onlyBy")
        )
      ),
      column: measureColumn(
        reportTableOf(source.contract),
        resource,
        measure.value
      ),
    }
  }

  const described: Omit<RuntimeReport, "readHash"> = {
    id: report.id!,
    name: report.name,
    ...present("title", report.title),
    ...present("description", report.description),
    kindLabel: known(report.kindLabel),
    ...present("scopeKind", object.scopeKindId),
    quickSettings: report.quickSettings ?? "panel",
    sources: sources.map((s) => ({
      id: s.id,
      name: s.name,
      register: s.register.id,
      virtualTable: s.table.kind,
      ...present("scopeColumn", s.scopeColumn),
      ...(s.publicRead ? { publicRead: true as const } : {}),
      resources: resourcesOf(s.register, s.contract),
    })),
    fields,
    measures: report.measures.map(measureOf),
    variants: report.variants.map((variant, v) =>
      variantOf(variant, v, target)
    ),
  }
  // Джерело одне до Р4б, як і в `reportFields`.
  const { period, recorder } = reportStandardColumns(sources[0]!.register)
  return {
    ...described,
    readHash: reportReadHashOf(
      described,
      {
        period: facts.shapeOf(period),
        ...(reportRecorderAvailable(recorder, facts.inCatalog)
          ? { recorder: facts.shapeOf(recorder) }
          : {}),
      },
      facts.shapeOf,
      (source, column) =>
        facts.shapeOf(
          known(sourceOf(source).table.columns.find((c) => c.column === column))
        ),
      (object, attribute) =>
        facts.shapeOf(
          known(
            facts.objects
              .find((o) => o.id === object)
              ?.attributes.find((a) => a.id === attribute)
          )
        ),
      (source, resource) =>
        facts.shapeOf(
          known(sourceOf(source).register.fields.find((f) => f.id === resource))
        )
    ),
  }
}

/** Розділ `reports` каталогу рантайму, за `id`. */
export function reportSection(
  model: CompiledModel,
  registers: readonly RuntimeRegister[],
  facts: CatalogFacts
): Pick<RuntimeCatalog, "reports"> {
  const byId = new Map(registers.map((r) => [r.id, r]))
  const references = referencesByFile(model)
  const reports = model.objects
    .filter((object) => KIND_REGISTRY[object.kind].report === true)
    .flatMap((object) => {
      try {
        return [
          reportOf(
            model,
            object,
            references.get(object.file) ?? new Map(),
            byId,
            facts
          ),
        ]
      } catch (error) {
        if (error instanceof Unresolved) return []
        throw error
      }
    })
  return reports.length === 0
    ? {}
    : { reports: reports.sort((a, b) => compareStrings(a.id, b.id)) }
}
