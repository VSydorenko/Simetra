import {
  SQL_DEBT_FILE,
  type EffectiveNumbering,
  type MetadataKind,
  type PhysicalSnapshot,
  type Project,
} from "simetra/model"
import { assignedOnceDiagnostics } from "./assigned-once"
import { sortDiagnostics, type Diagnostic } from "./diagnostics"
import { withRanges } from "./locate"
import type { CatalogCommandContract } from "./catalog-command/contracts"
import type { RegisterWriteContract } from "./register-write-units"
import type { Contracts } from "./contracts"
import type { FolderContract } from "./folders"
import type { Presentation } from "./presentation"
import type { ResolvedReference } from "./stages/identity"
import type { CheckColumn } from "./stages/model"
import type { CreationNode } from "./sql/dependencies"
import type { SqlUnit, VerbatimUnit } from "./sql/units"
import type { PolicyFunctions } from "./sql/policy-functions"
import { readFiles, runStages, sqlStage } from "./pipeline"
import { reportContentDiagnostics } from "./reports/content"
import { debtUnits } from "./sql/debt"
import type { ExecuteEntry } from "./function-execute"
import type { DeclaredFunctionState } from "./sql/guard-of"
import { kindTables } from "./sql/kind-tables"
import { loadSqlParser } from "./sql/parse"
import { loadPlpgsqlParser } from "./sql/plpgsql"

export interface SourceObject {
  id: string
  kind: MetadataKind
  name: string
  file: string
  /** Модуль об'єкта: один неявний модуль з іменем проєкту. */
  module: string
  /** Вихід Zod-схеми виду. */
  data: unknown
  /** Вид скоупу об'єкта; відсутній — «без скоупу» (`none`, поле або вид без скоупу). */
  scopeKindId?: string
}

export interface CompiledScopeKind {
  id: string
  name: string
  physicalName: string
  root:
    | { objectId: string }
    | { external: { schema: string; table: string; column: string } }
  setFunction: { schema: string; name: string }
  onRootDelete: "restrict" | "cascade"
  /**
   * Вид з роллю `rootCreator` і коренем-об'єктом
   * (`docs/architecture/rights-administration.md` «Модель виду: творець чи
   * оператор»): id цієї ролі, довідника членства й «Призначень ролей» рівня
   * виду. Відсутній — модель оператора: корінь створюється без творця. Похідний
   * від контрактів, тож у хеш моделі не входить.
   */
  rootCreator?: { role: string; membership: string; assignments: string }
  /**
   * Вид із запрошеннями (спека запрошень §1): проєкт оголошує `invitations`,
   * а вид має довідник членства й системні «Призначення ролей» без прийнятих
   * джерел. Id обох довідників і строк, який генератор видачі кладе
   * літералом. Похідний від проєкту й метаданих, тож у хеш моделі не входить.
   */
  invitations?: {
    membership: string
    assignments: string
    expiresInHours: number
  }
  /**
   * Вид із провізією службових користувачів на рівні скоупу (спека М9 §5.2):
   * проєкт оголошує `principals`, а вид придатний для запрошень — довідник
   * членства й системні «Призначення ролей» без прийнятих джерел; самих
   * запрошень не треба. Похідний від проєкту й метаданих, тож у хеш моделі не
   * входить.
   */
  principals?: {
    membership: string
    assignments: string
  }
}

/** Функція політики (спека декларацій функцій §5.8) і ролі з `EXECUTE` на неї. */
export interface CompiledPolicyFunction {
  schema: string
  name: string
  roles: string[]
}

