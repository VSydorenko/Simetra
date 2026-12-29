import {
  EXPRESSION_WORDS,
  KIND_REGISTRY,
  REPORT_FORMULA_FORMS,
  REPORT_STANDARD_FIELDS,
  attributeGroupable,
  conditionLeaves,
  filterCollator,
  measureClosure,
  parseExpression,
  refusedReportSettings,
  reportActingMeasures,
  reportComputedBeyond,
  reportPlace,
  reportWritten,
  reportCellAttribute,
  reportStandardColumns,
  reportRecorderAvailable,
  reportStandardFieldNamed,
  walkExpr,
  withinAggregateLimit,
  type Expr,
  type FieldDescriptor,
  type FilterCollator,
  type MetadataRef,
  type ReferenceRole,
  type Report,
  type ReportField,
  type ReportRefusalReason,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeObject,
  type RuntimeRegister,
} from "simetra/model"
import { referencesByFile, type FileReferences } from "../canonical"
import type { CompiledModel, CompiledScopeKind, SourceObject } from "../compile"
import { diagnostic, toPointer, type Diagnostic } from "../diagnostics"
import { conditionProblems } from "../interface/condition-checks"
import {
  computedAttributes,
  inCatalogOf,
  registerDescriptions,
} from "../runtime-catalog"
import { hasRightsFunctions } from "../rights/functions"
import { reportTableOf, throughOf } from "./catalog"

// Перевірки оголошення звіту (спека звітів §5.1, §5.2). Межі форми бачить
// схема T0, невідомі імена — стадія 2; тут те, що вимагає регістра-джерела чи
// дерева формули. Імена тут не шукають удруге: що на що посилається, каже
// індекс посилань. Суддя йде після каталогу рантайму, бо поля регістра й умови
// відбору судяться тими самими описами, що й читання.

/** Id цілі посилання з `pointer`; формула має кілька посилань в одному місці. */
type Targets = (pointer: string, role: ReferenceRole) => string[]

function targetsOf(references: FileReferences): Targets {
  return (pointer, role) =>
    (references.get(pointer) ?? [])
      .filter((r) => r.role === role)
      .map((r) => r.to.id)
}

/** Значення регістра — міри його віртуальної таблиці за період (§5.1). */
function measureValuesOf(
  model: CompiledModel,
  registerId: string
): string[] | undefined {
  const contract = model.contracts.registers.find(
    (r) => r.registerId === registerId
  )
  const table = contract && reportTableOf(contract)
  if (table === undefined) return undefined
  return [
    ...new Set(
      table.columns.flatMap((c) =>
        c.source === undefined ? [] : [c.source.measure]
      )
    ),
  ]
}

/** Дільник, записаний нулем: судить текст літерала, чисел JS не рахує. */
function isLiteralZero(expr: Expr): boolean {
  if (expr.type === "unary") return isLiteralZero(expr.operand)
  return expr.type === "number" && /^0+(\.0+)?$/.test(expr.value)
}

/** Число — піддерево без жодного показника. */
function isNumber(expr: Expr): boolean {
  let named = false
  walkExpr(expr, (node) => {
    if (node.type === "name") named = true
  })
  return !named
}

/** Чи ділить формула; нерозібрану судить {@link formulaDiagnostics}. */
function divides(formula: string): boolean {
  const parsed = parseExpression(formula, REPORT_FORMULA_FORMS)
  let found = false
  if (parsed.ok) {
    walkExpr(parsed.expr, (node) => {
      if (node.type === "binary" && node.op === "/") found = true
    })
  }
  return found
}

