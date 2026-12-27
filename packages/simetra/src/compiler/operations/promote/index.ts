import {
  KIND_REGISTRY,
  postsMovements,
  SQL_DEBT_FILE,
  standardLogicalName,
  isObjectOrigin,
  type MetadataRef,
  type PhysicalTable,
} from "simetra/model"
import {
  physicalNames,
  type CompiledModel,
  type SourceObject,
} from "../../compile"
import {
  compareStrings,
  diagnostic,
  sortDiagnostics,
  toPointer,
  type Diagnostic,
} from "../../diagnostics"
import { OBJECT_CODE_SUFFIXES } from "../../companion-files"
import { withRanges } from "../../locate"
import { loadSqlParser, type SqlParser } from "../../sql/parse"
import { loadPlpgsqlParser } from "../../sql/plpgsql"
import { applyChanges } from "../changes"
import {
  completeFiles,
  narrowAndCompile,
  sqlDebtText,
  type CompletionOptions,
} from "../fix"
import type { PromoteInput } from "../inputs"
import { compileInput, refused, refuseSuppliedId } from "../refuse"
import { objectFiles } from "../target"
import { resolveNumbering } from "../../numerators"
import type { OperationResult } from "../types"
import { cascadeReferences, type PromotedReferences } from "./cascade"
import { fillStepKind, fillTargetKey, modelFunctions } from "./fill"
import {
  debtWritesProblems,
  providerUserProblems,
  writePathProblems,
} from "./gates"
import { kindFile, type PromotedSection } from "./kind-file"
import {
  missingFills,
  placeColumns,
  structuralSubjects,
  type ConversionSubject,
  type PromotedTable,
  type PromotionTarget,
} from "./mapping"
import { propertyRefusals } from "./property"
import {
  derivePromotionFacts,
  promotionRecord,
  unitMapping,
  type PlannedStep,
  type PlannedTarget,
  type PromoteResult,
} from "./record"
import {
  callerChanges,
  declarationTexts,
  labelConsumers,
  planUnits,
  renameMap,
  rewriteCandidates,
  rewrittenIdentity,
  sqlFileTexts,
  type FileUnit,
  type UnitPlan,
} from "./sql"

const codeSuffixOf = (file: string): string | undefined =>
  OBJECT_CODE_SUFFIXES.find((suffix) => file.endsWith(suffix))

/**
 * Відмова, якщо частина входу, з якої народжуються нові елементи, несе `id`
 * (як у `create`/`add`). Ключі мапінгу — імена колонок, тож перевіряються
 * лише тіла елементів і дані виду, а не весь вхід: колонка `id` не є id.
 */
function suppliedId(
  files: ReadonlyMap<string, string>,
  input: PromoteInput
): OperationResult | undefined {
  const bodies: [unknown, string[]][] = [[input.into.data, ["into", "data"]]]
  const columns = (mappings: PromoteInput["columns"], at: string[]) => {
    for (const [name, mapping] of Object.entries(mappings)) {
      if (mapping.to === "attribute") {
        bodies.push([mapping.element, [...at, name, "element"]])
      }
    }
  }
  columns(input.columns, ["columns"])
  input.tabularSections.forEach((section, i) => {
    const at = ["tabularSections", String(i)]
    bodies.push([section.data, [...at, "data"]])
    columns(section.columns, [...at, "columns"])
  })
  for (const [value, root] of bodies) {
    const found = refuseSuppliedId(files, value, root)
    if (found !== undefined) return found
  }
  return undefined
}

/** Вид описує прийняту таблицю: її промотують. */
const isAdoptedTable = (object: SourceObject) =>
  KIND_REGISTRY[object.kind].declared &&
  KIND_REGISTRY[object.kind].materializes === "table"

/** Таблиця прийнятого об'єкта у знімку моделі до промоції. */
const adoptedTable = (model: CompiledModel, object: SourceObject) =>
  model.physical.tables.find(
    ({ origin }) =>
      isObjectOrigin(origin) &&
      origin.objectId === object.id &&
      origin.part === undefined
  )

/**
 * Гейти одиниці (спека промоції §11), до будь-яких змін: ціль, яку
 * промоція вміє, — за фактами реєстру й даними виду, а не за його ім'ям.
 */