export interface CompiledModel {
  project: Project
  /** Порядок METADATA_KINDS, далі ім'я. */
  objects: SourceObject[]
  /** Один неявний модуль з іменем проєкту; за `name`. */
  modules: { name: string }[]
  /** Дії над кожним об'єктом з реєстру видів; за `objectId`. */
  actions: { objectId: string; actions: readonly string[] }[]
  /** За `name`. */
  scopeKinds: CompiledScopeKind[]
  /** За (file, pointer). */
  references: ResolvedReference[]
  moduleFiles: { file: string; ownerObjectId: string }[]
  /** Файли коду форм; за (file). Як і модулі, поза канонічним знімком. */
  formFiles: { file: string; ownerObjectId: string }[]
  physical: PhysicalSnapshot
  /** Дослівні одиниці `.sql` і обгортки запитів рухів; за `identity`. */
  sqlUnits: SqlUnit[]
  /**
   * Контракти ядра команд довідників — той самий набір, з якого згенеровано
   * SQL ядра; за таблицею. Похідне від решти моделі, тож канонічний знімок
   * його не читає і хеш від нього не залежить.
   */
  catalogCommands: CatalogCommandContract[]
  /**
   * Контракти ядер запису незалежних регістрів — той самий набір, з якого
   * згенеровано SQL ядер; за таблицею. Похідне від решти моделі, тож
   * канонічний знімок його не читає і хеш від нього не залежить.
   */
  registerWrites: RegisterWriteContract[]
  /**
   * Довідники з групами: чим тримається порожнеча реквізитів групи. Похідне від
   * знімка, тож канонічний знімок його не читає і хеш від нього не залежить.
   */
  folders: FolderContract[]
  /**
   * Ефективний нумератор кожного об'єкта з нумерацією за id
   * (`docs/architecture/numbering.md` «Нумератор і призначення»): тип колонки
   * номера й кожен читач стандартних колонок беруть його звідси. Похідне від
   * посилань, тож канонічний знімок його не читає і хеш від нього не залежить.
   */
  numberings: ReadonlyMap<string, EffectiveNumbering>
  /**
   * Колонки CHECK за призначеним іменем — колонка CHECK реквізиту чи
   * колонки, які читає правило рядка, — для мапінгу `23514` каталогом рантайму. Похідне від знімка, тож
   * канонічний знімок його не читає і хеш від нього не залежить.
   */
  checkColumns: CheckColumn[]
  /**
   * Колонки з позначкою `copy` (`copyColumns`) за таблицею `schema.table`,
   * лише таблиці з такими колонками. Похідне від знімка й парсера, тож
   * канонічний знімок його не читає і хеш від нього не залежить: поле знімка
   * змінило б `snapshotHash` кожного проєкту.
   */
  copyColumns: ReadonlyMap<string, ReadonlySet<string>>
  /**
   * Функції політик за схемою й іменем: `plan` судить за ними дієве право на
   * цілі (спека декларацій функцій §5.8), де самих функцій ще може не бути.
   * Похідне від одиниць, тож канонічний знімок його не читає і хеш від нього
   * не залежить.
   */
  policyFunctions: CompiledPolicyFunction[]
  /**
   * Спільний порядок створення енам-типів, таблиць і одиниць: розширення
   * перші, далі топологічно з tie-break (тип вузла, схема, ім'я/ідентичність).
   */
  creationOrder: CreationNode[]
  contracts: Contracts
  /**
   * Подання: мова за замовчуванням і блоки об'єктів (`objects` — за
   * `objectId`, лише об'єкти з полями подання).
   */
  presentation: Presentation
  /** Hex sha256 канонічного знімка (RFC 8785); його звіряє П3. */
  hash: string
}

export interface CompileResult {
  ok: boolean
  diagnostics: Diagnostic[]
  /**
   * Лише коли прогін без помилок: наступні шари не бачать напівмоделі. Режим
   * `repair` — виняток: модель є й тоді, коли кожна помилка — класу ремонту.
   */
  model?: CompiledModel
  /**
   * Declared functions with the call-guard verdict, for `explain`. Present
   * together with the model but not part of it: the model hash does not
   * depend on declarations.
   */
  declaredFunctions?: DeclaredFunctionState[]
  /**
   * Functions whose EXECUTE the platform derives (declared, platform forms,
   * module functions), from the same groups as the grant generator; for
   * `explain`. Outside the model hash, like `declaredFunctions`.
   */
  functionExecute?: ExecuteEntry[]
}

export interface CompileOptions {
  /**
   * Мапа файлів попереднього стану (у designer — `HEAD` git-репо або спільний
   * предок із `--base`). Є — поля, призначені раз, і зміст звітів звіряються з
   * нею; немає — перевірки немає.
   */
  baseline?: ReadonlyMap<string, string>
  /**
   * Режим ремонту (спека декларацій функцій §5.1): модель повертається й
   * тоді, коли кожна помилка — класу ремонту (`REPAIR_CLASS`), а `ok`
   * лишається `false`. Хто передає режим — там само; без поля модель — лише з
   * чистого прогону.
   */
  repair?: true
}

/**
 * Компілятор — чиста функція над мапою «шлях відносно `metadata/` → вміст»
 * (спека П2 §8.2): читання диска — справа CLI, тож одна реалізація служить
 * CLI, MCP, тестам і студії. Повертає всі діагностики прогону, а не першу.
 * Асинхронна, бо парсер Postgres — WASM, який вантажиться один раз на процес.
 */
