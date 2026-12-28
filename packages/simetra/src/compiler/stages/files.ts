import { z, type ZodType } from "zod"
import {
  FUNCTIONS_FILE_SUFFIX,
  PLATFORM_SCHEMA,
  SCHEMA_RULES,
  SQL_DEBT_FILE,
  kindByDir,
  sqlDebtSchema,
  sqlFunctionsFileSchema,
  projectSchema,
  type KindDefinition,
  type MetadataKind,
  type Project,
  type SchemaRule,
  type SqlFunctionDeclaration,
  postsMovements,
} from "simetra/model"
import {
  compareStrings,
  diagnostic,
  toPointer,
  type Diagnostic,
} from "../diagnostics"
import { hasLoneSurrogate } from "../canonical"
import { FORM_SUFFIX, MODULE_SUFFIX } from "../companion-files"
import { extractMovementBlocks, indentedMarkerLines } from "../movement-blocks"

export const PROJECT_FILE = "project.meta.json"

const META_SUFFIX = ".meta.json"
const SQL_SUFFIX = ".sql"

/** Блок запиту рухів з `.sql` документа; `file` — сам `.sql`. */
export interface ParsedMovementBlock {
  file: string
  register: string
  sql: string
  line: number
}

/**
 * Файл декларацій функцій, що пройшов схему T0 (спека декларацій функцій
 * §5.1); `sqlFile` — сусідній `.sql`, чиї функції він описує.
 */
export interface ParsedFunctionsFile {
  file: string
  sqlFile: string
  functions: SqlFunctionDeclaration[]
}

/** Об'єкт, чий файл пройшов схему виду; id може бути відсутнім до стадії 2. */
export interface ParsedObject {
  kind: MetadataKind
  name: string
  file: string
  id?: string
  /** Вихід Zod-схеми виду — з уже застосованими значеннями за замовчуванням. */
  data: unknown
  /** Блоки запиту рухів з `<Name>.sql` документа, у порядку файлу. */
  movementBlocks?: ParsedMovementBlock[]
}

export interface FilesStageResult {
  project?: Project
  /** Відсортовано за шляхом файлу. */
  objects: ParsedObject[]
  /**
   * Імена об'єктів, чиї файли зламані. Посилання на них не резолвляться, але
   * й не є помилкою посилання: причину вже названо в самому файлі.
   */
  brokenNames: Set<string>
  /**
   * `.sql` об'єкта несе шлях свого `.meta.json`; спільний — PG-схему. Текст
   * їде разом зі шляхом: наступні стадії працюють над результатом стадії 1, а
   * не над мапою файлів.
   */
  sqlFiles: {
    file: string
    text: string
    ownerFile?: string
    schema?: string
  }[]
  moduleFiles: { file: string; ownerFile: string }[]
  /**
   * Файли коду форми. Окремо від `moduleFiles`: об'єкт з модулем інструменти
   * даних відхиляють, а код форми на команду сервера не впливає.
   */
  formFiles: { file: string; ownerFile: string }[]
  /**
   * Файли `<основа>.functions.json` з наявним сусіднім `.sql`, відсортовані
   * за шляхом. Зламаний файл сюди не потрапляє: причину вже названо.
   */
  functionsFiles: ParsedFunctionsFile[]
  /**
   * Перелік боргу `sql-debt.json`; файла немає — порожній перелік (спека П2 §8.6).
   * `undefined` — файл зламаний: причину вже названо,
   * а ратчет над невідомим переліком звітував би кожну одиницю боргу.
   */
  sqlDebt: string[] | undefined
  diagnostics: Diagnostic[]
}

export function objectKey(kind: string, name: string): string {
  return `${kind}/${name}`
}

/**
 * Супутній файл і файл, без якого він сирота: для модуля, форми й `.sql` — `.meta.json`
 * об'єкта, для декларацій функцій — сусідній `.sql` (і в спільному `sql/`).
 */
type Sidecar = {
  file: string
  ownerFile: string
  type: "module" | "form" | "sql" | "functions"
}

