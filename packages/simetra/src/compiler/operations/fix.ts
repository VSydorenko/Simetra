import {
  FUNCTIONS_FILE_SUFFIX,
  KIND_REGISTRY,
  MAX_PHYSICAL_NAME_BYTES,
  SQL_DEBT_FILE,
  assignPhysicalName,
  expectsKindLabel,
  formatMetaFile,
  formatProjectFile,
  formatSqlDebtFile,
  makeObjectName,
  namedCollections,
  projectSchema,
  type PhysicalNameRole,
  type StandardColumnDef,
} from "simetra/model"
import {
  compile,
  currentDebt,
  formPolicies,
  verbatimUnits,
  type CompiledModel,
} from "../compile"
import { derivedFunctionLabels } from "../contracts"
import {
  diagnostic,
  isRepairError,
  repairKeys,
  sortDiagnostics,
  type Diagnostic,
  type RepairKey,
} from "../diagnostics"
import { SQL_DEBT_SCHEMA_FILE } from "../json-schema"
import { withRanges } from "../locate"
import {
  elementsAt,
  isRecord,
  labelGroupsOf,
  identifiedElementsOf,
  namedElementsOf,
  parseJson,
  readObjectFiles,
  sectionsOf,
  type Json,
  type Located,
  type ObjectFile,
} from "../object-files"
import { PROJECT_FILE } from "../stages/files"
import { DERIVED_TABLE_LABELS } from "../stages/model"
import { ownsWholeGrant } from "../function-execute"
import { acceptsRepair } from "./refuse"
import {
  cutDefaultPrivileges,
  insertGuards,
  locateUnit,
  withFunctionIds,
} from "./fix-repair"
import { toPlatformForms } from "./platform-forms"
import { applyEdits, type TextEdit } from "../sql/rewrite/renames"
import { changesBetween } from "./changes"
import { cut, mergeDeletions } from "./text-edits"
import type { OperationResult } from "./types"

/**
 * Відносний шлях від файлу метаданих до файлу JSON Schema встановленого
 * пакета (`schemaFile` — `<тека виду>.schema.json` чи `project.schema.json`).
 * Розташування пакета на диску знає лише обгортка (CLI, MCP), тож T1 отримує
 * його функцією (спека designer §4.2).
 */
export type SchemaPathResolver = (file: string, schemaFile: string) => string

/**
 * Джерело нових id. Операції без I/O, але випадковість потрібна: обгортки
 * передають `crypto.randomUUID`, тести — детермінований лічильник.
 */
export type IdSource = () => string

export interface CompletionOptions {
  schemaPath: SchemaPathResolver
  newId: IdSource
}

export interface CompletionResult {
  /** Повна мапа файлів після доповнення. */
  files: Map<string, string>
  /** Пояснення того, чого доповнення свідомо не зробило. */
  diagnostics: Diagnostic[]
}

const PROJECT_SCHEMA_FILE = "project.schema.json"
const NO_SCOPE = "none"

const encoder = new TextEncoder()
const byteLength = (name: string) => encoder.encode(name).length

/** Поля, які доповнювач призначає раз: фізичне ім'я елемента й мітка виду. */
type AssignedField = "physicalName" | "kindLabel"

const assignedOf = (element: Json, field: AssignedField): string | undefined =>
  typeof element[field] === "string" ? element[field] : undefined

const physicalNameOf = (element: Json): string | undefined =>
  assignedOf(element, "physicalName")

/** Вид цілі `Ref` береться з сирого JSON: компіляція для цього не потрібна. */
function fieldRole(element: Json): PhysicalNameRole {
  if (element.type !== "Ref") return { role: "field" }
  if (Array.isArray(element.allowedTypes) && element.allowedTypes.length > 0) {
    return { role: "field", reference: "polymorphic" }
  }
  const ref = element.ref
  if (!isRecord(ref)) return { role: "field" }
  const kind = ref.kind
  // Значення виду — мітки (реєстр: `valueElements`), тож колонка зберігає
  // мітку, а не ключ, і суфікса `_id` не має.
  const enumeration =
    typeof kind === "string" &&
    Object.hasOwn(KIND_REGISTRY, kind) &&
    KIND_REGISTRY[kind as keyof typeof KIND_REGISTRY].valueElements
  return { role: "field", reference: enumeration ? "enumeration" : "single" }
}