function formulaDiagnostics(file: string, report: Report): Diagnostic[] {
  const formulas = KIND_REGISTRY[report.kind].formulas?.(report) ?? []
  return formulas.flatMap(({ pointer, text, forms }): Diagnostic[] => {
    const parsed = parseExpression(text, forms)
    if (!parsed.ok) {
      const { offset, message } = parsed
      return parsed.reason === "form"
        ? [diagnostic("report.formula-operation", file, pointer, { offset })]
        : [
            diagnostic("report.formula-syntax", file, pointer, {
              offset,
              detail: message,
            }),
          ]
    }
    const found: Diagnostic[] = []
    walkExpr(parsed.expr, (node) => {
      if (node.type !== "binary") return
      // Місце: добуток цілком або нульовий дільник.
      const refused =
        node.op === "*" && !isNumber(node.left) && !isNumber(node.right)
          ? node
          : node.op === "/" && isLiteralZero(node.right)
            ? node.right
            : undefined
      if (refused !== undefined) {
        found.push(
          diagnostic("report.formula-operation", file, pointer, {
            offset: refused.start,
          })
        )
      }
    })
    const measure = report.measures[Number(pointer.split("/")[2])]!
    if (
      "formula" in measure &&
      measure.scale === undefined &&
      divides(measure.formula)
    ) {
      found.push(diagnostic("report.formula-scale", file, pointer))
    }
    return found
  })
}

/** Складники кожного показника за id: порожньо в агрегата. */
function componentsOf(report: Report, targets: Targets) {
  return new Map(
    report.measures.map((measure, i) => [
      measure.id!,
      targets(`/measures/${i}/formula`, "report.formulaMeasure"),
    ])
  )
}

/** Ім'я стандартного поля зайняте: у варіанті воно називає його, а не своє. */
function standardNameDiagnostics(file: string, report: Report): Diagnostic[] {
  return (["fields", "measures"] as const).flatMap((collection) =>
    report[collection].flatMap(({ name }, i) =>
      reportStandardFieldNamed(name) !== undefined
        ? [
            diagnostic(
              "report.name-reserved",
              file,
              `/${collection}/${i}/name`,
              { name, standard: REPORT_STANDARD_FIELDS.join(", ") }
            ),
          ]
        : []
    )
  )
}

const REFUSAL_CODES: Record<ReportRefusalReason, Diagnostic["code"]> = {
  "report-recorder-unavailable": "report.recorder-unavailable",
  "report-recorder-balance": "report.recorder-balance",
  "report-blocks-balance": "report.blocks-balance",
  "report-filter-mixed": "report.filter-mixed",
  "report-columns-measure": "report.columns-measure",
}

/** Чого звіт не дасть за налаштуваннями вірної форми: та сама відмова, що в запиті. */
function refusedDiagnostics(
  file: string,
  report: Report,
  components: ReadonlyMap<string, readonly string[]>,
  available: boolean
): Diagnostic[] {
  const byName = new Map(report.measures.map((m) => [m.name, m]))
  const names = new Map(report.measures.map((m) => [m.id!, m.name]))
  return report.variants.flatMap((variant, v) => {
    return refusedReportSettings(variant, reportStandardFieldNamed, available, {
      isMeasure: (name) => byName.has(name),
      componentsOf: (name) =>
        (components.get(byName.get(name)?.id ?? "") ?? []).map((id) =>
          names.get(id)!
        ),
      valueOf: (name) => {
        const measure = byName.get(name)
        return measure === undefined || "formula" in measure
          ? undefined
          : measure.value
      },
    }).map(({ path, refusal }) =>
      diagnostic(
        REFUSAL_CODES[refusal],
        file,
        toPointer(["variants", v, ...path])
      )
    )
  })
}

function measureDiagnostics(
  file: string,
  report: Report,
  components: ReadonlyMap<string, readonly string[]>
): Diagnostic[] {
  return report.measures.flatMap((measure, i) => {
    const found: Diagnostic[] = []
    if (EXPRESSION_WORDS.has(measure.name.toLowerCase())) {
      found.push(
        diagnostic("report.name-reserved", file, `/measures/${i}/name`, {
          name: measure.name,
          words: [...EXPRESSION_WORDS].join(", "),
        })
      )
    }
    const closure = measureClosure(
      components.get(measure.id!)!,
      (id) => components.get(id) ?? []
    )
    if (closure.has(measure.id!)) {
      found.push(
        diagnostic("report.formula-cycle", file, `/measures/${i}/formula`, {
          name: measure.name,
        })
      )
    }
    return found
  })
}

/**
 * Похідний без `scale` бере найбільший масштаб складників, тож складник без
 * оголошеного масштабу не дає йому жодного. Складник зі своїм `scale` масштаб
 * має, і глибше нього не йдуть. Формула з діленням має власну відмову.
 */