function unitGates(
  files: ReadonlyMap<string, string>,
  input: PromoteInput,
  object: SourceObject,
  data: unknown
): Diagnostic[] {
  const { kind, name } = input.into
  const def = KIND_REGISTRY[kind]
  const problems: Diagnostic[] = []
  const unsupported = (detail: string) =>
    problems.push(
      diagnostic("promote.unit-unsupported", "", "", { kind, name, detail })
    )
  // Документ, що пише рухи, промотується разом зі своїми регістрами (Пр15).
  const document = data as { posting?: unknown; registerMovements?: unknown[] }
  if (
    postsMovements(kind, data) &&
    (document.posting !== undefined ||
      (document.registerMovements ?? []).length > 0)
  ) {
    unsupported("it writes register movements")
  }
  // Рухи регістра, що їх пише реєстратор, — частина групи документа (Пр15).
  if (def.registerKeys?.(data).movementsPrimaryKey === "recorder") {
    unsupported("its records are written by a recorder")
  }
  // Рядки прийнятої таблиці стали б членствами чи призначеннями, яких правило
  // запису службових користувачів ніколи не судило
  // (`docs/architecture/rights-administration.md` «Розгортання: перевірки
  // плану»).
  if (
    (data as { membership?: unknown }).membership !== undefined ||
    def.rightsSystem?.(data) === "roleAssignments"
  ) {
    unsupported(
      "its existing rows would become memberships or role assignments that the service-user write rule never judged; promotion into a membership or role-assignments catalog is not supported yet"
    )
  }
  if (
    input.tabularSections.length > 0 &&
    def.tabularSectionColumns === undefined
  ) {
    unsupported("the kind has no tabular sections")
  }
  return problems
}

/** Таблиця одиниці з тим, у що вона стає. */
interface UnitTable {
  promoted: PromotedTable
  target: PromotionTarget
  /** Вхід ТЧ і її індекс у `tabularSections`; немає — основна таблиця. */
  section?: { index: number; input: PromoteInput["tabularSections"][number] }
  /** Дані елемента з входу: `into.data` чи `data` ТЧ — реквізити поза колонками. */
  data?: Record<string, unknown>
}

/**
 * Кроки `fill` (спека промоції §4): таблиця, ціль і вираз кожного кроку. Вид
 * кроку виводиться з того, що читає вираз; порушення форми —
 * `promote.expression-invalid`.
 */
function planSteps(
  model: CompiledModel,
  input: PromoteInput,
  tables: readonly UnitTable[],
  parse: SqlParser
): { steps: PlannedStep[]; problems: Diagnostic[] } {
  const steps: PlannedStep[] = []
  const problems: Diagnostic[] = []
  if (input.fill.length === 0) return { steps, problems }
  const functions = modelFunctions(model)
  const unknown = (path: (string | number)[], detail: string) =>
    problems.push(
      diagnostic("promote.mapping-unknown", "", "", {
        at: toPointer(["fill", ...path.map(String)]),
        detail,
      })
    )
  const taken = new Set<string>()
  for (const [i, step] of input.fill.entries()) {
    const table = tables.find((t) => t.section?.input.table === step.table)
    if (table === undefined) {
      unknown(
        [i, "table"],
        `${step.table} is not a tabular section table of the unit`
      )
      continue
    }
    const { promoted } = table
    const key = `${step.table ?? ""} ${fillTargetKey(step.target)}`
    if (taken.has(key)) {
      unknown(
        [i, "target"],
        `${step.target.name} is already filled by another step`
      )
      continue
    }
    taken.add(key)
    const target = plannedTarget(table, step.target)
    // Ключ — ідентичність рядка: його не обчислюють, а переносять колонкою.
    if (
      target !== undefined &&
      ("placed" in target
        ? target.placed.fate.to === "standard" &&
          target.placed.fate.def.primaryKey === true
        : "standard" in target && target.standard.primaryKey === true)
    ) {
      unknown(
        [i, "target", "name"],
        `${step.target.name} is the key of the row: it carries the row's identity, and a step cannot compute it`
      )
      continue
    }
    if (target === undefined) {
      unknown(
        [i, "target", "name"],
        `${promoted.object.name} becomes no ${step.target.to} ${step.target.name} that a step can fill`
      )
      continue
    }
    const physical = adoptedTable(model, promoted.object)
    if (physical === undefined) {
      throw new Error(`adopted table ${promoted.object.name} has no table`)
    }
    const columnName = (id: string | undefined) =>
      physical.columns.find((c) => c.origin.elementId === id)?.name
    const mapped = new Map<string, string | undefined>()
    const retired = new Set<string>()
    for (const { column, fate } of promoted.columns) {
      const name = columnName(column.id)
      if (fate.to === "standard") {
        mapped.set(`standard ${fate.def.logicalName}`, name)
      }
      if (fate.to === "attribute") {
        mapped.set(`attribute ${String(fate.element.name)}`, name)
      }
      if (fate.to === "retire" && name !== undefined) retired.add(name)
    }
    const keyColumns = physical.primaryKey?.columns ?? []
    const shape = {
      schema: physical.schema,
      name: physical.name,
      ...(keyColumns.length === 1 ? { key: keyColumns[0] } : {}),
      columns: physical.columns.map((c) => c.name),
    }
    const targetKey = fillTargetKey(step.target)
    const kind = fillStepKind(
      step.expression,
      mapped.has(targetKey) ? { source: mapped.get(targetKey) } : undefined,
      retired,
      parse,
      shape,
      functions
    )
    if ("reason" in kind) {
      problems.push(
        diagnostic("promote.expression-invalid", "", "", {
          at: toPointer(["fill", String(i), "expression"]),
          expression: step.expression,
          reason: kind.reason,
        })
      )
      continue
    }
    steps.push({
      promoted,
      ...(table.section === undefined ? {} : { section: promoted.object.id }),
      target,
      expression: step.expression,
      kind: kind.kind,
      schema: physical.schema,
      table: physical.name,
      key: shape.key!,
    })
  }
  return { steps, problems }
}