/**
 * Стадія 1 (спека П2 §8.2): розкладка файлів, JSON і схема виду. Кожен файл
 * перевіряється незалежно, тож прогін повертає всі проблеми, а не першу.
 */
export function readFiles(
  files: ReadonlyMap<string, string>
): FilesStageResult {
  const result: FilesStageResult = {
    objects: [],
    brokenNames: new Set(),
    sqlFiles: [],
    moduleFiles: [],
    formFiles: [],
    functionsFiles: [],
    sqlDebt: [],
    diagnostics: [],
  }
  const sidecars: Sidecar[] = []
  // Порядок мапи — випадковість того, хто її зібрав; шлях — ні.
  const paths = [...files.keys()].sort(compareStrings)

  for (const file of paths) {
    const text = files.get(file) ?? ""
    const segments = file.split("/")

    if (file === PROJECT_FILE) {
      result.project = readProject(text, result.diagnostics)
      continue
    }
    if (file === SQL_DEBT_FILE) {
      result.sqlDebt = readSqlDebt(text, result.diagnostics)
      continue
    }
    if (
      segments.length === 3 &&
      segments[0] === "sql" &&
      hasBase(segments[2]!, SQL_SUFFIX)
    ) {
      // Тека `sql/simetra/` — схема платформи: файл застосунку там зіткнувся б
      // із системним шаром, тож його вміст далі не розбирається.
      if (segments[1] === PLATFORM_SCHEMA) {
        result.diagnostics.push(diagnostic("schema.reserved", file, ""))
        continue
      }
      result.sqlFiles.push({ file, text, schema: segments[1]! })
      readMovementBlocks(file, text, undefined, result.diagnostics)
      continue
    }
    if (
      segments.length === 3 &&
      segments[0] === "sql" &&
      hasBase(segments[2]!, FUNCTIONS_FILE_SUFFIX)
    ) {
      // Декларації функцій схеми платформи — та сама зарезервована тека.
      if (segments[1] === PLATFORM_SCHEMA) {
        result.diagnostics.push(diagnostic("schema.reserved", file, ""))
        continue
      }
      sidecars.push({
        file,
        ownerFile: `sql/${segments[1]}/${baseOf(segments[2]!, FUNCTIONS_FILE_SUFFIX)}${SQL_SUFFIX}`,
        type: "functions",
      })
      continue
    }

    const def = segments.length === 3 ? kindByDir(segments[0]!) : undefined
    const fileName = segments[2] ?? ""
    const folder = `${segments[0]}/${segments[1]}/`
    if (def !== undefined && hasBase(fileName, META_SUFFIX)) {
      readObject(
        file,
        text,
        def,
        segments[1]!,
        baseOf(fileName, META_SUFFIX),
        result
      )
    } else if (def !== undefined && hasBase(fileName, MODULE_SUFFIX)) {
      const base = baseOf(fileName, MODULE_SUFFIX)
      sidecars.push({
        file,
        ownerFile: `${folder}${base}${META_SUFFIX}`,
        type: "module",
      })
    } else if (def !== undefined && hasBase(fileName, FORM_SUFFIX)) {
      const base = baseOf(fileName, FORM_SUFFIX)
      sidecars.push({
        file,
        ownerFile: `${folder}${base}${META_SUFFIX}`,
        type: "form",
      })
    } else if (def !== undefined && hasBase(fileName, FUNCTIONS_FILE_SUFFIX)) {
      // Декларації описують функції сусіднього `.sql`; чи той `.sql` має
      // власника — його окреме питання, про яке звітує він сам.
      const base = baseOf(fileName, FUNCTIONS_FILE_SUFFIX)
      sidecars.push({
        file,
        ownerFile: `${folder}${base}${SQL_SUFFIX}`,
        type: "functions",
      })
    } else if (def !== undefined && hasBase(fileName, SQL_SUFFIX)) {
      const base = baseOf(fileName, SQL_SUFFIX)
      sidecars.push({
        file,
        ownerFile: `${folder}${base}${META_SUFFIX}`,
        type: "sql",
      })
    } else {
      result.diagnostics.push(diagnostic("file.unknown-path", file, ""))
    }
  }

  if (result.project === undefined && !files.has(PROJECT_FILE)) {
    result.diagnostics.push(diagnostic("project.missing", PROJECT_FILE, ""))
  }

  // Супутній файл належить об'єкту, чий `.meta.json` лежить поруч з тим самим
  // іменем; чи цей файл валідний — окреме питання, про яке звітує він сам.
  const objectsByFile = new Map(result.objects.map((o) => [o.file, o]))
  for (const sidecar of sidecars) {
    if (!files.has(sidecar.ownerFile)) {
      result.diagnostics.push(
        diagnostic("file.orphan", sidecar.file, "", {
          expected: sidecar.ownerFile,
        })
      )
    } else if (sidecar.type === "functions") {
      const functions = readFunctionsFile(
        sidecar.file,
        files.get(sidecar.file) ?? "",
        result.diagnostics
      )
      if (functions !== undefined) {
        result.functionsFiles.push({
          file: sidecar.file,
          sqlFile: sidecar.ownerFile,
          functions,
        })
      }
    } else if (sidecar.type === "module") {
      result.moduleFiles.push({
        file: sidecar.file,
        ownerFile: sidecar.ownerFile,
      })
    } else if (sidecar.type === "form") {
      result.formFiles.push({
        file: sidecar.file,
        ownerFile: sidecar.ownerFile,
      })
    } else {
      const text = files.get(sidecar.file) ?? ""
      result.sqlFiles.push({
        file: sidecar.file,
        text,
        ownerFile: sidecar.ownerFile,
      })
      // Зламаний власник (його немає серед objects) причину вже назвав сам.
      const owner = objectsByFile.get(sidecar.ownerFile)
      if (owner !== undefined) {
        readMovementBlocks(sidecar.file, text, owner, result.diagnostics)
      }
    }
  }
  return result
}