function componentScaleDiagnostics(
  file: string,
  report: Report,
  targets: Targets,
  components: ReadonlyMap<string, readonly string[]>,
  register: RuntimeRegister
): Diagnostic[] {
  const scaled = new Set(
    report.measures.flatMap((m) =>
      "formula" in m && m.scale !== undefined ? [m.id!] : []
    )
  )
  const unscaled = report.measures.filter((measure, i) => {
    if ("formula" in measure) return false
    const [resource] = targets(`/measures/${i}/resource`, "report.resource")
    const field = register.fields.find((f) => f.id === resource)!
    // `numeric(p)` без масштабу для Postgres — `numeric(p, 0)`.
    return field.type === "Numeric" && field.precision === undefined
  })
  return report.measures.flatMap((measure, i) => {
    if (!("formula" in measure) || scaled.has(measure.id!)) return []
    if (divides(measure.formula)) return []
    const closure = measureClosure([measure.id!], (id) =>
      scaled.has(id) ? [] : (components.get(id) ?? [])
    )
    const component = unscaled.find((m) => closure.has(m.id!))
    return component === undefined
      ? []
      : [
          diagnostic("report.formula-scale", file, `/measures/${i}/formula`, {
            component: component.name,
          }),
        ]
  })
}

/** Різних полів, які рахує код, варіант називає не більше за запит. */
function computedLimitDiagnostics(file: string, report: Report): Diagnostic[] {
  const computed = new Set(
    report.fields.flatMap((field) => (field.computed ? [field.name] : []))
  )
  return report.variants.flatMap((variant, v) =>
    reportComputedBeyond(variant, (name) => computed.has(name)).map(
      ({ path, ref }) =>
        diagnostic(
          "report.computed-fields",
          file,
          toPointer(["variants", v, ...(path as (string | number)[])]),
          { name: ref }
        )
    )
  )
}

/** Межа різних агрегатів варіанта разом зі складниками формул (§5.3). */
function aggregateLimitDiagnostics(
  file: string,
  report: Report,
  targets: Targets,
  components: ReadonlyMap<string, readonly string[]>
): Diagnostic[] {
  const byId = new Map(report.measures.map((m) => [m.id!, m]))
  const byName = new Map(report.measures.map((m) => [m.name, m.id!]))
  return report.variants.flatMap((variant, v) => {
    // Частину рахують власні оператори, тож межа — на частину; частини зі
    // спільними показниками мають одну відмову.
    const beyond = new Set<string>()
    variant.parts.forEach((_, p) => {
      const place = reportPlace(variant, p)
      const list = toPointer(["variants", v, ...place.at.measures])
      const named = [
        ...place.measures.flatMap((_, i) =>
          targets(`${list}/${i}`, "report.variantMeasure")
        ),
        // Порядок і відбір за показником поза `measures` теж вимагають його
        // агрегата.
        ...reportActingMeasures(variant, p, (name) => byName.has(name)).map(
          (name) => byName.get(name)!
        ),
      ]
      const within = withinAggregateLimit(
        named,
        (id) => components.get(id) ?? [],
        (id) => {
          const measure = byId.get(id)
          return measure === undefined || "formula" in measure
            ? undefined
            : [measure.source, measure.resource, measure.value]
        }
      )
      if (!within) beyond.add(list)
    })
    return [...beyond].map((list) =>
      diagnostic("report.limits", file, list, { field: "aggregates" })
    )
  })
}

/**
 * Ключ поля — усе, що визначає, за чим воно групує; назви й описи не входять.
 * Р8 додає сюди одиницю періоду.
 */
export function reportFieldKey(field: {
  from: NonNullable<ReportField["from"]>
}): string {
  // Порядок джерел у `from` — справа автора, не зміст ключа.
  return JSON.stringify(
    Object.entries(field.from).sort(([a], [b]) => (a < b ? -1 : 1))
  )
}