/** Колонки, які займає поле: поліморфне — пару `_type`/`_id` (спека §5). */
function columnsOfField(name: string, role: PhysicalNameRole): string[] {
  return role.role === "field" && role.reference === "polymorphic"
    ? [`${name}_type`, `${name}_id`]
    : [name]
}

/** Суфікси таблиць стандартних ТЧ об'єкта (`<таблиця>_<суфікс>`). */
function standardSectionLabels(file: ObjectFile): string[] {
  if (file.data === undefined) return []
  return (file.def.standardTabularSections?.(file.data) ?? []).map(
    (section) => section.physicalSuffix
  )
}

/** Фізичні імена стандартних колонок, разом із можливою поліморфною парою. */
function standardNames(columns: readonly StandardColumnDef[]): string[] {
  return columns.flatMap((column) =>
    column.polymorphic === undefined
      ? [column.physicalName]
      : [
          column.physicalName,
          `${column.physicalName}_type`,
          `${column.physicalName}_id`,
        ]
  )
}

/**
 * Доповнювач фізичних імен: тримає області унікальності (простори відношень
 * PG-схем, колонки таблиць, мітки) і звітує імена, яких свідомо не дав.
 */
class NameAssigner {
  readonly diagnostics: Diagnostic[] = []
  private readonly relations = new Map<string, Set<string>>()

  constructor(
    private readonly objects: readonly ObjectFile[],
    private readonly project: Json | undefined,
    private readonly defaultSchema: string
  ) {}

  run(): void {
    this.assignScopeKinds()
    for (const file of this.objects) this.occupyRelations(file)
    for (const file of this.objects) this.assignObject(file)
    for (const file of this.objects) this.assignSections(file)
    for (const file of this.objects) this.assignColumns(file)
    for (const file of this.objects) this.assignLabels(file)
    this.assignKindLabels()
  }

  /**
   * Призначає ім'я елементу без нього. Ім'я, яке разом із похідними
   * (`suffixes`) перевищило б ліміт Postgres, не призначається: автор задає
   * коротше сам, а `identity.physical-name-missing` лишається в результаті.
   * `field` — куди пишеться призначене: наявне значення не змінюється ніколи.
   */
  private assign(
    file: string,
    at: Located,
    role: PhysicalNameRole,
    taken: ReadonlySet<string>,
    suffixes: readonly string[] = [],
    field: AssignedField = "physicalName"
  ): string | undefined {
    const name = at.element.name
    if (
      assignedOf(at.element, field) !== undefined ||
      typeof name !== "string"
    ) {
      return undefined
    }
    const candidate = assignPhysicalName(name, role, taken)
    const longest = [candidate, ...suffixes.map((s) => `${candidate}${s}`)]
      .sort((a, b) => byteLength(b) - byteLength(a))
      .at(0)!
    if (byteLength(longest) > MAX_PHYSICAL_NAME_BYTES) {
      this.diagnostics.push(
        diagnostic("operation.physical-name-too-long", file, at.pointer, {
          name: candidate,
          longest,
        })
      )
      return undefined
    }
    at.element[field] = candidate
    return candidate
  }

  private assignScopeKinds(): void {
    if (this.project === undefined) return
    const kinds = elementsAt(this.project, "scopeKinds")
    const taken = new Set(kinds.flatMap((k) => physicalNameOf(k.element) ?? []))
    for (const kind of kinds) {
      const name = this.assign(PROJECT_FILE, kind, { role: "scopeKind" }, taken)
      if (name !== undefined) taken.add(name)
    }
  }

  /**
   * Простір відношень: таблиці й енам-типи PG-схеми ділять його з похідними
   * таблицями регістрів і з функціями, похідними від імені таблиці
   * (`derivedFunctionLabels`). Вид без матеріалізації (перерахування) має
   * окремий простір за видом.
   */
  private relationsOf(file: ObjectFile): Set<string> {
    const schema =
      typeof file.raw.schema === "string" ? file.raw.schema : this.defaultSchema
    const key =
      file.def.materializes === "none"
        ? `kind:${file.def.kind}`
        : `schema:${schema}`
    let set = this.relations.get(key)
    if (set === undefined) {
      set = new Set()
      this.relations.set(key, set)
    }
    return set
  }