/**
 * Блоки запиту рухів у `.sql`: лише документ (вид із дією проведення) може їх
 * мати. `owner` відсутній — файл спільний (`sql/<схема>/`).
 */
function readMovementBlocks(
  file: string,
  text: string,
  owner: ParsedObject | undefined,
  diagnostics: Diagnostic[]
): void {
  const { blocks, errors } = extractMovementBlocks(text)
  const report = (detail: string, line: number) =>
    diagnostics.push(
      diagnostic("file.movements-block", file, "", { detail, line })
    )
  for (const error of errors) report(error.message, error.line)
  const postable = owner !== undefined && postsMovements(owner.kind, owner.data)
  // Попередження лише для документа: в інших файлах маркерів не чекають, і
  // відступ там — звичайний коментар.
  if (postable) {
    for (const line of indentedMarkerLines(text)) {
      diagnostics.push(
        diagnostic("file.movements-marker-indented", file, "", { line })
      )
    }
  }
  if (!postable) {
    for (const block of blocks) {
      report(
        "movement query blocks are allowed only in the .sql file of a document",
        block.line
      )
    }
    return
  }
  const kept: ParsedMovementBlock[] = []
  for (const block of blocks) {
    if (block.sql.trim() === "") {
      // Порожній блок дав би обгортку без запиту, що мовчки не пише рухів.
      report("the block has no query", block.line)
    } else {
      kept.push({ file, ...block })
    }
  }
  if (kept.length > 0) owner.movementBlocks = kept
}

function hasBase(fileName: string, suffix: string): boolean {
  return fileName.length > suffix.length && fileName.endsWith(suffix)
}

function baseOf(fileName: string, suffix: string): string {
  return fileName.slice(0, -suffix.length)
}

/**
 * Лише файл проєкту, тим самим читачем, що й стадія 1: інструмент, якому
 * потрібен провайдер, а не модель (`roles`), відмовляє на зламаному файлі
 * тими самими діагностиками, що й `compile`.
 */