/**
 * Колонка, яку заповнює крок: змаплена з колонки, стандартна колонка виду
 * (не пара й не генерована) чи реквізит, що його задає вхід. Інша ціль —
 * нічого, що крок міг би заповнити.
 */
function plannedTarget(
  table: UnitTable,
  target: PromoteInput["fill"][number]["target"]
): PlannedTarget | undefined {
  const placed = table.promoted.columns.find(({ fate }) =>
    target.to === "standard"
      ? fate.to === "standard" && fate.def.logicalName === target.name
      : fate.to === "attribute" && fate.element.name === target.name
  )
  if (placed !== undefined) return { placed }
  if (target.to === "standard") {
    const standard = table.target.standard.find(
      (s) => s.logicalName === target.name && s.polymorphic === undefined
    )
    return standard === undefined ? undefined : { standard }
  }
  const declared = table.target.collections.some((collection) => {
    const items = table.data?.[collection]
    return (
      Array.isArray(items) &&
      items.some((e) => (e as { name?: unknown }).name === target.name)
    )
  })
  return declared ? { attribute: target.name } : undefined
}

/** Результат, який обгортка запише: чистий або прийнятий у режимі `repair`. */
const accepts = (result: OperationResult) =>
  result.ok || result.written === true

/**
 * Промоція прийнятої таблиці у вид 1С (спека промоції §4, §7.1): чисто
 * файлова мутація. Файл виду заміняє файли `CustomTable` основної таблиці й
 * таблиць ТЧ з перенесеними id і канонічними фізичними іменами, посилання з
 * інших файлів переходять на вид, а запис промоції несе все, що П3 має знати
 * про старий стан. Як і інші мутації: повний вхід або відмова, компіляція
 * перед записом, усе або нічого.
 */