  /**
   * Похідні від імені таблиці об'єкта: таблиці регістра, стандартні ТЧ і
   * функції.
   */
  private derivedLabels(file: ObjectFile): string[] {
    if (file.data === undefined) return []
    const keys = file.def.registerKeys?.(file.data)
    return [
      ...(keys?.totals === true ? [DERIVED_TABLE_LABELS.totals] : []),
      ...(keys?.turnoversMonth !== undefined
        ? [DERIVED_TABLE_LABELS.turnoversMonth]
        : []),
      ...standardSectionLabels(file),
      ...derivedFunctionLabels({ kind: file.def.kind, data: file.data }).map(
        (l) => l.label
      ),
    ]
  }

  private occupy(file: ObjectFile, name: string): void {
    const set = this.relationsOf(file)
    set.add(name)
    for (const label of this.derivedLabels(file)) {
      set.add(makeObjectName(name, undefined, label))
    }
  }

  private occupyRelations(file: ObjectFile): void {
    const own = physicalNameOf(file.raw)
    if (own !== undefined) this.occupy(file, own)
    for (const section of sectionsOf(file)) {
      const name = physicalNameOf(section.element)
      if (name !== undefined) this.relationsOf(file).add(name)
    }
  }

  private assignObject(file: ObjectFile): void {
    // Набір прав і роль фізичного імені не мають: у даних їх
    // називає UUID, тож призначене ім'я було б невідомим ключем схеми.
    if (file.def.physicalName === false) return
    // Ліміт рахується з похідними таблицями: `makeObjectName` їх мовчки
    // обрізав би, і дві таблиці регістра розійшлися б із його ім'ям.
    const keys =
      file.data === undefined ? undefined : file.def.registerKeys?.(file.data)
    const suffixes = [
      ...(keys?.totals === true ? [`_${DERIVED_TABLE_LABELS.totals}`] : []),
      ...(keys?.turnoversMonth !== undefined
        ? [`_${DERIVED_TABLE_LABELS.turnoversMonth}`]
        : []),
      ...standardSectionLabels(file).map((label) => `_${label}`),
    ]
    const name = this.assign(
      file.path,
      { pointer: "", element: file.raw },
      { role: "object" },
      this.relationsOf(file),
      suffixes
    )
    if (name !== undefined) this.occupy(file, name)
  }

  private assignSections(file: ObjectFile): void {
    const owner = physicalNameOf(file.raw)
    // Без імені власника префікса немає; про власника вже звітовано.
    if (owner === undefined) return
    const taken = this.relationsOf(file)
    for (const section of sectionsOf(file)) {
      const name = this.assign(
        file.path,
        section,
        { role: "tabularSection", ownerPhysicalName: owner },
        taken
      )
      if (name !== undefined) taken.add(name)
    }
  }

  /** Фізичне ім'я колонки-носія скоупу об'єкта. */
  private scopeColumnOf(file: ObjectFile): string[] {
    // Прийнята таблиця описує фізику сама: носій — її власна колонка
    // (`scopeColumn`), а не похідна від виду скоупу.
    if (file.def.declared || this.project === undefined) return []
    const scope = file.raw.scope
    if (typeof scope !== "string" || scope === NO_SCOPE) return []
    const kind = elementsAt(this.project, "scopeKinds").find(
      (k) => k.element.name === scope
    )
    const name = kind === undefined ? undefined : physicalNameOf(kind.element)
    return name === undefined ? [] : [name]
  }