export function readProjectFile(text: string): {
  project?: Project
  diagnostics: Diagnostic[]
} {
  const diagnostics: Diagnostic[] = []
  const project = readProject(text, diagnostics)
  return project === undefined ? { diagnostics } : { project, diagnostics }
}

function readProject(
  text: string,
  diagnostics: Diagnostic[]
): Project | undefined {
  const json = parseJson(PROJECT_FILE, text, diagnostics)
  if (json === undefined) return undefined
  const parsed = projectSchema.safeParse(json.value)
  if (!parsed.success) {
    // Строга схема назвала б прибраний ключ лише невідомим; власний код каже
    // причину й дію, а `file.unknown-key` на той самий pointer прибирається:
    // одна проблема — одна діагностика.
    const removed = removedDatabase(json.value)
    if (removed !== undefined) {
      diagnostics.push(
        diagnostic("project.database-removed", PROJECT_FILE, removed)
      )
    }
    diagnostics.push(
      ...zodDiagnostics(PROJECT_FILE, projectSchema, json.value).filter(
        (d) => removed === undefined || d.pointer !== removed
      )
    )
    return undefined
  }
  if (!isKnownTimeZone(parsed.data.timezone)) {
    diagnostics.push(
      diagnostic("project.timezone-unknown", PROJECT_FILE, "/timezone", {
        timezone: parsed.data.timezone,
      })
    )
  }
  return parsed.data
}

function readSqlDebt(
  text: string,
  diagnostics: Diagnostic[]
): string[] | undefined {
  const json = parseJson(SQL_DEBT_FILE, text, diagnostics)
  if (json === undefined) return undefined
  const parsed = sqlDebtSchema.safeParse(json.value)
  if (!parsed.success) {
    diagnostics.push(
      ...zodDiagnostics(SQL_DEBT_FILE, sqlDebtSchema, json.value)
    )
    return undefined
  }
  return parsed.data.units
}

function readFunctionsFile(
  file: string,
  text: string,
  diagnostics: Diagnostic[]
): SqlFunctionDeclaration[] | undefined {
  const json = parseJson(file, text, diagnostics)
  if (json === undefined) return undefined
  const parsed = sqlFunctionsFileSchema.safeParse(json.value)
  if (!parsed.success) {
    diagnostics.push(
      ...zodDiagnostics(file, sqlFunctionsFileSchema, json.value)
    )
    return undefined
  }
  return parsed.data.functions
}

/** Pointer прибраного ключа `database`, якщо він лишився у файлі проєкту. */
function removedDatabase(value: unknown): string | undefined {
  return isRecord(value) && Object.hasOwn(value, "database")
    ? "/database"
    : undefined
}

/**
 * Пояс проєкту — ім'я регіону `Area/City` або `UTC` (спека П2 §3). Короткі й
 * старі імена (`EET`, `IST`, `Japan`) `Intl` теж знає, але Postgres читає
 * скорочення своєю таблицею (`EET` — сталий +2, в `Intl` — пояс із літнім
 * часом), і той самий момент припадає на різні дні. Існування імені перевіряє
 * конструктор `Intl.DateTimeFormat` (RangeError на невідоме), а не перелік
 * `Intl.supportedValuesOf`: у ньому немає `Europe/Kyiv`. Написання автора в
 * модель іде дослівно — канонізація ICU залежить від версії й дала б дрейф хеша.
 */
function isKnownTimeZone(name: string): boolean {
  if (name === "UTC") return true
  if (!REGION_ZONE.test(name)) return false
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: name })
    return true
  } catch {
    return false
  }
}

const REGION_ZONE = /^[^/]+(?:\/[^/]+)+$/