export async function promoteObject(
  files: ReadonlyMap<string, string>,
  input: PromoteInput,
  o: CompletionOptions
): Promise<PromoteResult> {
  // 1. Вхід і модель. Режим `repair` — як у `create`: помилка класу ремонту в
  // сусідньому об'єкті файловій мутації не заважає. План таку теку не приймає.
  const supplied = suppliedId(files, input)
  if (supplied !== undefined) return supplied
  const clean = await compileInput(files, { repair: true })
  if (!clean.ok) return clean.result
  const { model } = clean
  const style = model.project.naming.attributeCase

  // 2. Ціль — прийнята таблиця; ім'я нового об'єкта вільне.
  const adopted = (name: string) =>
    model.objects.find((x) => isAdoptedTable(x) && x.name === name)
  const object = adopted(input.target.name)
  if (object === undefined) {
    return refused(files, [
      diagnostic("operation.target-not-found", "", "", {
        target: `CustomTable ${input.target.name}`,
        name: input.target.name,
      }),
    ])
  }
  const { into } = input
  const def = KIND_REGISTRY[into.kind]
  const dir = `${def.dir}/${into.name}/`
  const path = `${dir}${into.name}.meta.json`
  const existing = model.objects.find(
    (x) => x.kind === into.kind && x.name === into.name
  )
  if (
    existing !== undefined ||
    [...files.keys()].some((file) => file.startsWith(dir))
  ) {
    return refused(files, [
      diagnostic("operation.object-exists", existing?.file ?? path, "", {
        kind: into.kind,
        name: into.name,
      }),
    ])
  }

  // Склад стандартних колонок залежить від налаштувань виду, тож вони
  // розбираються до розміщення колонок.
  const settings = def.schema.safeParse({
    ...into.data,
    kind: into.kind,
    name: into.name,
  })
  if (!settings.success) {
    return refused(
      files,
      settings.error.issues.map((issue) =>
        diagnostic("promote.mapping-unknown", "", "", {
          at: toPointer(["into", "data", ...issue.path]),
          detail: issue.message,
        })
      )
    )
  }
  const gates = unitGates(files, input, object, settings.data)
  if (gates.length > 0) return refused(files, gates)
  // Тип колонки номера чи коду задає ефективний нумератор: спільний — об'єкт
  // `Numerator` моделі, якого назвала чернетка (ще не резолвлена за id).
  const sharedName = (settings.data as { numerator?: { name: string } })
    .numerator?.name
  const promotedNumbering = resolveNumbering(
    into.kind,
    settings.data,
    "",
    model.objects.find(
      (x) =>
        x.name === sharedName &&
        KIND_REGISTRY[x.kind].numeratorSettings !== undefined
    )
  )
  const target: PromotionTarget = {
    kind: into.kind,
    name: into.name,
    data: settings.data,
    standard: def.standardColumns(settings.data, promotedNumbering),
    collections: def.columnFields,
  }

  // 3. Повнота й гейти: розміщення колонок, ТЧ, SQL-одиниці, шлях запису й
  // користувачі провайдера — усе у файлах, до будь-яких змін.
  const problems: Diagnostic[] = []
  const placement = placeColumns(
    model,
    object,
    input.columns,
    ["columns"],
    target,
    input.conversions
  )
  problems.push(...placement.problems)
  const main: PromotedTable = placement.table
  const tables: UnitTable[] = [{ promoted: main, target, data: into.data }]
  const sections = unitSections(files, model, input, object, target, problems)
  for (const { index, section, sectionObject, sectionTarget } of sections) {
    const placed = placeColumns(
      model,
      sectionObject,
      section.columns,
      ["tabularSections", String(index), "columns"],
      sectionTarget,
      input.conversions
    )
    problems.push(...placed.problems)
    tables.push({
      promoted: placed.table,
      target: sectionTarget,
      section: { index, input: section },
      data: section.data,
    })
  }

  const parse = await loadSqlParser()
  const plpgsql = await loadPlpgsqlParser()
  const unitTables = tables.map((t) => {
    const physical = adoptedTable(model, t.promoted.object)
    if (physical === undefined) {
      throw new Error(`adopted table ${t.promoted.object.name} has no table`)
    }
    return {
      objectId: t.promoted.object.id,
      schema: physical.schema,
      name: physical.name,
      physical,
    }
  })
  problems.push(...writePathProblems(model, unitTables, parse, plpgsql))
  problems.push(...debtWritesProblems(model, unitTables, parse, plpgsql))
  problems.push(
    ...providerUserProblems(
      model,
      tables.map((t) => t.promoted)
    )
  )
  const sql = planUnits(model, input, unitTables, {
    parse,
    plpgsql,
    kindModule: `${dir}${into.name}.sql`,
  })
  problems.push(...sql.problems)
  const structural = tables.map((t, i) =>
    structuralSubjects(
      t.promoted,
      unitTables[i]!.physical,
      t.section === undefined ? into.data?.description : null,
      model.project.defaultLocale
    )
  )
  const subjects: (ConversionSubject & { line?: number })[] = [
    ...structural.flatMap((s) => s.subjects),
    ...sql.subjects,
  ]
  problems.push(...structural.flatMap((s) => s.problems))
  // Клас предмета, який `promote` записує сам, вхід не обирає: такий ключ у
  // `conversions` — невідомий (спека промоції §8)
  const chosen = subjects.filter((s) => s.implied === undefined)
  for (const s of chosen) {
    const given = input.conversions[s.subject]
    if (given === undefined) {
      if (s.required) {
        problems.push(
          diagnostic("promote.unclassified", s.file, s.pointer, {
            subject: s.subject,
            ...(s.line === undefined ? {} : { line: s.line }),
          })
        )
      }
    } else if (s.allowed !== undefined && !s.allowed.includes(given)) {
      problems.push(
        diagnostic("promote.unclassified", s.file, s.pointer, {
          subject: s.subject,
          class: given,
          allowed: s.allowed.join(", "),
        })
      )
    }
  }
  const known = new Set(chosen.map((s) => s.subject))
  const implied = new Map(
    subjects.flatMap((s) =>
      s.implied === undefined ? [] : [[s.subject, s.implied] as const]
    )
  )
  for (const key of Object.keys(input.conversions)) {
    if (known.has(key)) continue
    const at = toPointer(["conversions", key])
    const own = implied.get(key)
    // Ключ предмета, клас якого `promote` записує сам, щось називає: окремий
    // текст каже прибрати ключ, а не шукати неіснуючу SQL-одиницю (спека промоції §8)
    problems.push(
      diagnostic(
        "promote.mapping-unknown",
        "",
        "",
        own === undefined
          ? {
              at,
              detail:
                "it names no SQL unit or structural element of the promoted tables",
            }
          : { at, reason: "implied", class: own }
      )
    )
  }
  for (const t of tables) {
    problems.push(
      ...missingFills(
        t.promoted,
        t.target,
        input.fill,
        t.section?.input.table,
        t.data
      )
    )
  }
  const planned = planSteps(model, input, tables, parse)
  problems.push(...planned.problems)

  // 4. Файл виду.
  const becomes: MetadataRef = { kind: into.kind, name: into.name }
  const promotedSections: PromotedSection[] = tables.flatMap((t) =>
    t.section === undefined
      ? []
      : [
          {
            name: t.section.input.name,
            ...(t.section.input.data === undefined
              ? {}
              : { data: t.section.input.data }),
            promoted: t.promoted,
            target: t.target,
          },
        ]
  )
  const built = kindFile(
    {
      model,
      into,
      target,
      unit: new Map([[object.name, becomes]]),
      sections: new Set(promotedSections.map((s) => s.promoted.object.name)),
    },
    main,
    promotedSections
  )
  problems.push(...built.problems)

  // 6. Каскад посилань з інших файлів.
  const references: PromotedReferences[] = tables.map((t) => ({
    objectId: t.promoted.object.id,
    table: t.promoted.object.name,
    // ТЧ не є об'єктом: посилання ззовні на її таблицю — відмова.
    becomes: t.section === undefined ? becomes : undefined,
    columns: new Map(
      t.promoted.columns.map(({ column, fate }) => [
        column.id!,
        {
          name: column.name,
          becomes:
            fate.to === "standard"
              ? standardLogicalName(fate.def, style)
              : fate.to === "attribute"
                ? String(fate.element.name)
                : undefined,
          ...(fate.to === "scope"
            ? { key: "scope" as const }
            : fate.to === "standard" && fate.def.primaryKey === true
              ? { key: "ref" as const }
              : {}),
        },
      ])
    ),
  }))
  // Каскад рахується до запису, щоб його відмови прийшли разом з іншими.
  const cascade = cascadeReferences(model, files, references)
  problems.push(...cascade.problems)
  if (problems.length > 0) return refused(files, problems)

  // 5. Файли прийнятих таблиць знімаються, файл виду й каскад пишуться.
  // Модуль і форма — код застосунку, а не опис таблиці: він переїжджає
  // до файлу виду, як при перейменуванні, а не зникає мовчки.
  const after = new Map(files)
  const deleted = new Set<string>()
  for (const file of objectFiles(files, object)) {
    const suffix = codeSuffixOf(file)
    if (suffix !== undefined) {
      after.set(`${dir}${into.name}${suffix}`, files.get(file)!)
    }
    deleted.add(file)
  }
  for (const { sectionObject } of sections) {
    for (const file of objectFiles(files, sectionObject)) deleted.add(file)
  }
  for (const file of deleted) after.delete(file)
  after.set(path, JSON.stringify(built.raw))
  for (const [file, text] of cascade.files) after.set(file, text)

  // 7. Доповнення: канонічні фізичні імена (спека промоції Пр18). Дослівні
  // тіла ще називають старі, тож тека тут не компілюється: суддя голів і
  // функцій політик відмовив би справній функції за ім'я, яке виправляє крок 8.
  const only = new Set([path, ...cascade.files.keys()])
  const completed = completeFiles(after, o, only)
  const names = await physicalNames(completed.files)
  // Без знімка переписувати нема за чим: причину називає компіляція.
  if (names === undefined) {
    return (await narrowAndCompile(files, completed, o, clean.accepted)).result
  }
  const objects = new Map(subjects.map((s) => [s.subject, s.objects]))
  // Запис несе і класи входу, і ті, що `promote` записав сам
  const classified: PromoteInput = {
    ...input,
    conversions: {
      ...input.conversions,
      ...Object.fromEntries(
        subjects.flatMap((s) =>
          s.implied === undefined ? [] : [[s.subject, s.implied]]
        )
      ),
    },
  }
  const recorded = tables.flatMap((t) =>
    t.section === undefined
      ? []
      : [{ promoted: t.promoted, section: t.promoted.object.id }]
  )

  // 8. Переписування функцій в обсязі (спека промоції §6) — над іменами, які
  // дав знімок доповненої теки. Будь-яка відмова переписувача — нічого не
  // пишеться.
  const derived = derivePromotionFacts(
    model.physical,
    {
      physical: names.physical,
      attributeCase: names.project.naming.attributeCase,
    },
    unitMapping(model, main.object.id, [{ promoted: main }, ...recorded])
  )
  // Знімок теки з помилкою пізнішої стадії може не дати фактів: причину називає
  // компіляція. Розбіжність на чистій теці — помилка самої операції.
  if (!derived.ok) {
    const { result } = await narrowAndCompile(
      files,
      completed,
      o,
      clean.accepted
    )
    if (!accepts(result)) return result
    throw new Error(`promotion facts: ${derived.detail}`)
  }
  const { facts } = derived
  const map = renameMap(model, names, facts)
  const rewrite = rewriteCandidates(
    sql,
    map,
    input.consumerLabels,
    parse,
    plpgsql
  )
  if (rewrite.problems.length > 0) return refused(files, rewrite.problems)
  const changed = sql.candidates.filter((u) => rewrite.texts.has(u.identity))
  const signature = [
    ...new Set(
      rewrite.changes
        .filter((c) => c.reason === "signature")
        .map((c) => c.unit.identity)
    ),
  ]
  const removed = new Set(sql.removed.map((u) => u.identity))
  const remaining = model.sqlUnits.filter(
    (u): u is FileUnit =>
      u.file !== undefined && u.line !== undefined && !removed.has(u.identity)
  )
  const callers = callerChanges(remaining, signature, parse, plpgsql)
  const final = sqlFileTexts(files, sql, rewrite.texts, deleted, parse, [
    ...sql.candidates,
    ...callers.map((c) => c.unit),
    ...sql.unscoped.map((u) => u.unit),
  ])
  if (final.problems.length > 0) return refused(files, final.problems)
  setTexts(completed.files, final.files)
  // Декларації функцій ідуть за функціями: інакше функція без своєї
  // декларації отримала б інші права й помилки.
  setTexts(
    completed.files,
    declarationTexts(
      files,
      sql,
      deleted,
      model.project.defaultSchema,
      o.schemaPath
    )
  )
  renameDebt(completed.files, sql, changed, rewrite.texts, parse, names, o)

  // 8a. Звуження боргу й єдина компіляція: вона судить переписані тексти, і
  // функції-запити в модулі виду — як голови (спека промоції §9.4). Порушення
  // Правила 3 там — відмова промоції.
  const compiled = await narrowAndCompile(files, completed, o, clean.accepted)
  if (!accepts(compiled.result) || compiled.model === undefined) {
    return compiled.result
  }
  // Клас `property` чесний лише за еквівалентного відтворення видом; перевірка
  // до першого запису, тож відмова лишає файли як були.
  const property = propertyRefusals({
    before: model.physical,
    after: compiled.model.physical,
    conversions: subjects.flatMap((s) => {
      const cls = classified.conversions[s.subject]
      return cls === undefined ? [] : [{ ...s, class: cls }]
    }),
    tablesOldToNew: new Map(
      facts.tables.map((t) => [`${t.schema}.${t.from}`, t.to])
    ),
    columnsOldToNew: new Map(
      facts.columns.flatMap((c) => {
        const was = facts.tables.find(
          (t) => t.schema === c.schema && t.to === c.table
        )
        return was === undefined
          ? []
          : [[`${c.schema}.${was.from}.${c.from}`, c.to] as const]
      })
    ),
  })
  if (property.length > 0) return refused(files, property)

  // 9. Запис — з моделі результату; SQL-частину дає план одиниць.
  const result = promotionRecord(
    classified,
    model,
    compiled.model,
    main,
    objects,
    recorded,
    planned.steps
  )
  const placed = (unit: FileUnit) =>
    final.placements.get(unit.identity) ?? { file: unit.file, line: unit.line }
  result.movedUnits = sql.moved.map(({ unit, to }) => ({
    identity: unit.identity,
    from: unit.file,
    to,
  }))
  result.rewrittenUnits = changed.map((unit) => ({
    identity: unit.identity,
    file: placed(unit).file,
  }))
  // Вхідні каскади, переведені в `restrict` (`docs/architecture/rights.md`
  // «Обсяг: власність, контейнер, вимір»): крок з дозволом пункту `delete:` (on
  // delete) чи `update:` (on update) плану застосування.
  const warnings: Diagnostic[] = [...cascade.restricted]
  const contract = (
    unit: FileUnit,
    line: number,
    column: number,
    reason: string,
    detail: string,
    via?: string[]
  ) => {
    const at = placed(unit)
    const absolute = at.line + line - 1
    result.contractChanges.push({
      identity: unit.identity,
      file: at.file,
      line: absolute,
      reason,
      ...(detail === "" ? {} : { detail }),
      ...(via === undefined ? {} : { via }),
    })
    warnings.push(
      diagnostic("rewrite.contract-change", at.file, "", {
        function: unit.identity,
        line: absolute,
        column,
        reason,
        detail,
        ...(via === undefined ? {} : { via: via.join(" -> ") }),
      })
    )
  }
  for (const c of rewrite.changes) {
    contract(c.unit, c.line, c.column, c.reason, c.detail)
  }
  for (const { unit, via } of callers) {
    contract(
      unit,
      1,
      1,
      "caller",
      `it calls ${via.join(" -> ")}, and the result shape of ${via.at(-1)} changes`,
      via
    )
  }
  for (const { unit, line } of sql.unscoped) {
    const at = placed(unit)
    warnings.push(
      diagnostic("rewrite.dynamic-sql-unscoped", at.file, "", {
        function: unit.identity,
        line: at.line + line - unit.line,
        column: 1,
        detail: `it runs dynamic SQL and is outside the rewrite scope of ${unitTables.map((t) => `${t.schema}.${t.name}`).join(", ")}`,
      })
    )
  }
  if (input.consumerLabels.length > 0 && result.kindLabel !== undefined) {
    result.labelTranslation = {
      from: [...input.consumerLabels],
      to: result.kindLabel,
      columns: labelConsumers(compiled.model, becomes),
    }
  }
  const finalFiles = applyChanges(files, compiled.result.changes)
  return {
    ...compiled.result,
    diagnostics: sortDiagnostics([
      ...compiled.result.diagnostics,
      ...withRanges(warnings, finalFiles),
    ]),
    record: result,
  }
}