  /**
   * Колонки таблиці: зайняті іменами реквізитів тієї ж таблиці, стандартними
   * колонками виду за налаштуваннями й носієм скоупу.
   */
  private assignTable(
    file: ObjectFile,
    elements: readonly Located[],
    standard: readonly StandardColumnDef[]
  ): void {
    const roleOf = (element: Json): PhysicalNameRole =>
      file.def.declared ? { role: "column" } : fieldRole(element)
    const taken = new Set([
      ...standardNames(standard),
      ...this.scopeColumnOf(file),
    ])
    for (const { element } of elements) {
      const name = physicalNameOf(element)
      if (name === undefined) continue
      for (const column of columnsOfField(name, roleOf(element))) {
        taken.add(column)
      }
    }
    for (const at of elements) {
      const role = roleOf(at.element)
      const suffixes =
        role.role === "field" && role.reference === "polymorphic"
          ? ["_type", "_id"]
          : []
      const name = this.assign(file.path, at, role, taken, suffixes)
      if (name === undefined) continue
      for (const column of columnsOfField(name, role)) taken.add(column)
    }
  }

  private assignColumns(file: ObjectFile): void {
    const { def, data, raw } = file
    this.assignTable(
      file,
      def.columnFields.flatMap((field) => elementsAt(raw, field)),
      data === undefined ? [] : def.standardColumns(data, undefined)
    )
    const rowColumns =
      data === undefined ? [] : (def.tabularSectionColumns?.(data) ?? [])
    for (const section of sectionsOf(file)) {
      this.assignTable(
        file,
        elementsAt(section.element, "attributes", section.pointer),
        rowColumns
      )
    }
  }

  /**
   * Мітка виду — літерал даних (колонка виду поліморфних пар, контракт прав),
   * а не ідентифікатор, тож унікальна на весь проєкт, а не в PG-схемі, і
   * зарезервоване слово її не зсуває. Наявні мітки займаються першими: нова
   * не забирає чужої, а однойменні об'єкти різних схем отримують мітки за
   * порядком файлів.
   */
  private assignKindLabels(): void {
    const taken = new Set(
      this.objects.flatMap((file) => assignedOf(file.raw, "kindLabel") ?? [])
    )
    for (const file of this.objects) {
      // Без розібраних даних не видно ключа прийнятої таблиці; зламаний
      // файл однаково не скомпілюється.
      if (file.data === undefined) continue
      if (!expectsKindLabel(file.def.kind, file.data)) continue
      const name = this.assign(
        file.path,
        { pointer: "", element: file.raw },
        { role: "label" },
        taken,
        [],
        "kindLabel"
      )
      if (name !== undefined) taken.add(name)
    }
  }

  private assignLabels(file: ObjectFile): void {
    for (const group of labelGroupsOf(file)) {
      const taken = new Set(
        group.flatMap((at) => physicalNameOf(at.element) ?? [])
      )
      for (const at of group) {
        const name = this.assign(file.path, at, { role: "label" }, taken)
        if (name !== undefined) taken.add(name)
      }
    }
  }
}

/**
 * Механічне доповнення файлів (спека П2 §3, §8.5, §8.6): відсутні `id`
 * (UUID v4) і `physicalName` іменованих елементів, `kindLabel` об'єктів,
 * `$schema`, канонічна
 * форма й порядок ключів. Наявні id і фізичні імена не змінюються ніколи.
 * Спільне для `fix` і операцій, що створюють елементи: новий елемент
 * отримує ідентичність тим самим шляхом, що й елемент, доданий руками.
 *
 * `only` — файли, які доповнення має право змінити (операція над однією
 * ціллю не переформатовує сторонніх файлів). Зайняті імена й надалі
 * рахуються над усіма файлами: інакше нове ім'я зіткнулося б зі старим.
 */