function readObject(
  file: string,
  text: string,
  def: KindDefinition,
  folderName: string,
  fileBase: string,
  result: FilesStageResult
): void {
  const broken = (rawName: unknown) => {
    result.brokenNames.add(objectKey(def.kind, folderName))
    if (typeof rawName === "string") {
      result.brokenNames.add(objectKey(def.kind, rawName))
    }
  }

  const json = parseJson(file, text, result.diagnostics)
  if (json === undefined) {
    broken(undefined)
    return
  }
  const raw = isRecord(json.value) ? json.value : undefined

  // Тека задає вид: файл чужого виду не проганяємо схемою теки, інакше
  // справжня причина потонула б у помилках невідповідних полів.
  if (raw !== undefined && raw.kind !== def.kind) {
    result.diagnostics.push(
      diagnostic("file.kind-mismatch", file, "/kind", {
        dir: def.dir,
        expected: def.kind,
        actual: typeof raw.kind === "string" ? raw.kind : "missing",
      })
    )
    broken(raw.name)
    return
  }

  const parsed = def.schema.safeParse(json.value)
  if (!parsed.success) {
    result.diagnostics.push(
      ...zodDiagnostics(file, def.schema, json.value, def.kind)
    )
    broken(raw?.name)
    return
  }

  const data = parsed.data as { name: string; id?: string }
  if (raw !== undefined) {
    result.diagnostics.push(...closedFileKeys(file, def, raw, parsed.data))
  }
  if (folderName !== data.name || fileBase !== data.name) {
    result.diagnostics.push(
      diagnostic("file.name-mismatch", file, "/name", { name: data.name })
    )
  }
  result.objects.push({
    kind: def.kind,
    name: data.name,
    file,
    ...(data.id !== undefined ? { id: data.id } : {}),
    data,
  })
}

/**
 * Ключі файлу поза переліком ролі довідника (`allowedFileKeys`). Судить сирий
 * файл: схема дописує типові значення, і після розбору написаний ключ не
 * відрізнити від відсутнього. Обов'язковий скоуп ролі — та сама відмова.
 */
function closedFileKeys(
  file: string,
  def: KindDefinition,
  raw: Record<string, unknown>,
  data: unknown
): Diagnostic[] {
  const allowed = def.allowedFileKeys?.(data)
  if (allowed === undefined) return []
  const { name, role } = data as { name: string; role: string }
  const refuse = (key: string, expected?: string) =>
    diagnostic("catalog.role-file-key", file, toPointer([key]), {
      name,
      role,
      key,
      allowed: allowed.join(", "),
      ...(expected === undefined ? {} : { expected }),
    })
  const scope = def.requiredScope?.(data)
  return Object.keys(raw).flatMap((key) => {
    if (!allowed.includes(key)) return [refuse(key)]
    return key === "scope" && scope !== undefined && raw.scope !== scope
      ? [refuse(key, scope)]
      : []
  })
}

function parseJson(
  file: string,
  text: string,
  diagnostics: Diagnostic[]
): { value: unknown } | undefined {
  let value: unknown
  try {
    value = JSON.parse(text) as unknown
  } catch (error) {
    diagnostics.push(
      diagnostic("file.invalid-json", file, "", {
        detail: error instanceof Error ? error.message : String(error),
      })
    )
    return undefined
  }
  // Екранований самотній сурогат (`"\ud800"`) — синтаксично коректний JSON,
  // і Zod його пропускає, але це не I-JSON: канонізація хешу на ньому впала б
  // винятком. Компілятор на вводі автора не кидає, тож це помилка файлу тут.
  const path = loneSurrogatePath(value, [])
  if (path !== undefined) {
    diagnostics.push(
      diagnostic("file.invalid-json", file, toPointer(path), {
        detail: "lone surrogate (RFC 7493 I-JSON)",
      })
    )
    return undefined
  }
  return { value }
}