/** Два поля з одним ключем дали б одну колонку групування двічі. */
function duplicateFieldDiagnostics(file: string, report: Report): Diagnostic[] {
  const first = new Map<string, string>()
  return report.fields.flatMap((field, i) => {
    // Два поля з коду над одним об'єктом рахують різне: клас і менеджера.
    if (field.from === undefined) return []
    const key = reportFieldKey({ from: field.from })
    const earlier = first.get(key)
    if (earlier === undefined) {
      first.set(key, field.name)
      return []
    }
    return [
      diagnostic("report.duplicate", file, `/fields/${i}/from`, {
        name: field.name,
        first: earlier,
      }),
    ]
  })
}

/**
 * `replaces` у межах файлу: замінене ніде у звіті не живе, і місце одного
 * старого `id` бере один елемент — інакше варіант не знав би, куди перейти.
 */
function replacesDiagnostics(file: string, report: Report): Diagnostic[] {
  const live = new Map(
    [
      ...report.sources,
      ...report.fields,
      ...report.measures,
      ...report.variants,
    ].map(({ id, name }) => [id!, name])
  )
  const first = new Map<string, string>()
  return (["fields", "measures"] as const).flatMap((collection) =>
    report[collection].flatMap(({ name, replaces = [] }, i) =>
      replaces.flatMap((id, n) => {
        const refused = (params: { reason: string; name: string }) => [
          diagnostic(
            "report.replaces",
            file,
            `/${collection}/${i}/replaces/${n}`,
            { id, ...params }
          ),
        ]
        const alive = live.get(id)
        if (alive !== undefined) return refused({ reason: "live", name: alive })
        const earlier = first.get(id)
        if (earlier !== undefined) {
          return refused({ reason: "repeated", name: earlier })
        }
        first.set(id, name)
        return []
      })
    )
  )
}

/**
 * Поля звіту над регістром-джерелом і відбори варіантів над цими полями: лист
 * називає поле, а судить його опис виміру, носія скоупу чи реквізиту цілі.
 */