/** Пише тексти SQL-файлів у мапу: `undefined` — файл зник. */
function setTexts(
  files: Map<string, string>,
  texts: ReadonlyMap<string, string | undefined>
): void {
  for (const [file, text] of texts) {
    if (text === undefined) files.delete(file)
    else files.set(file, text)
  }
}

/**
 * Переписаний тип рядка в аргументах змінює ідентичність функції боргу: її
 * запис у `sql-debt.json` іде за нею, інакше ратчет побачив би новий борг.
 */
function renameDebt(
  files: Map<string, string>,
  plan: UnitPlan,
  changed: readonly FileUnit[],
  texts: ReadonlyMap<string, string>,
  parse: SqlParser,
  after: { physical: { tables: readonly { schema: string; name: string }[] } },
  o: CompletionOptions
): void {
  const text = files.get(SQL_DEBT_FILE)
  if (text === undefined) return
  const raw = JSON.parse(text) as { units?: unknown }
  if (!Array.isArray(raw.units)) return
  const moved = new Set(plan.moved.map((m) => m.unit.identity))
  const renamed = new Map<string, string>()
  for (const unit of changed) {
    if (moved.has(unit.identity)) continue
    const identity = rewrittenIdentity(
      unit,
      texts.get(unit.identity)!,
      parse,
      after.physical.tables
    )
    if (identity !== unit.identity) renamed.set(unit.identity, identity)
  }
  if (renamed.size === 0) return
  const units = (raw.units as unknown[]).map((u) =>
    typeof u === "string" ? (renamed.get(u) ?? u) : u
  )
  if (units.some((u) => typeof u !== "string")) return
  files.set(
    SQL_DEBT_FILE,
    sqlDebtText([...(units as string[])].sort(compareStrings), o.schemaPath)
  )
}