export function completeFiles(
  files: ReadonlyMap<string, string>,
  o: CompletionOptions,
  only?: ReadonlySet<string>
): CompletionResult {
  const objects = readObjectFiles(files)
  const project = files.has(PROJECT_FILE)
    ? parseJson(files.get(PROJECT_FILE)!)
    : undefined
  const parsedProject =
    project === undefined ? undefined : projectSchema.safeParse(project)
  const defaultSchema = parsedProject?.success
    ? parsedProject.data.defaultSchema
    : typeof project?.defaultSchema === "string"
      ? project.defaultSchema
      : "public"

  // Id першими: вони не залежать ні від чого, а порядок обходу (шлях файлу,
  // порядок елементів) робить лічильник тестів відтворюваним.
  const identified = [
    // Колекції проєкту — зі схеми, як в адресації `{ kind: "Project" }`: нова
    // іменована колекція отримує id сама.
    ...(project === undefined
      ? []
      : [...namedCollections(projectSchema).keys()].flatMap((field) =>
          elementsAt(project, field)
        )),
    ...objects.flatMap(namedElementsOf),
    ...objects.flatMap(identifiedElementsOf),
  ]
  for (const { element } of identified) {
    if (element.id === undefined) element.id = o.newId()
  }

  const names = new NameAssigner(objects, project, defaultSchema)
  names.run()

  // Доповнення поза `only` відкидається на записі: на чистому вході там і
  // так нічого доповнювати, а звіт про них не стосується операції.
  const writable = (path: string) => only === undefined || only.has(path)
  const result = new Map(files)
  if (project !== undefined && writable(PROJECT_FILE)) {
    project.$schema = o.schemaPath(PROJECT_FILE, PROJECT_SCHEMA_FILE)
    result.set(PROJECT_FILE, formatProjectFile(project))
  }
  for (const file of objects.filter((f) => writable(f.path))) {
    file.raw.$schema = o.schemaPath(file.path, `${file.def.dir}.schema.json`)
    result.set(file.path, formatMetaFile(file.raw))
  }
  return {
    files: result,
    diagnostics: names.diagnostics.filter((d) => writable(d.file)),
  }
}

/**
 * Хвіст кожної операції, що пише файли: доповнення, компіляція результату й
 * перелік змін відносно входу. `ok` — результат без помилок; тоді обгортка
 * пише `changes`. `repair` — ключі помилок класу ремонту входу
 * (`compileInput` з `repair`): результат компілюється в тому ж режимі, і
 * прийнятий за `acceptsRepair` несе `written` (спека декларацій функцій §5.1).
 * `notes` — діагностики самої мутації (перехід у форму платформи), що
 * стають поряд із діагностиками компіляції результату. `allow` — виняток
 * `acceptsRepair` (див. там).
 */
export async function completeAndCompile(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
  o: CompletionOptions,
  only?: ReadonlySet<string>,
  repair?: readonly RepairKey[],
  notes: readonly Diagnostic[] = [],
  allow?: (d: Diagnostic) => boolean
): Promise<OperationResult> {
  const completed = completeFiles(after, o, only)
  return (
    await compileCompletion(
      before,
      { ...completed, diagnostics: [...completed.diagnostics, ...notes] },
      repair,
      allow
    )
  ).result
}

/** Результат хвоста мутації разом із моделлю, з якої операція будує свій запис. */
export interface CompiledCompletion {
  result: OperationResult
  /** Коли результат компілюється; з `repair` — і з помилками лише класу ремонту. */
  model?: CompiledModel
}

/**
 * Хвіст мутації, що знімає дослівні одиниці (промоція): звуження переліку
 * боргу й компіляція вже доповненої теки. Борг рахується над доповненою
 * текою, як у `fixFiles`: без фізичних імен нового об'єкта стадія 3 не
 * будується, і перелік лишився б нерухомим. Модель повертається, бо запис
 * промоції читає фізичні імена результату. `repair` — як у `completeAndCompile`.
 */
export async function narrowAndCompile(
  before: ReadonlyMap<string, string>,
  completed: CompletionResult,
  o: CompletionOptions,
  repair: readonly RepairKey[]
): Promise<CompiledCompletion> {
  return compileCompletion(
    before,
    { ...completed, files: await narrowDebt(completed.files, o.schemaPath) },
    repair
  )
}

async function compileCompletion(
  before: ReadonlyMap<string, string>,
  completed: CompletionResult,
  repair?: readonly RepairKey[],
  allow?: (d: Diagnostic) => boolean
): Promise<CompiledCompletion> {
  const compiled = await compile(
    completed.files,
    repair === undefined ? {} : { repair: true }
  )
  const written =
    repair !== undefined &&
    !compiled.ok &&
    acceptsRepair(repair, compiled, allow)
  return {
    result: {
      ok: compiled.ok,
      ...(written ? { written: true as const } : {}),
      changes: changesBetween(before, completed.files),
      diagnostics: sortDiagnostics([
        ...compiled.diagnostics,
        ...withRanges(completed.diagnostics, completed.files),
      ]),
    },
    ...(compiled.model === undefined ? {} : { model: compiled.model }),
  }
}