function fieldDiagnostics(
  object: SourceObject,
  report: Report,
  targets: Targets,
  register: RuntimeRegister,
  objects: readonly RuntimeObject[],
  outsideOf: (attribute: RuntimeAttribute) => string | undefined,
  valueOf: ReturnType<typeof computedAttributes>,
  scope: CompiledScopeKind | undefined,
  collator: FilterCollator
): Diagnostic[] {
  const found: Diagnostic[] = []
  const described = new Map<string, FieldDescriptor>()
  const describe = (
    name: string,
    attribute: RuntimeAttribute,
    pointer: string,
    isComputed = false
  ) => {
    described.set(name, { type: attribute.type, attribute })
    // Значення з коду колонки не має, тож у відмові його зве саме поле.
    const label = isComputed ? name : attribute.name
    // Реквізит без межі вже лежить у таблиці, а межу коду називає автор.
    const isUnbounded = isComputed && attribute.type === "Text"
    if (!attributeGroupable(attribute) || isUnbounded) {
      found.push(
        diagnostic("report.field-type", object.file, pointer, {
          name: label,
          type:
            attribute.array === true ? `${attribute.type}[]` : attribute.type,
          ...(attribute.load === "lazy" ? { lazy: "true" } : {}),
          ...(isUnbounded ? { unbounded: "true" } : {}),
        })
      )
      return
    }
    // Ключ групи несе вид цілі й назву рядка, а їх дає лише каталог.
    const outside = outsideOf(attribute)
    if (outside !== undefined)
      found.push(
        diagnostic("report.field-unknown", object.file, pointer, {
          name: label,
          outside,
        })
      )
  }
  const columnAt = (pointer: string, name: string): RuntimeAttribute => {
    const [target] = targets(pointer, "report.dimension")
    // Вимір каталог називає id, носій скоупу — видом скоупу.
    const attribute =
      target === scope?.id
        ? register.movements!.columns.find((c) => c.name === scope?.name)
        : register.fields.find((f) => f.id === target)
    if (attribute === undefined)
      throw new Error(`internal: no field ${name} in ${register.name}`)
    return attribute
  }
  /** Крок далі за реквізитом, що не веде до одного об'єкта. */
  const refuseStep = (
    pointer: string,
    name: string,
    { pair }: RuntimeAttribute
  ) =>
    void found.push(
      diagnostic("report.path-length", object.file, pointer, {
        name,
        reason: pair === undefined ? "value" : "pair",
      })
    )
  /** Реквізит в кінці шляху; `undefined` — шлях обірвався, причину названо. */
  const lastOf = (
    own: string,
    path: readonly string[]
  ): RuntimeAttribute | undefined => {
    let last = columnAt(`${own}/0`, path[0]!)
    for (const [i, name] of path.entries()) {
      if (i === 0) continue
      if (last.ref === undefined) {
        refuseStep(`${own}/${i - 1}`, path[i - 1]!, last)
        return
      }
      // Без функцій прав каталог порожній, і звіту в ньому немає.
      if (objects.length === 0) return
      const step = `${own}/${i}`
      const { object: target } = last.ref
      if (!objects.some(({ id }) => id === target)) {
        found.push(
          diagnostic("report.field-unknown", object.file, step, {
            name,
            target: path[i - 1]!,
          })
        )
        return
      }
      const [element] = targets(step, "report.targetAttribute")
      const through = throughOf(objects, last, element!)
      if (through === undefined) {
        // Ключ і версія — елементи моделі, а не реквізити рядка.
        found.push(
          diagnostic("report.field-type", object.file, step, {
            name,
            type: "Key",
          })
        )
        return
      }
      last = through.attribute
    }
    return last
  }
  const source = report.sources[0]!.name
  report.fields.forEach((field, i) => {
    if (field.computed !== undefined) {
      const { of, type } = field.computed
      const at = `/fields/${i}/computed`
      const last = lastOf(`${at}/of`, of)
      if (last !== undefined) {
        const end = `${at}/of/${of.length - 1}`
        const outside = outsideOf(last)
        if (last.ref === undefined) refuseStep(end, of.at(-1)!, last)
        else if (outside !== undefined)
          found.push(
            diagnostic("report.field-unknown", object.file, end, {
              name: of.at(-1)!,
              outside,
            })
          )
      }
      describe(field.name, valueOf(field.id!, type), `${at}/type`, true)
      return
    }
    const at = `/fields/${i}/from`
    const { from = {} } = field
    // Імена джерел дає автор: `toString` без власного ключа взяв би прототип.
    if (!Object.hasOwn(from, source)) {
      found.push(
        diagnostic("report.field-unknown", object.file, at, { source })
      )
      return
    }
    const own = toPointer(["fields", i, "from", source])
    const path = from[source]!
    if (!Array.isArray(path))
      return describe(field.name, columnAt(own, path), own)
    const last = lastOf(own, path)
    if (last !== undefined)
      describe(field.name, last, `${own}/${path.length - 1}`)
  })
  // Без опису кожного поля лист нема чим судити: відмова на полі вже є.
  if (described.size !== report.fields.length) return found
  // Стандартні поля — тими самими колонками, що й у запиті.
  const columns = reportStandardColumns(register)
  const standard = REPORT_STANDARD_FIELDS.map(
    (name): [string, FieldDescriptor] => [
      name,
      { type: columns[name].type, attribute: columns[name] },
    ]
  )
  // Клітинка показника — десяткове число, з чого б він не рахувався.
  const members = new Map([
    ...described,
    ...standard,
    ...report.measures.map(({ name }): [string, FieldDescriptor] => [
      name,
      { type: "Numeric", attribute: reportCellAttribute(name) },
    ]),
  ])
  report.variants.forEach((variant, v) => {
    const leaves = [
      ...reportWritten(variant).flatMap(({ at, filters = [], format = [] }) => [
        ...filters.flatMap(({ where }, i) =>
          conditionLeaves(
            where,
            toPointer(["variants", v, ...at, "filters", i, "where"])
          )
        ),
        ...format.map(({ when }, i) => ({
          leaf: when,
          pointer: toPointer(["variants", v, ...at, "format", i, "when"]),
        })),
      ]),
    ]
    for (const { leaf, pointer } of leaves) {
      found.push(...conditionProblems(object, members, collator, leaf, pointer))
    }
  })
  return found
}