/**
 * Таблиці ТЧ одиниці (§11): прийняті таблиці, що стають табличними
 * частинами нового об'єкта. Таблиця ТЧ лежить у схемі об'єкта й має його
 * скоуп, а код об'єкта (модуль, форма) у ТЧ місця не має — це відмова, а не
 * мовчазне зняття.
 */
function unitSections(
  files: ReadonlyMap<string, string>,
  model: CompiledModel,
  input: PromoteInput,
  object: SourceObject,
  target: PromotionTarget,
  problems: Diagnostic[]
): {
  index: number
  section: PromoteInput["tabularSections"][number]
  sectionObject: SourceObject
  sectionTarget: PromotionTarget
}[] {
  const def = KIND_REGISTRY[target.kind]
  const objectTable = adoptedTable(model, object)
  const seen = new Set([object.name])
  const found: ReturnType<typeof unitSections> = []
  for (const [index, section] of input.tabularSections.entries()) {
    const at = ["tabularSections", String(index), "table"]
    const unknown = (detail: string) =>
      problems.push(
        diagnostic("promote.mapping-unknown", "", "", {
          at: toPointer(at),
          detail,
        })
      )
    const sectionObject = model.objects.find(
      (x) => isAdoptedTable(x) && x.name === section.table
    )
    if (sectionObject === undefined) {
      unknown(`${section.table} is not an adopted table`)
      continue
    }
    if (seen.has(section.table)) {
      unknown(`${section.table} is already in the promotion unit`)
      continue
    }
    seen.add(section.table)
    const unsupported = (detail: string) =>
      problems.push(
        diagnostic("promote.unit-unsupported", sectionObject.file, "", {
          kind: sectionObject.kind,
          name: sectionObject.name,
          detail,
        })
      )
    const table: PhysicalTable | undefined = adoptedTable(model, sectionObject)
    if (table?.schema !== objectTable?.schema) {
      unsupported(
        `a tabular section lives in schema ${objectTable?.schema ?? ""} of its object, not in ${table?.schema ?? ""}`
      )
    }
    // Рядок ТЧ несе скоуп власника (носій скоупу входить у FK рядка): інший
    // скоуп таблиці ТЧ дав би рядкам тенант, який не з чого обчислити.
    const scopeOf = (o: SourceObject) =>
      (o.data as { scope?: string }).scope ?? "none"
    if (scopeOf(sectionObject) !== scopeOf(object)) {
      unsupported(
        `its scope ${scopeOf(sectionObject)} differs from scope ${scopeOf(object)} of the object, and tabular section rows take the object's scope`
      )
    }
    const code = objectFiles(files, sectionObject).find(
      (file) => codeSuffixOf(file) !== undefined
    )
    if (code !== undefined) {
      unsupported(`its code file ${code} has no place in a tabular section`)
    }
    found.push({
      index,
      section,
      sectionObject,
      sectionTarget: {
        kind: target.kind,
        name: target.name,
        data: target.data,
        standard: def.tabularSectionColumns!(target.data),
        // Рядок ТЧ несе лише реквізити (схема табличної частини).
        collections: ["attributes"],
      },
    })
  }
  return found
}
