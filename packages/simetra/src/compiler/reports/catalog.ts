import {
  KIND_REGISTRY,
  parseExpression,
  type CatalogReportFormula,
  type ConditionTree,
  type ReferenceRole,
  type Report,
  type ReportMeasure,
  type ReportVariant,
  type RuntimeCatalog,
  type RuntimeRegister,
  type RuntimeReport,
} from "simetra/model"
import {
  canonicalExpr,
  canonicalize,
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

/** Віртуальна таблиця регістра, з якої звіт бере значення за період. */
export function reportTableOf(contract: RegisterContract) {
  return (
    contract.virtualTables.find((t) => t.kind === "balanceAndTurnovers") ??
    contract.virtualTables.find((t) => t.kind === "turnovers")
  )
}

/** Індекс посилань файлу за місцем — той самий, з якого читає знімок. */
export function fileReferences(
  model: CompiledModel,
  file: string
): FileReferences {
  const found = new Map<string, CompiledModel["references"][number][]>()
  for (const reference of model.references) {
    if (reference.from.file !== file) continue
    const list = found.get(reference.from.pointer) ?? []
    list.push(reference)
    found.set(reference.from.pointer, list)
  }
  return found
}

/** Id цілі посилання за місцем і роллю; `undefined` — ім'я не розв'язалось. */
export function targetOf(
  references: FileReferences,
  pointer: string,
  role: ReferenceRole
): string | undefined {
  return references.get(pointer)?.find((r) => r.role === role)?.to.id
}

/** Потрібне посилання: без нього звіту в розділі немає. */
class Unresolved extends Error {}

type Lookup = (path: (string | number)[], role: ReferenceRole) => string

function known<T>(value: T | undefined): T {
  if (value === undefined) throw new Unresolved()
  return value
}

type Condition = NonNullable<ReportVariant["filters"]>[number]["where"]
type ResolvedCondition = NonNullable<
  RuntimeReport["variants"][number]["filters"]
>[number]["where"]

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
    rows: variant.rows.map((block, b) => ({
      groups: block.groups.map((_, g) => ({
        field: target([...at, "rows", b, "groups", g, "field"], "report.group"),
      })),
    })),
    measures: variant.measures.map((_, i) =>
      target([...at, "measures", i], "report.variantMeasure")
    ),
    ...present(
      "filters",
      variant.filters?.map((filter, i) => ({
        where: conditionOf(
          filter.where,
          [...at, "filters", i, "where"],
          target
        ),
      }))
    ),
    ...present(
      "order",
      variant.order?.map((item, i) => ({
        by: target([...at, "order", i, "by"], "report.order"),
        direction: item.direction,
      }))
    ),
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
}

/**
 * Хеш форми результату: джерела, колонки полів і показників, ресурси регістра
 * під показниками, дерева формул, `onlyBy` і масштаб формули. Ресурс входить
 * окремо від колонки: колонка підсумку не має `precision` і `scale`, а за
 * масштабом ресурсу типово округлюється формула. Назви, підписи й варіанти не
 * входять: варіант — лише пропозиція налаштувань, застосовані вертаються в
 * результаті.
 */
function reportReadHashOf(
  report: Omit<RuntimeReport, "readHash">,
  columnOf: (source: string, column: string) => unknown,
  resourceOf: (source: string, resource: string) => unknown
): string {
  const byId = <T extends { id: string }>(list: readonly T[]) =>
    [...list].sort((a, b) => compareStrings(a.id, b.id))
  return sha256HexSync(
    canonicalize({
      ...present("scopeKind", report.scopeKind),
      sources: byId(report.sources).map((s) => ({
        id: s.id,
        register: s.register,
        virtualTable: s.virtualTable,
        ...present("scopeColumn", s.scopeColumn),
      })),
      fields: byId(report.fields).map((field) => ({
        id: field.id,
        from: field.from.map((f) => ({
          source: f.source,
          shape: columnOf(f.source, f.column),
        })),
      })),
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
  registers: ReadonlyMap<string, RuntimeRegister>,
  facts: CatalogFacts
): RuntimeReport {
  const report = object.data as Report & { kindLabel?: string }
  const references = fileReferences(model, object.file)
  const target: Lookup = (path, role) =>
    known(targetOf(references, toPointer(path), role))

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

  const fields = report.fields.map((field, i) => {
    const from = sources.flatMap((source) => {
      const pointer = toPointer(["fields", i, "from", source.name])
      const element = targetOf(references, pointer, "report.dimension")
      if (element === undefined) return []
      // Вимір каталог називає id, носій скоупу — видом скоупу.
      const attribute = known(
        element === source.scope?.id
          ? source.table.columns.find((c) => c.name === source.scope?.name)
          : source.table.columns.find((c) => c.id === element)
      )
      return [{ source: source.id, attribute }]
    })
    if (from.length === 0) throw new Unresolved()
    return {
      id: field.id!,
      name: field.name,
      // Без власної назви — назва виміру першого джерела, де вона є.
      ...present(
        "title",
        field.title ?? from.find((f) => f.attribute.title)?.attribute.title
      ),
      ...present("description", field.description),
      from: from.map((f) => ({
        source: f.source,
        attribute: f.attribute.name,
        column: f.attribute.column,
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
          targetAt(references, pointer, role, token)
        ) as CatalogReportFormula,
        ...present("scale", measure.scale),
      }
    }
    const source = sourceOf(target([...at, "source"], "report.measureSource"))
    const resource = target([...at, "resource"], "report.resource")
    const column = known(
      known(reportTableOf(source.contract)).columns.find(
        (c) =>
          c.source?.resourceId === resource &&
          c.source.measure === measure.value
      )
    ).name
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
      column,
    }
  }

  const described: Omit<RuntimeReport, "readHash"> = {
    id: report.id!,
    name: report.name,
    ...present("title", report.title),
    ...present("description", report.description),
    kindLabel: known(report.kindLabel),
    ...present("scopeKind", object.scopeKindId),
    sources: sources.map((s) => ({
      id: s.id,
      name: s.name,
      register: s.register.id,
      virtualTable: s.table.kind,
      ...present("scopeColumn", s.scopeColumn),
      ...(s.publicRead ? { publicRead: true as const } : {}),
    })),
    fields,
    measures: report.measures.map(measureOf),
    variants: report.variants.map((variant, v) =>
      variantOf(variant, v, target)
    ),
  }
  return {
    ...described,
    readHash: reportReadHashOf(
      described,
      (source, column) =>
        facts.shapeOf(
          known(sourceOf(source).table.columns.find((c) => c.column === column))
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
  const reports = model.objects
    .filter((object) => KIND_REGISTRY[object.kind].report === true)
    .flatMap((object) => {
      try {
        return [reportOf(model, object, byId, facts)]
      } catch (error) {
        if (error instanceof Unresolved) return []
        throw error
      }
    })
  return reports.length === 0
    ? {}
    : { reports: reports.sort((a, b) => compareStrings(a.id, b.id)) }
}