/**
 * Текст `sql-debt.json` у канонічній формі з підказкою редактору. Перелік
 * повністю пише лише `introspect`; `fix` пише через цю ж функцію звужений.
 */
export function sqlDebtText(
  units: readonly string[],
  schemaPath: SchemaPathResolver
): string {
  return formatSqlDebtFile({
    $schema: schemaPath(SQL_DEBT_FILE, SQL_DEBT_SCHEMA_FILE),
    units: [...units],
  })
}

/**
 * Звуження переліку боргу (спека П2 §8.6): лишаються записи,
 * що досі є боргом теки; нового `fix` не додає ніколи — інакше ратчет
 * обходився б одним запуском `fix`. Файла немає — не створює: відсутній
 * перелік уже порожній. Перелік не тієї форми чи тека, чий борг не відомий,
 * лишають файл як є: причину назве компіляція.
 */
export async function narrowDebt(
  files: ReadonlyMap<string, string>,
  schemaPath: SchemaPathResolver
): Promise<Map<string, string>> {
  const result = new Map(files)
  const text = files.get(SQL_DEBT_FILE)
  if (text === undefined) return result
  const raw = parseJson(text)
  const units = raw?.units
  if (
    raw === undefined ||
    Object.keys(raw).some((key) => key !== "$schema" && key !== "units") ||
    !Array.isArray(units) ||
    !units.every((u): u is string => typeof u === "string")
  ) {
    return result
  }
  const current = await currentDebt(files)
  if (current === undefined) return result
  const debt = new Set(current)
  result.set(
    SQL_DEBT_FILE,
    sqlDebtText(
      units.filter((u) => debt.has(u)),
      schemaPath
    )
  )
  return result
}

/** Рівність змісту JSON: порядок ключів об'єкта — форма, порядок масиву — зміст. */
function sameContent(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((v, i) => sameContent(v, b[i]))
  if (!isRecord(a) || !isRecord(b)) return a === b
  const keys = Object.keys(a)
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && sameContent(a[k], b[k]))
  )
}

/**
 * Файл, у якому `fix` нічого не виправив, лишається байт у байт: інакше кожен
 * прогін давав би диф самого форматування (відступи, порядок ключів).
 * Канонічну форму дістає лише файл зі зміною змісту.
 */
function keepUnfixed(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>
): Map<string, string> {
  const result = new Map(after)
  for (const [path, text] of after) {
    const original = before.get(path)
    if (original === undefined || original === text || !path.endsWith(".json"))
      continue
    const data = parseJson(original)
    if (data !== undefined && sameContent(data, parseJson(text)))
      result.set(path, original)
  }
  return result
}

/**
 * `simetra fix` як чиста функція: доповнення плюс компіляція результату.
 * `fix` працює й над входом, що не компілюється: його
 * справа — лагодити саме вхід. `changes` — лише файли зі зміненим текстом.
 * Борг рахується над доповненою текою: типи рядків таблиць, від яких
 * залежать ідентичності функцій, з'являються лише з id і фізичними іменами.
 *
 * Режим ремонту (спека декларацій функцій §5.6): після механічного
 * доповнення (і `id` записам `.functions.json`) `fix` лагодить клас ремонту —
 * (г) декларація функції, що стала формою платформи, (д) вирізання ADP на
 * функції, (в) запобіжник виклику з `check`. Результат з помилками класу
 * ремонту несе `written`, якщо не додав нових, прибрав хоча б одну й не має
 * помилок поза класом.
 */