function reportOf(
  model: CompiledModel,
  object: SourceObject,
  references: FileReferences,
  registers: ReadonlyMap<string, RuntimeRegister>,
  objects: readonly RuntimeObject[],
  collator: FilterCollator,
  inCatalog: (ref: MetadataRef) => boolean
): Diagnostic[] {
  const report = object.data as Report
  const { file } = object
  const targets = targetsOf(references)
  const components = componentsOf(report, targets)
  const found = [
    ...formulaDiagnostics(file, report),
    ...measureDiagnostics(file, report, components),
    ...standardNameDiagnostics(file, report),
    ...aggregateLimitDiagnostics(file, report, targets, components),
    ...computedLimitDiagnostics(file, report),
    ...duplicateFieldDiagnostics(file, report),
    ...replacesDiagnostics(file, report),
  ]

  const [sourceId] = targets("/sources/0/object", "report.source")
  const source = model.objects.find((o) => o.id === sourceId)!
  const values = measureValuesOf(model, source.id)
  if (values === undefined) {
    found.push(
      diagnostic("report.source-kind", file, "/sources/0/object", {
        kind: source.kind,
        name: source.name,
      })
    )
    return found
  }
  const scopeKind = (id: string) => model.scopeKinds.find((k) => k.id === id)!
  if (
    object.scopeKindId !== undefined &&
    source.scopeKindId !== undefined &&
    object.scopeKindId !== source.scopeKindId
  ) {
    found.push(
      diagnostic("report.source-scope", file, "/sources/0/object", {
        name: source.name,
        scope: scopeKind(object.scopeKindId).name,
        sourceScope: scopeKind(source.scopeKindId).name,
      })
    )
  }
  report.measures.forEach((measure, i) => {
    if ("formula" in measure || values.includes(measure.value)) return
    found.push(
      diagnostic("report.measure-value", file, `/measures/${i}/value`, {
        name: source.name,
        value: measure.value,
        values: values.join(", "),
      })
    )
  })
  const register = registers.get(source.id)
  if (register === undefined) {
    throw new Error(`internal: no description of register ${source.name}`)
  }
  // Без функцій прав каталог порожній, і звіту в ньому немає: казати там, що
  // бракує саме документа, було б неправдою.
  const available =
    !hasRightsFunctions(model.contracts) ||
    reportRecorderAvailable(reportStandardColumns(register).recorder, inCatalog)
  found.push(
    ...refusedDiagnostics(file, report, components, available),
    ...componentScaleDiagnostics(file, report, targets, components, register),
    ...fieldDiagnostics(
      object,
      report,
      targets,
      register,
      objects,
      outsideCatalog(model, objects),
      computedAttributes(model),
      source.scopeKindId === undefined
        ? undefined
        : scopeKind(source.scopeKindId),
      collator
    )
  )
  return found
}

/**
 * Ціль посилання, якої немає в каталозі рантайму: прийнята таблиця. Без функцій
 * прав каталог порожній, і звіту в ньому немає.
 */
const outsideCatalog =
  (model: CompiledModel, objects: readonly RuntimeObject[]) =>
  ({ ref, pair }: RuntimeAttribute): string | undefined => {
    if (objects.length === 0) return undefined
    const target =
      ref !== undefined && !objects.some(({ id }) => id === ref.object)
        ? model.objects.find(({ id }) => id === ref.object)
        : pair?.targets.find(
            ({ object: { kind, name } }) =>
              !objects.some((o) => o.kind === kind && o.name === name)
          )?.object
    return target && `${target.kind} ${target.name}`
  }

/** Діагностики оголошень звітів. */
export function reportDiagnostics(
  model: CompiledModel,
  { sortLanguage, objects }: Pick<RuntimeCatalog, "sortLanguage" | "objects">
): Diagnostic[] {
  const reports = model.objects.filter(
    (object) => KIND_REGISTRY[object.kind].report === true
  )
  if (reports.length === 0) return []
  const registers = new Map(registerDescriptions(model).map((r) => [r.id, r]))
  const references = referencesByFile(model)
  const collator = filterCollator(sortLanguage)
  const inCatalog = inCatalogOf(model)
  return reports.flatMap((object) =>
    reportOf(
      model,
      object,
      references.get(object.file) ?? new Map(),
      registers,
      objects,
      collator,
      inCatalog
    )
  )
}