export async function compile(
  files: ReadonlyMap<string, string>,
  options: CompileOptions = {}
): Promise<CompileResult> {
  const stage1 = readFiles(files)
  const result = await runStages(
    stage1,
    options.repair === true ? { repair: true } : {}
  )
  // Звірка з базовим станом — крок поза стадіями 1–5: вона порівнює два
  // стани файлів, а не читає модель, тож біжить і над зламаною моделлю.
  const againstBase =
    options.baseline === undefined
      ? []
      : [
          ...assignedOnceDiagnostics(options.baseline, files),
          ...reportContentDiagnostics(options.baseline, stage1),
        ]
  // Діапазони дописуються в одному місці, а не стадіями: стадії знають лише
  // pointer, а текст файлу їм не потрібен.
  const diagnostics = withRanges(
    sortDiagnostics([...result.diagnostics, ...againstBase]),
    files
  )
  // Модель, що змінила призначене раз чи зміст під тим самим `id`, наступним
  // шарам не віддається.
  return againstBase.some((d) => d.severity === "error")
    ? { ok: false, diagnostics }
    : { ...result, diagnostics }
}

/**
 * Дослівні одиниці теки — з тим самим файлом, рядком і текстом, що бачить
 * компілятор: операція, що править `.sql` за діагностикою, знаходить оператор
 * за ними, а не пошуком тексту.
 */
export async function verbatimUnits(
  files: ReadonlyMap<string, string>
): Promise<VerbatimUnit[]> {
  const { sql } = await sqlStageOf(files)
  return sql.units
}

/**
 * Функції політик теки (спека декларацій функцій §5.8) — той самий результат
 * розпізнавача, що бачить компілятор: операції, які судять форми платформи
 * (`toPlatformForms`, `declare-function`), будують його з тих самих одиниць.
 */
export async function formPolicies(
  files: ReadonlyMap<string, string>
): Promise<PolicyFunctions> {
  const { policies } = await sqlStageOf(files)
  return policies
}

/**
 * Фізичний знімок теки (стадії 1–3) без суду SQL: імена, які дає таблицям і
 * колонкам доповнена тека, доки її дослівні тіла ще називають старі
 * (промоція переписує їх за цим знімком і лише тоді компілює). `undefined` —
 * стадія 3 не побудована: причину назве компіляція.
 */
export async function physicalNames(
  files: ReadonlyMap<string, string>
): Promise<Pick<CompiledModel, "project" | "physical"> | undefined> {
  const stage1 = readFiles(files)
  const { stage3 } = sqlStage(stage1, await loadSqlParser())
  return stage3 === undefined || stage1.project === undefined
    ? undefined
    : { project: stage1.project, physical: stage3.physical }
}

async function sqlStageOf(files: ReadonlyMap<string, string>) {
  return sqlStage(readFiles(files), await loadSqlParser())
}

/**
 * Повний борг дослівного SQL теки (спека П2 §8.6) —
 * відсортовані ідентичності одиниць, які ратчет вимагає мати в
 * `sql-debt.json`. Читають його ті, кому дозволено переписати перелік:
 * `introspect` пише його цілим, `fix` перетинає з ним наявний. `undefined` —
 * борг не відомий: без проєкту чи моделі (типи рядків входять в ідентичність
 * функцій) або з нерозібраним `.sql` одиниці неповні, і звуження за ними
 * мовчки прибрало б справжні записи.
 */
export async function currentDebt(
  files: ReadonlyMap<string, string>
): Promise<string[] | undefined> {
  // Борг теки від самого переліку не залежить, а зламаний перелік (саме його
  // лагодить `fix`) закрив би стадію 3 і з нею відповідь.
  const stage1 = readFiles(
    new Map([...files].filter(([path]) => path !== SQL_DEBT_FILE))
  )
  const [parse, plpgsql] = await Promise.all([
    loadSqlParser(),
    loadPlpgsqlParser(),
  ])
  const { stage3, sql, declared, calls, policies } = sqlStage(stage1, parse)
  if (
    stage3 === undefined ||
    sql.diagnostics.some((d) => d.code === "sql.parse")
  ) {
    return undefined
  }
  return debtUnits(
    sql.units,
    stage1.objects,
    stage1.project,
    kindTables(stage1.objects, stage3.physical.tables),
    parse,
    plpgsql,
    declared,
    calls,
    policies
  )
}