export async function fixFiles(
  files: ReadonlyMap<string, string>,
  o: CompletionOptions
): Promise<OperationResult> {
  const completed = completeFiles(files, o)
  const identified = withFunctionIds(completed.files, o.newId)
  // Застарілий запис боргу закрив би компіляцію раніше за перевірку грантів,
  // тож перелік звужено до вирізу; після вирізу — ще раз, без вирізаних.
  const narrowed = await narrowDebt(identified, o.schemaPath)
  const withoutGrants = await withoutGeneratedGrants(narrowed)
  const prepared =
    withoutGrants === narrowed
      ? narrowed
      : await narrowDebt(withoutGrants, o.schemaPath)

  // Опорний стан: помилки класу ремонту після механічних кроків. Кроки
  // ремонту мають прибрати хоча б одну з них і не додати жодної нової.
  const baseline = await compile(prepared, { repair: true })
  const accepted = repairKeys(baseline.diagnostics)

  // (г) Перехід у форму платформи: запис, що розширив би `EXECUTE`, лишається
  // (автоматичний ремонт права не розширює), попередження каже, що
  // декларацію не видалено.
  const forms = toPlatformForms(prepared, await formPolicies(prepared), {
    declineWidening: true,
  })
  const declined = forms.diagnostics
  let repaired = new Map(prepared)
  for (const path of prepared.keys()) {
    if (!path.endsWith(FUNCTIONS_FILE_SUFFIX)) continue
    const next = forms.files.get(path)
    if (next === undefined) repaired.delete(path)
    else repaired.set(path, next)
  }
  const flagged =
    repaired.size === prepared.size &&
    [...prepared].every(([path, text]) => repaired.get(path) === text)
      ? baseline.diagnostics
      : (await compile(repaired, { repair: true })).diagnostics
  // (д) раніше за (в): вирізання шукає одиницю за рядком з `flagged`, а
  // вставка запобіжника зсунула б рядки (вона сама перечитує одиниці).
  repaired = await cutDefaultPrivileges(repaired, flagged)
  repaired = await insertGuards(repaired, flagged)
  const final = keepUnfixed(
    files,
    repaired === prepared ? prepared : await narrowDebt(repaired, o.schemaPath)
  )

  const { result } = await compileCompletion(
    files,
    {
      ...completed,
      diagnostics: [...completed.diagnostics, ...declined],
      files: final,
    },
    accepted
  )
  if (result.written !== true) return result
  const keys = repairKeys(result.diagnostics)
  const outside = result.diagnostics.some(
    (d) => d.severity === "error" && !isRepairError(d)
  )
  const removed = accepted.some(
    (a) =>
      !keys.some(
        (k) => k.code === a.code && k.schema === a.schema && k.name === a.name
      )
  )
  if (!outside && removed) return result
  return {
    ok: result.ok,
    changes: result.changes,
    diagnostics: result.diagnostics,
  }
}

/**
 * Вирізає дослівні оператори `sql.generated-grant` (платформна спека §6.7),
 * усі цілі яких належать платформі: права на них дає платформа, тож оператор
 * лише суперечить їй і виправлення в нього одне. Виріз — той самий, що в
 * промоції; файл, у якому лишились самі пробіли, видаляється.
 */
export async function withoutGeneratedGrants(
  files: Map<string, string>
): Promise<Map<string, string>> {
  // Режим ремонту: у теці з помилками класу ремонту стадії до моделі
  // закриті, і `sql.generated-grant` без нього не виникає зовсім.
  const flagged = (await compile(files, { repair: true })).diagnostics.filter(
    (d) => d.code === "sql.generated-grant"
  )
  if (flagged.length === 0) return files
  const units = await verbatimUnits(files)
  const edits = new Map<string, TextEdit[]>()
  for (const d of flagged) {
    const unit = units.find(
      (u) =>
        u.file === d.file &&
        u.line === d.params?.line &&
        u.identity === d.params?.identity
    )
    const text = files.get(d.file)
    // Оператор, що несе й грант на чужий об'єкт, лишається з помилкою: його
    // ділить людина, а не `fix`.
    if (
      unit === undefined ||
      text === undefined ||
      !ownsWholeGrant(d.params?.object, unit.name)
    )
      continue
    const position = locateUnit(text, unit)
    if (position === undefined) continue
    edits.set(d.file, [
      ...(edits.get(d.file) ?? []),
      cut(text, position.start, position.end),
    ])
  }
  const result = new Map(files)
  for (const [file, list] of edits) {
    const text = files.get(file)!
    const after = applyEdits(text, mergeDeletions(text, list))
    if (after.trim() === "") result.delete(file)
    else result.set(file, after)
  }
  return result
}