/** Шлях до першого рядка чи ключа з самотнім сурогатом у порядку обходу. */
function loneSurrogatePath(
  value: unknown,
  path: readonly PropertyKey[]
): PropertyKey[] | undefined {
  if (typeof value === "string") {
    return hasLoneSurrogate(value) ? [...path] : undefined
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const found = loneSurrogatePath(value[i], [...path, i])
      if (found !== undefined) return found
    }
    return undefined
  }
  if (!isRecord(value)) return undefined
  for (const [key, child] of Object.entries(value)) {
    // Pointer на сам ключ: значення під ним може бути й коректним.
    if (hasLoneSurrogate(key)) return [...path, key]
    const found = loneSurrogatePath(child, [...path, key])
    if (found !== undefined) return found
  }
  return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isSchemaRule(value: unknown): value is SchemaRule {
  return (SCHEMA_RULES as readonly unknown[]).includes(value)
}

const UK_LOCALE = z.locales.uk()

/**
 * Власні перевірки T0 несуть код у `params.rule` — він і стає кодом
 * діагностики; решта проблем Zod іде під `file.schema` зі своїм текстом.
 */
function zodDiagnostics(
  file: string,
  schema: ZodType,
  value: unknown,
  /** Вид файлу об'єкта; файли проєкту виду не мають. */
  kind?: MetadataKind
): Diagnostic[] {
  // Другий розбір з українською локаллю лише для тексту: завершені issue вже
  // без `input`, тож локаль не може відтворити «отримано …» з них. Локаль
  // передано в розбір, а не в `z.config`: глобальна конфігурація зачепила б
  // усіх споживачів бібліотеки. Порядок issue однаковий, бо схема та сама.
  const issues = schema.safeParse(value).error?.issues ?? []
  const ukIssues =
    schema.safeParse(value, { error: UK_LOCALE.localeError }).error?.issues ??
    []
  return issues.flatMap((issue, index): Diagnostic[] => {
    // Строгі схеми: кожен невідомий ключ — окрема діагностика з pointer на
    // сам ключ, щоб редактор підсвітив одруківку, а не весь об'єкт.
    if (issue.code === "unrecognized_keys") {
      return issue.keys.map((key) =>
        diagnostic("file.unknown-key", file, toPointer([...issue.path, key]), {
          key,
          ...(kind === undefined ? {} : { kind }),
        })
      )
    }
    const pointer = toPointer(issue.path)
    const rule: unknown =
      issue.code === "custom" ? issue.params?.rule : undefined
    if (isSchemaRule(rule)) {
      const field = issue.path.at(-1)
      const offset = issue.code === "custom" ? issue.params?.offset : undefined
      const expected =
        issue.code === "custom" ? issue.params?.expected : undefined
      return [
        diagnostic(rule, file, pointer, {
          ...(field === undefined ? {} : { field: String(field) }),
          // Форма, яку слід ужити замість хибної (підказка правил типового значення).
          ...(typeof expected === "string" ? { expected } : {}),
          // Батько, чиї діти порушили таблицю вкладеності (`form.nesting`).
          ...(issue.code === "custom" &&
          typeof issue.params?.parent === "string"
            ? { parent: issue.params.parent }
            : {}),
          // Ім'я, що порушило правило (`interface.name-duplicate`).
          ...(issue.code === "custom" && typeof issue.params?.name === "string"
            ? { name: issue.params.name }
            : {}),
          // Вузол рядків, з яким не сходиться вузол колонок (`report.limits`,
          // `report.duplicate`).
          ...(issue.code === "custom" && typeof issue.params?.with === "string"
            ? { with: issue.params.with }
            : {}),
          ...(issue.code === "custom" && typeof issue.params?.child === "string"
            ? { child: issue.params.child }
            : {}),
          // Помилка розбору виразу: текст парсера й зміщення в рядку виразу.
          ...(typeof offset === "number"
            ? { offset, detail: issue.message }
            : {}),
        }),
      ]
    }
    // Індекс — вихідний індекс issue, а не діагностики: ключі вище
    // розгортаються в кілька діагностик, а списки issue обох розборів рівні.
    const detailUk = ukIssues[index]?.message
    return [
      diagnostic("file.schema", file, pointer, {
        detail: issue.message,
        ...(detailUk === undefined ? {} : { detailUk }),
      }),
    ]
  })
}
