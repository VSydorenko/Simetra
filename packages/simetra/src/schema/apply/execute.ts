import {
  canonicalize,
  loadSqlParser,
  NUMBER_ASSIGN_FUNCTION,
  promotionRecordHash,
  type SqlParser,
} from "simetra/compiler"
import {
  diffCatalogModels,
  PROVIDER_API_ROLES,
  quoteIdent,
  type RuntimeCatalog,
} from "simetra/model"
import {
  ENGINE_PREAMBLE_ALLOWED,
  type DbConnection,
  type EngineCatalog,
  type EngineDiagnostic,
  type EngineSetting,
  type Extracted,
  type SchemaEngine,
} from "../engine"
import {
  isAllowedSetting,
  type PlanArtifact,
  type PreservedTable,
} from "./artifact"
import {
  backfillTriggers,
  countFolderCheck,
  readLiveTriggers,
} from "./backfill"
import { applyDiagnostic } from "./diagnostic"
import { differencePaths } from "./drift"
import {
  DefaultPrivilegesRefused,
  neutralizeDefaultPrivileges,
  restoreDefaultPrivileges,
} from "./default-privileges"
import { foreignExecute, foreignExecuteDiagnostic } from "./foreign-execute"
import { checkOwnerAttributes } from "./owner-gate"
import {
  blindWarning,
  CheckNameTaken,
  FUNCTION_ERROR_LIMIT,
  FUNCTION_LIMIT,
  FUNCTION_SCOPE_SQL,
  newFunctionErrors,
  PLPGSQL_CHECK,
  PlpgsqlCheckUnavailable,
  readBlindFunctions,
  readPlpgsqlCheckPresence,
  readPlpgsqlErrors,
  readValidatorErrors,
  type CheckResult,
  type FunctionError,
} from "./function-checks"
import {
  compareFingerprints,
  FINGERPRINT_VERSION,
  readFingerprint,
  sessionHasOwnerPrivilegesSql,
  type CatalogFingerprint,
  type FingerprintSection,
} from "./fingerprint"
import {
  ApplyConnectionLost,
  ApplyDbError,
  type ApplyDatabase,
  type ApplyTransaction,
} from "./port"
import {
  castExpression,
  dataComputeSql,
  dataCountSql,
  dataWriteSql,
  readUserTriggers,
  triggerSql,
  type DataTable,
} from "./promotion/data"
import {
  castProbeQuery,
  dataMeasure,
  preservationQuery,
  preservedColumnName,
} from "./promotion/preservation"
import {
  countOf,
  lossItems,
  lossTokens,
  rehearsalHash,
  rehearsalRefusals,
  statementTimeoutFromReport,
  type RehearsalEvidence,
  type RehearsalPhase,
  type RehearsalReport,
  type RehearsalTimings,
} from "./rehearsal"
import {
  countRegisterCheck,
  registerCheckParams,
  type RegisterCheck,
} from "./register-keys"
import {
  fillTable,
  groupStepSettings,
  writtenTables,
  type GroupMove,
} from "./group-move"
import { keptRows, stayingColumns, type KeptRows } from "./group-preservation"
import {
  isRowFailure,
  LOSS_KINDS,
  type GroupRows,
  type RowCheck,
  type RowCount,
  type RowFinding,
  type RowFindings,
} from "./group-rows"
import { isRetryable } from "./retry"
import { readInvalidObjects } from "./validity"
import {
  BACKFILL_SETTINGS,
  CARRIER_STEP_SETTINGS,
  DATA_SETTINGS,
  RAISE_SYNCHRONOUS_COMMIT_SQL,
  revalidationSettings,
  withLocalSettings,
} from "./settings"
import {
  differingServerFacts,
  readServerFacts,
  serverVersionRefusal,
  type ServerFacts,
} from "./server"
import {
  findApply,
  readApplyState,
  readLedgerHead,
  writeApplyStateStatements,
} from "./state"
import {
  coversMode,
  joinModes,
  LOCK_MODE_SQL,
  readLiveForeignKeys,
  TABLE_LOCK_MODES,
  type TableLock,
  type TableLockMode,
} from "./locks"
import {
  backfillAction,
  type FolderCheck,
  checkPermissions,
  lintSteps,
  notNullViolation,
  type PlanStep,
} from "./steps"
import { tableKey } from "./table-key"
import { guardTarget } from "./type-guard"

/** Тайм-аути й повтори однієї спроби застосування (спека промоції §7.2). */
export interface ApplyTimeouts {
  lockTimeoutMs: number
  statementTimeoutMs: number
  idleInTransactionMs: number
  /** Скільки спроб усієї транзакції, разом із першою. */
  attempts: number
  /** Пауза перед другою спробою, далі подвоєння до `max`, джитер ±20 %. */
  backoffMs: { first: number; max: number }
}

export const DEFAULT_APPLY_TIMEOUTS: ApplyTimeouts = {
  lockTimeoutMs: 3000,
  statementTimeoutMs: 600_000,
  idleInTransactionMs: 60_000,
  attempts: 5,
  backoffMs: { first: 500, max: 8000 },
}

/** Те з артефакту, що потрібно раннеру; `planHash` приходить окремо. */
export type ExecutablePlan = Pick<
  PlanArtifact,
  | "fromHash"
  | "toHash"
  | "scope"
  | "engine"
  | "steps"
  | "requiredPermissions"
  | "permissionItems"
  | "drift"
  | "targetFingerprint"
  | "desiredFingerprint"
  | "role"
  | "server"
  | "ledgerHead"
  | "locks"
  | "implicitLocks"
  | "foreignKeys"
  | "preamble"
  | "revalidationSearchPath"
  | "plpgsqlCheck"
  | "platformFunctions"
  | "desiredInvalid"
  | "promotion"
  | "group"
  | "groupRows"
  | "resultCatalog"
>

/**
 * Доказ репетиції (спека промоції §7.2): двигун і бажаний каталог, з
 * яким він порівнює результат кроків тією самою транзакцією. Порт двигуна
 * лише `plan`: раннер у T2 не знає ні `pg`, ні `pg-delta`.
 */
export interface RehearsalProof {
  engine: Pick<SchemaEngine, "plan">
  desired: EngineCatalog
}

interface ExecuteBase {
  /** Хеш артефакту для marker і ledger; у режимі `proof` — `"proof"`. */
  planHash: string
  allow: readonly string[]
  /** `canonicalSnapshot` моделі `toHash`: іде в marker і ledger. */
  snapshot: unknown
  /**
   * `buildRuntimeCatalog` моделі `toHash`: застосований каталог рантайму в
   * marker (`docs/architecture/metadata-pipeline.md` «Каталог рантайму»), з
   * яким судять каталоги хостів.
   */
  runtimeCatalog: RuntimeCatalog
  timeouts?: Partial<ApplyTimeouts>
  /** Пауза між спробами; тести підставляють свою. */
  sleep?: (ms: number) => Promise<void>
  /**
   * Годинник доказів репетиції в мс; типово глобальний `performance.now`
   * (без Node API). Тести підставляють свій.
   */
  clock?: () => number
}

/**
 * `apply` — ціль, `COMMIT`; промоцію й групу — лише з чинним звітом репетиції
 * (`report`, спека промоції §8), інший план звіту не потребує;
 * `rehearse` — ціль чи її копія з даними, усе те саме, але `ROLLBACK`,
 * відбиток цілі без `owner` (копію могли відновити під іншими власниками) і
 * з повним доказом двигуна до відкату (тому `rehearsal` обов'язковий: режим
 * без доказу мовчки послабив би репетицію); `proof` — копія стану цілі: без
 * перевірки ланцюжка (стану застосування в копії немає) і з відбитком цілі
 * без `owner` (бази різні).
 */
export type ExecuteOptions = ExecuteBase &
  (
    | { mode: "apply"; report?: RehearsalReport }
    /**
     * Комітить без звіту репетиції, без перевірки ланцюжка й ролі: такий
     * `COMMIT` безпечний лише на scratch-клоні, який ніхто не читає.
     * Єдиний виклик — доказ плану в `plan.ts`; на справжню ціль цей режим
     * не спрямовують ніколи.
     */
    | { mode: "proof" }
    | { mode: "rehearse"; rehearsal: RehearsalProof }
  )

/**
 * Що заповнив крок `backfill` (платформна спека §6.6): `rows` — фактичний
 * `rowCount` оператора `UPDATE`, `rowsAtPlan` — скільки `NULL` план бачив.
 * Таблиця — в іменах кроку.
 */
export interface BackfillResult {
  step: string
  schema: string
  table: string
  column: string
  rowsAtPlan: number
  rows: number
  /** Крок зняв default щойно доданої колонки в груп, а не заповнив його. */
  cleared?: true
}

export type ExecuteOutcome =
  | {
      status: "committed"
      applyId: string
      attempts: number
      diagnostics: EngineDiagnostic[]
      /**
       * Кроки заповнення цього застосування; немає — після обриву з'єднання,
       * коли `COMMIT` встановлено за ledger, а лічильники спроби невідомі.
       */
      backfills?: BackfillResult[]
      /** Погоджені втрати рядків групи, як їх порахувало застосування. */
      losses?: RowCount[]
    }
  | {
      /** Відкат буває лише в репетиції, і вона несе докази для звіту. */
      status: "rolledBack"
      applyId: string
      attempts: number
      diagnostics: EngineDiagnostic[]
      evidence: RehearsalEvidence
      /** Звірка рядків групи; без групи її немає. */
      rows?: RowFindings
    }
  | {
      status: "refused" | "failed"
      attempts: number
      diagnostics: EngineDiagnostic[]
      /** Лише репетиція групи, яку спинила звірка рядків. */
      rows?: RowFindings
    }

/**
 * Ключ advisory lock застосування: `0x53494D45` («SIME») і `1`.
 * Транзакційний, тож сесійного стану на цілі не лишається (спека промоції §7.2).
 * Спроба бере його без очікування: зайнятий замок — відмова, не черга. Пошук
 * після обриву з'єднання чекає на нього: так він не обганяє `COMMIT`.
 * Експортовано, бо той самий ключ бере інструмент обслуговування прав:
 * звірка хешу без TOCTOU і жодних двох запусків разом.
 */
export const APPLY_ADVISORY_LOCK = "1397312837, 1"

/**
 * Ключ advisory lock підготовки кластера профілю `postgres` (`roles`): ключ
 * застосування й `2`. Інший ключ, бо замок кластера береться у службовій базі
 * і тримається обома фазами `roles`, а замок застосування — у базі цілі й
 * лише на час застосування.
 */
export const CLUSTER_ADVISORY_LOCK = "1397312837, 2"

/**
 * Порядок блоків кроків за походженням (спека промоції §7.2):
 * кроки копій носіїв — після двигуна, що створює колонки-копії.
 */
const ORIGIN_ORDER = [
  "intent",
  "group",
  "engine",
  "numbering",
  "carriers",
  "versions",
  "seeds",
] as const

/**
 * Блок кроку: крок заповнення стоїть усередині блоку двигуна, перед кроком,
 * що робить його колонку `NOT NULL` (платформна спека §6.6).
 */
const blockOf = (s: PlanStep): (typeof ORIGIN_ORDER)[number] =>
  s.origin === "backfill" ? "engine" : s.origin

/** План переносить прийняті таблиці: перевірка тіл `plpgsql_check` обов'язкова. */
const movesTables = (plan: Pick<ExecutablePlan, "promotion" | "group">) =>
  plan.promotion !== null || plan.group !== null

/**
 * `LOCK TABLE` на таблиці, що зникла (`42P01`) чи змінила вид (`42809`) після
 * плану: ціль уже не та, проти якої план побудовано.
 */
const VANISHED: ReadonlySet<string> = new Set(["42P01", "42809"])

/** Відмова прав на `LOCK TABLE`: роль не має права на явний замок. */
const LOCK_PRIVILEGE = "42501"

/** Мітка «стану ще немає» — та сама, що в імені файлу першого плану. */
const INITIAL = "initial"

/**
 * Зупинка спроби з діагностиками. Порт відкочує лише на винятку, тож кожна
 * відмова чи збій після `BEGIN` летить із `fn` цим винятком, а раннер ловить
 * його поза транзакцією.
 */
class AttemptStop extends Error {
  constructor(
    readonly status: "refused" | "failed",
    readonly diagnostics: EngineDiagnostic[],
    readonly rows?: RowFindings
  ) {
    super(diagnostics.map((d) => d.message).join("; "))
    this.name = "AttemptStop"
  }
}

const stop = (
  status: "refused" | "failed",
  code: Parameters<typeof applyDiagnostic>[0],
  params: Record<string, string | number> = {}
): AttemptStop =>
  new AttemptStop(status, [applyDiagnostic(code, "error", params)])

/**
 * Конфлікт блокувань (`lock_timeout`, deadlock) — єдине, на чому повторюється
 * спроба. Збій серіалізації (`40001`) перевірки тіл лише прокидають далі, а не
 * записують помилкою функції; під `READ COMMITTED` порту він не виникає, тож
 * раннер прокидає його сирим, як будь-яку іншу помилку бази.
 */
const retryable = (error: unknown): boolean =>
  isRetryable(error) &&
  !(error instanceof ApplyDbError && error.sqlstate === "40001")

/**
 * Застосування плану однією транзакцією (платформна спека §6.2 п.4–5, §6.6;
 * спека промоції §7.2). Лінт і дозволи — до будь-якої транзакції: раннер
 * не покладається на те, що інструмент уже перевірив. Повтор обгортає всю
 * спробу — одну транзакцію порту — і лише на конфлікті блокувань. Обрив
 * з'єднання не повторюється ніколи: результат `COMMIT` невідомий, і його
 * встановлює нова транзакція за `applyId` у ledger (спека промоції §7.2).
 */
export async function executePlan(
  db: ApplyDatabase,
  target: DbConnection,
  plan: ExecutablePlan,
  o: ExecuteOptions
): Promise<ExecuteOutcome> {
  // Явний `undefined` у частковому об'єкті не має перекрити типове
  // значення: інакше вийшов би тайм-аут `undefinedms` чи нескінченні спроби
  const timeouts: ApplyTimeouts = {
    ...DEFAULT_APPLY_TIMEOUTS,
    ...Object.fromEntries(
      Object.entries(o.timeouts ?? {}).filter(([, v]) => v !== undefined)
    ),
  }
  const sleep =
    o.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const parse = await loadSqlParser()
  const stale =
    o.mode === "apply" ? rehearsalRefusals(plan, o.planHash, o.report) : []
  const refusals = [
    ...fingerprintVersions(plan),
    ...unknownPreamble(plan.preamble),
    ...lintSteps(plan.steps, parse),
    // Пункти дозволу — з поля плану під `planHash`, а не з поля показу
    // `requiredPermissions` (платформна спека §6.6, спека промоції §8)
    // Пункти `loss:` групи дає звіт, тож без чинного звіту судити нічого
    ...(plan.group !== null && stale.length > 0
      ? stale
      : checkPermissions(
          {
            steps: plan.steps,
            drift: plan.drift,
            permissionItems: [
              ...plan.permissionItems,
              ...(o.mode === "apply" && plan.group !== null
                ? lossItems(o.report!.losses)
                : []),
            ],
          },
          o.allow
        )),
  ]
  if (refusals.length > 0)
    return { status: "refused", attempts: 0, diagnostics: refusals }
  // З хешу в ledger `readAppliedPromotions` виводить «запис застосовано»,
  // тож він мусить бути хешем саме записаного запису. Обидва поля під
  // `planHash`, і розбіжність — зламаний конвеєр плану, а не стан цілі:
  // виняток до BEGIN, а не відмова з кодом
  if (
    plan.promotion !== null &&
    (await promotionRecordHash(plan.promotion.record)) !==
      plan.promotion.recordHash
  )
    throw new Error(
      "the promotion section's recordHash is not the hash of its record"
    )
  // Порожній чи неповний перелік збереження тихо пропустив би доказ рядків і
  // значень (спека промоції §7.2): кожна таблиця запису — рівно один замір у її
  // старих і нових іменах з кожною змапленою колонкою. Розбіжність — так
  // само зламаний конвеєр плану
  if (plan.promotion !== null && !preservesEveryTable(plan.promotion))
    throw new Error(
      "the promotion section does not preserve exactly the tables of its record"
    )
  // Секція кроків даних — те, що раннер виконує, а дозвіл `repair:` і заміри
  // виведено з запису: розбіжність між ними пише не те, що доведено
  // — так само зламаний конвеєр
  if (plan.promotion !== null && !dataMatchesRecord(plan.promotion))
    throw new Error(
      "the promotion section's data steps do not match its record or their measures"
    )
  // Раннер виконує блоки кроків кожен під своїми налаштуваннями: крок
  // наміру після кроку двигуна пішов би під преамбулою. Так кроки будують
  // `analyseOnClone` і план, тож інший порядок — зламаний конвеєр
  // (спека промоції §7.2)
  // Ранг заповнення — ранг двигуна: крок стоїть усередині блоку двигуна
  const ranks = plan.steps.map((s) => ORIGIN_ORDER.indexOf(blockOf(s)))
  if (ranks.some((rank, i) => i > 0 && rank < ranks[i - 1]!))
    throw new Error(
      `plan steps are out of origin order: ${ORIGIN_ORDER.join(", ")}`
    )
  // Раннер вимикає тригери й звіряє лічильник за фактами кроку, а виконує
  // його SQL: SQL, що не є заповненням цих фактів, писав би не ту таблицю чи
  // колонку — зламаний конвеєр плану, як і крок без фактів
  if (
    plan.steps.some(
      (s) =>
        (s.origin === "backfill") !== (s.backfill !== undefined) ||
        (s.backfill !== undefined && s.sql !== backfillAction(s.backfill).sql)
    )
  )
    throw new Error(
      "a backfill step does not match its backfill facts, or a step that is not a backfill carries them"
    )
  // Без переліку перевірок група пройшла б незвіреною
  if (plan.group !== null && plan.groupRows === null)
    throw new Error("a plan carries a group without its row checks")
  // Застосування промоції з COMMIT — лише після репетиції на копії з даними
  // (спека промоції §8). План промоцію без
  // `plpgsql_check` відхиляє, тож такий план — підмінений файл: фаза 7 інакше
  // мовчки дала б `skipped`, а спека вимагає перевірки тіл. Звіт — до
  // будь-якої транзакції: копія й ціль — різні бази, і звіт з іншого плану,
  // сервера чи історії застосувань нічого не каже про цю
  let report: { value: RehearsalReport; hash: string } | undefined
  if (
    o.mode === "apply" &&
    movesTables(plan) &&
    plan.plpgsqlCheck === "unavailable"
  )
    throw new Error(
      "a promotion plan without plpgsql_check cannot be applied: the plan refuses such a promotion"
    )
  if (o.mode === "apply" && movesTables(plan)) {
    if (stale.length > 0)
      return { status: "refused", attempts: 0, diagnostics: stale }
    report = { value: o.report!, hash: await rehearsalHash(o.report!) }
  }

  // Поза артефактом і його хешем: той самий план, застосований удруге, —
  // інше застосування з іншим рядком ledger
  const applyId = globalThis.crypto.randomUUID()
  const end = o.mode === "rehearse" ? "rollback" : "commit"
  for (let attempt = 1; ; attempt++) {
    try {
      const { warnings, evidence, backfills, judged } = await db.transaction(
        target,
        end,
        (tx) => runAttempt(tx, plan, o, timeouts, applyId, parse, report)
      )
      if (end === "commit")
        return {
          status: "committed",
          applyId,
          attempts: attempt,
          diagnostics: warnings,
          backfills,
          ...(judged === undefined
            ? {}
            : { losses: judged.findings.map(countsOnly) }),
        }
      // Докази — лише цієї, останньої спроби: попередні відкочено повтором
      if (evidence === undefined)
        throw new Error("a rehearsal attempt returned no evidence")
      return {
        status: "rolledBack",
        applyId,
        attempts: attempt,
        diagnostics: warnings,
        evidence,
        ...(judged === undefined ? {} : { rows: judged }),
      }
    } catch (error) {
      if (error instanceof AttemptStop)
        return {
          status: error.status,
          attempts: attempt,
          diagnostics:
            plan.group === null || o.mode === "proof"
              ? error.diagnostics
              : error.diagnostics.map(withoutValues),
          ...(error.rows === undefined ? {} : { rows: error.rows }),
        }
      if (error instanceof DefaultPrivilegesRefused)
        return {
          status: "refused",
          attempts: attempt,
          diagnostics: [
            applyDiagnostic("apply.default-privileges", "error", {
              stage: error.stage,
            }),
          ],
        }
      if (error instanceof ApplyConnectionLost)
        return afterLostConnection(
          db,
          target,
          o.mode,
          timeouts,
          applyId,
          attempt
        )
      // Будь-яка інша помилка (збій читання відбитка чи запису стану,
      // підключення) летить далі як є: транзакцію вже відкочено, а
      // класифікує її межа інструмента
      if (!retryable(error)) throw error
      if (attempt >= timeouts.attempts)
        return {
          status: "failed",
          attempts: attempt,
          diagnostics: [
            applyDiagnostic("apply.lock-timeout", "error", {
              attempts: attempt,
            }),
          ],
        }
      await sleep(backoff(attempt, timeouts.backoffMs))
    }
  }
}

/**
 * Рівно один замір на кожну таблицю запису — у її старих і нових іменах, і
 * нічого більше; кожна змаплена колонка запису в ньому є. Замір без колонки
 * не довів би, що її значення лишились.
 */
function preservesEveryTable(
  section: NonNullable<ExecutablePlan["promotion"]>
): boolean {
  const { tables, columns } = section.record
  const { preservation } = section
  return (
    preservation.length === tables.length &&
    tables.every((t) => {
      const found = preservation.filter(
        (p) =>
          p.before.schema === t.schema &&
          p.before.table === t.from &&
          p.after.schema === t.schema &&
          p.after.table === t.to
      )
      if (found.length !== 1) return false
      const measured = new Set(found[0]!.columns.map((c) => c.after))
      // Кожен крок даних таблиці міряється за виразом (спека
      // промоції §7.2): без заміру записані значення ніхто не звірив би
      const filled = new Set(found[0]!.columns.map((c) => c.dataStep))
      return (
        columns
          .filter((c) => c.schema === t.schema && c.table === t.to)
          .every((c) => measured.has(quoteIdent(c.to))) &&
        section.record.dataSteps.every(
          (s, i) =>
            s.schema !== t.schema ||
            s.table !== t.from ||
            filled.has(dataStepId(i))
        )
      )
    })
  )
}

/** Id кроку даних — `d<N>` у порядку `record.dataSteps`. */
const dataStepId = (i: number): string => `d${i + 1}`

/**
 * Секція кроків даних проти запису: рівно одна
 * колонка секції на кожен крок запису — та сама таблиця (старе й нове ім'я з
 * `record.tables`), колонка, вираз і вид; і замір кожної колонки з
 * `dataStep` — точно рендер з секції (`dataMeasure`): вираз, тип запису,
 * бажаний тип і нове ім'я.
 */
function dataMatchesRecord(
  section: NonNullable<ExecutablePlan["promotion"]>
): boolean {
  const { record, data, preservation } = section
  const columns = data.flatMap((t) => t.columns.map((c) => ({ t, c })))
  if (columns.length !== record.dataSteps.length) return false
  const stepsMatch = record.dataSteps.every((s, i) => {
    const found = columns.filter(({ c }) => c.step === dataStepId(i))
    if (found.length !== 1) return false
    const { t, c } = found[0]!
    const table = record.tables.find(
      (r) => r.schema === s.schema && r.from === s.table
    )
    return (
      table !== undefined &&
      t.before.schema === s.schema &&
      t.before.table === s.table &&
      t.before.key === s.key &&
      t.after.schema === table.schema &&
      t.after.table === table.to &&
      c.column === s.column &&
      c.expression === s.expression &&
      c.kind === s.kind
    )
  })
  if (!stepsMatch) return false
  // Кожна колонка заміру з `dataStep` — крок секції, і навпаки
  const measured = preservation.flatMap((p) =>
    p.columns.flatMap((m) => (m.dataStep === undefined ? [] : [{ p, m }]))
  )
  if (measured.length !== columns.length) return false
  return columns.every(({ t, c }) => {
    const found = measured.filter(({ m }) => m.dataStep === c.step)
    if (found.length !== 1) return false
    const { p, m } = found[0]!
    const newType = record.typeChanges.find(
      (x) =>
        x.schema === t.after.schema &&
        x.table === t.after.table &&
        x.column === c.column
    )?.to
    const expected = dataMeasure(c, newType)
    return (
      p.before.schema === t.before.schema &&
      p.before.table === t.before.table &&
      p.after.schema === t.after.schema &&
      p.after.table === t.after.table &&
      m.before === expected.before &&
      m.after === expected.after
    )
  })
}

/**
 * Транзакція репетиції з виміром: міряє кожен
 * `query`, хоч би звідки він ішов (раннер, відбиток, перевірки тіл, замки,
 * `withLocalSettings`, кроки даних), і приписує його поточній фазі. SQL і
 * порядок операторів не змінює: лише читає годинник до й після.
 *
 * Схема id записів `steps` (одне правило, кожен оператор — рівно один
 * запис; схема звіту `rehearsalReportSchema` тримає її закритою):
 * - оператор кроку плану — id кроку (`s<N>`); сторожі кроку — порядкові;
 * - оператор таблиці даних — `compute-table-<n>` (CTAS фази 8) і
 *   `write-table-<n>` (єдиний `UPDATE` фази 10), `n` — номер таблиці в
 *   секції `data` від 1. Кілька кроків даних таблиці — один `UPDATE`, тож
 *   один запис; `d<N>` id запису не буває. Слово `table` відрізняє їх від
 *   порядкових id тих самих фаз (`compute-<k>`);
 * - `constraints-data` — `SET CONSTRAINTS ALL IMMEDIATE` після запису даних
 *   (фаза `write`), `constraints-deferred` — той самий оператор фази 13
 *   (фаза `deferred`);
 * - решта — `<фаза>-<k>`, `k` — номер оператора без власного id у цій фазі
 *   цієї спроби від 1 (заміри, сторожі, перевірки тіл, відбиток, замки,
 *   налаштування, тригери тощо).
 * Власний id (`setPhase(phase, step)`) називає лише наступний оператор:
 * так один id не дістається двом операторам.
 *
 * Обгортка живе одну спробу: нумерація й докази — лише останньої спроби,
 * не злиття спроб, бо попередні відкочено повтором.
 *
 * Тривалості — сирі, як їх дав годинник; округлює й сумує фази лише
 * `rehearsalReport`. Тому кожен запис несе свою фазу.
 *
 * `extract` міряється лише в `extractMs` фази, а не записом `steps`: витяг є тільки
 * у фазі 18 репетиції (`proveWithEngine`) і на шляху відмови фази 17
 * (`divergedPaths`, де будь-який збій витягу — текст параметра й відкат).
 * Успішне застосування витягу не робить (тест «never extracts on a
 * successful apply»), тож тайм-аут оператора, виведений із найдовшого
 * оператора, його не обірве, а витяг у максимумі роздув би тайм-аут.
 */
export function timedTransaction(
  tx: ApplyTransaction,
  clock: () => number
): ApplyTransaction & {
  setPhase(phase: RehearsalPhase, step?: string): void
  durations(): RehearsalTimings
} {
  // Час витягу за фазою; ключі — ще й порядок входу у фази
  const phases = new Map<RehearsalPhase, number>()
  const ordinals = new Map<RehearsalPhase, number>()
  const steps: RehearsalTimings["steps"] = []
  let current: RehearsalPhase | undefined
  let named: string | undefined
  const inPhase = (): RehearsalPhase => {
    if (current === undefined)
      throw new Error("a rehearsal statement ran before any phase")
    return current
  }
  const timed = async <T>(
    run: () => Promise<T>,
    record: (ms: number) => void
  ): Promise<T> => {
    const start = clock()
    try {
      return await run()
    } finally {
      record(clock() - start)
    }
  }
  return {
    setPhase(phase, step) {
      current = phase
      named = step
      if (!phases.has(phase)) phases.set(phase, 0)
    },
    query(sql, params) {
      const phase = inPhase()
      let id = named
      named = undefined
      if (id === undefined) {
        const k = (ordinals.get(phase) ?? 0) + 1
        ordinals.set(phase, k)
        id = `${phase}-${k}`
      }
      const step = id
      return timed(
        () => tx.query(sql, params),
        (ms) => steps.push({ id: step, phase, ms })
      )
    },
    extract(scope) {
      const phase = inPhase()
      return timed(
        () => tx.extract(scope),
        (ms) => phases.set(phase, phases.get(phase)! + ms)
      )
    },
    durations: () => ({
      phases: [...phases].map(([phase, extractMs]) => ({ phase, extractMs })),
      steps: [...steps],
    }),
  }
}

/**
 * Позначка фази репетиції: `step` — id наступного оператора. Поза
 * репетицією нічого не робить.
 */
type Mark = (phase: RehearsalPhase, step?: string) => void

/** Відмова за переписом `EXECUTE` (спека `2026-12-25-sql-origin-design.md` §5.1). */
async function refuseForeignExecute(
  tx: ApplyTransaction,
  plan: ExecutablePlan
): Promise<void> {
  const refusal = foreignExecuteDiagnostic(
    await foreignExecute(tx, plan.scope.schemas),
    "error"
  )
  if (refusal !== undefined) throw new AttemptStop("refused", [refusal])
}

/**
 * Одна спроба — оператори по черзі (спека промоції §7.2); номери фаз — у коментарях
 * нижче, порядок блоків — спека промоції §7.2 «Порядок транзакції».
 * Нормальне повернення означає `COMMIT` (чи `ROLLBACK` репетиції) і несе
 * попередження спроби; кожна відмова — виняток.
 */
async function runAttempt(
  raw: ApplyTransaction,
  plan: ExecutablePlan,
  o: ExecuteOptions,
  timeouts: ApplyTimeouts,
  applyId: string,
  parse: SqlParser,
  report: { value: RehearsalReport; hash: string } | undefined
): Promise<{
  warnings: EngineDiagnostic[]
  evidence?: RehearsalEvidence
  backfills: BackfillResult[]
  judged?: RowFindings
}> {
  // Докази лише в репетиції: застосування й копія доказу йдуть повз обгортку
  const timed =
    o.mode === "rehearse"
      ? timedTransaction(raw, o.clock ?? (() => globalThis.performance.now()))
      : undefined
  const tx: ApplyTransaction = timed ?? raw
  const phase: Mark = (name, step) => timed?.setPhase(name, step)

  // 1. Одне застосування на базу; зайнято — одразу відмова, без повторів
  phase("advisory")
  const [lock] = await tx.query<{ locked: boolean }>(
    `SELECT pg_try_advisory_xact_lock(${APPLY_ADVISORY_LOCK}) AS locked`
  )
  if (lock?.locked !== true) throw stop("refused", "apply.busy")

  // Сервер, старіший за мінімум платформи, — відмова одразу після замка:
  // жодна наступна фаза не впаде сирою помилкою версійно залежного
  // читання. Копія доказу — інша база, її версію перевіряє двигун
  if (o.mode !== "proof") {
    phase("targetChecks")
    const unsupported = await serverVersionRefusal(tx)
    if (unsupported !== undefined)
      throw new AttemptStop("refused", [unsupported])
    // Власник без BYPASSRLS після плану (ALTER ROLE між планом і
    // застосуванням) — відмова до першого кроку, у ledger нічого
    const ownerGate = await checkOwnerAttributes(tx)
    if (ownerGate !== undefined) throw new AttemptStop("refused", [ownerGate])
  }

  // 1a. План побудовано для своєї ролі: від неї залежать замки (право на
  // явний `LOCK`), власники й шлях запису. `current_user`, бо сесія входу
  // може переключитися на іншу роль налаштуванням `role`. Копія доказу —
  // інша база, можливо з іншою роллю адміністрування
  phase("role")
  const [who] = await tx.query<{ role: string }>("SELECT current_user AS role")
  if (who === undefined) throw new Error("current_user returned no row")
  if (o.mode !== "proof" && who.role !== plan.role)
    throw stop("refused", "apply.role-mismatch", {
      plan: plan.role,
      current: who.role,
    })

  // 1б. Перепис `EXECUTE` — до замірів і кроків даних: вони вже виконують SQL
  // плану. Після звірки ролі, бо роль сесії сама є суб'єктом: для чужої ролі
  // порада була б не про ту ваду
  if (o.mode !== "proof") {
    phase("targetChecks")
    await refuseForeignExecute(tx, plan)
  }

  // 2. `SET LOCAL` параметрів не приймає; `set_config(…, true)` — те саме
  // в межах транзакції, тож за пулером тайм-аут не осяде на чужому backend
  phase("timeouts")
  await tx.query(
    "SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true), set_config('idle_in_transaction_session_timeout', $3, true)",
    [
      `${timeouts.lockTimeoutMs}ms`,
      `${timeouts.statementTimeoutMs}ms`,
      `${timeouts.idleInTransactionMs}ms`,
    ]
  )

  // 3. Роллю API схему не змінюють (спека П2 §8.6)
  const apiRoles: readonly string[] = Object.values(PROVIDER_API_ROLES)
  if (apiRoles.includes(who.role))
    throw stop("refused", "apply.api-role", { role: who.role })

  // 4. Ланцюжок: план застосовний лише до стану, від якого його побудовано.
  // Копія доказу стану застосування не має, тож там перевіряти нічого
  phase("chain")
  if (o.mode !== "proof") await checkChain(tx, plan.fromHash)

  phase("targetChecks")
  // 4c. FK таблиць сліду — ті самі, з якими план рахував замки (спека
  // промоції §7.2): відбиток бачить лише межу, а FK таблиці поза нею, що
  // з'явився після плану, займав би її посеред кроків, а не наперед. Те саме
  // читання, що й у плані, до блокувань і без повтору. Копія доказу несе лише межу: FK поза нею там немає
  if (o.mode !== "proof" && plan.foreignKeys.subjects.length > 0) {
    const live = await readLiveForeignKeys(tx, plan.foreignKeys.subjects)
    // Канонічна форма, а не JSON.stringify: план із файлу розібрано схемою
    // артефакту, і порядок його ключів не мусить збігатися з порядком читача
    if (canonicalize(live) !== canonicalize(plan.foreignKeys.live))
      throw stop("refused", "apply.target-changed", {
        sections: "foreignKeys",
      })
  }

  // 4d. Режим `plpgsql_check` (спека промоції §7.2): план, що чекає
  // розширення, а його немає ні в базі, ні серед доступних серверу, — відмова,
  // що називає розширення: інакше сирий `CREATE EXTENSION` у фазі 7 чи звірка
  // «ціль змінилася» не сказали б, що бракує пакета на сервері (копія
  // репетиції часто живе на іншому сервері). План, що застав розширення
  // встановленим, а його в базі вже немає, — ціль уже не та. Розширення на
  // місці, але без прав ролі, — не звірка, а збій перевірки
  // (`apply.plpgsql-check-unavailable` у фазі 7). Перехід «тимчасове →
  // встановлене» допустимий. Копія доказу розширення цілі може не мати — там
  // раннер бере його сам або попереджає
  if (o.mode !== "proof" && plan.plpgsqlCheck !== "unavailable") {
    const presence = await readPlpgsqlCheckPresence(tx)
    if (!presence.installed && !presence.available)
      throw stop("refused", "apply.extension-unavailable", {
        extension: PLPGSQL_CHECK,
      })
    if (plan.plpgsqlCheck === "installed" && !presence.installed)
      throw stop("refused", "apply.target-changed", {
        sections: "plpgsqlCheck",
      })
  }

  // 4e. Доказ, що база — саме та ціль, від якої план (спека
  // промоції §8): факти сервера й голова ledger. Відбиток не бачить ні
  // упорядкування, ні історії застосувань, а копія на іншому сервері чи з
  // окремими застосуваннями тих самих планів пройшла б ланцюжок і відбиток.
  // До блокувань і без повтору, як 4c–4d; копія доказу — інша база. Версію
  // сервера вже звірено одразу після замка застосування. На репетиції
  // розбіжність означає не «ціль змінилася», а «це не копія цієї цілі»:
  // перепланування на цілі дасть ті самі факти й голову, тож відмова називає
  // причину `cause: "copy"` (і різні факти) й радить зробити копію наново
  let identity: { server: ServerFacts; ledgerHead: string | null } | undefined
  if (o.mode !== "proof") {
    const copy = o.mode === "rehearse"
    const server = await readServerFacts(tx)
    const facts = differingServerFacts(plan.server, server)
    if (facts.length > 0)
      throw stop("refused", "apply.target-changed", {
        sections: "server",
        ...(copy ? { cause: "copy", facts: facts.join(", ") } : {}),
      })
    const ledgerHead = await readLedgerHead(tx)
    if (ledgerHead !== plan.ledgerHead)
      throw stop("refused", "apply.target-changed", {
        sections: "ledger",
        ...(copy ? { cause: "copy" } : {}),
      })
    identity = { server, ledgerHead }
  }

  // 5. Блокування наперед за слідом кроків — одна точка очікування замість
  // очікувань посеред кроків. Від сильнішого режиму до слабшого, усередині —
  // порядок артефакту, детермінований (спека промоції §7.2)
  // Копія доказу несе лише межу двигуна й базу провайдера: таблиці поза
  // межею (скажімо, та, що посилається на колонку зі зміною типу) там може
  // не бути, і `LOCK` на ній дав би хибну відмову доказу
  phase("lock")
  const locks =
    o.mode === "proof" ? await presentLocks(tx, plan.locks) : plan.locks
  for (const mode of [...TABLE_LOCK_MODES].reverse())
    await lockTables(tx, locks, mode)

  // 6. Ціль та сама, що при плануванні. Під блокуваннями п.5 чужа DDL на
  // цих таблицях до кроків уже неможлива. З власником порівнює лише
  // застосування (ціль ↔ ціль): копію репетиції могли відновити з бекапу під
  // іншими власниками (спека промоції §8), а копія доказу — інша база
  // з іншою роллю сесії. Чи різнилася секція власника на репетиції,
  // запам'ятовуємо структурно: відмова фази 6 чи 18 тоді називає причину,
  // а не сирий diff. ACL не нормалізуємо відносно власника — це послабило б
  // доказ ідентичності
  phase("fingerprint")
  const targetFingerprint = await readFingerprint(tx, plan.scope)
  const changed = differing(plan.targetFingerprint, targetFingerprint, {
    owner: o.mode === "apply",
  })
  const ownersDiffer =
    o.mode === "rehearse" &&
    differing(plan.targetFingerprint, targetFingerprint, {
      owner: true,
    }).includes("owner")
  // Причина «власники» — лише коли, крім власника, різниться самий ACL (він
  // пишеться відносно власника). Будь-яка інша секція — справжня зміна
  // схеми, і порада «відновіть з --no-owner» її б сховала
  if (changed.length > 0)
    throw stop("refused", "apply.target-changed", {
      sections: changed.join(", "),
      ...(ownersDiffer && changed.every((s) => s === "acl")
        ? { cause: "owners" }
        : {}),
    })

  // 6a. Заміри збереження «до» — у старих іменах, до першого кроку
  // (спека промоції §7.2), під закріпленими налаштуваннями даних: текст
  // значень залежить від налаштувань, тож репетиція й робота мусять мірити
  // однаково (спека промоції §7.2)
  const preserved = plan.promotion?.preservation ?? []
  const data = plan.promotion?.data ?? []
  const filled = new Map(
    data.flatMap((t) => t.columns.map((c) => [c.step, c] as const))
  )
  phase("measureBefore")
  const before = await underDataSettings(tx, preserved, () =>
    measureBefore(tx, preserved, filled, parse)
  )
  const warnings: EngineDiagnostic[] = []

  // Група має свій доказ збереження (11в); тут лише кількості рядків
  const unitRows = [
    ...preserved.map((t, i) => ({
      ...oldName(t),
      rows: countOf(before[i]!.rows),
    })),
    ...(o.mode === "proof" || plan.group === null
      ? []
      : await countGroupRows(tx, plan.group)),
  ]

  // 6c. Рядки цілі проти копії репетиції й тайм-аут оператора зі звіту
  // (спека промоції §8) — лише застосування промоції чи групи, під замками,
  // з лічильників 6a. До 6c діє типовий тайм-аут раннера
  if (report !== undefined)
    await checkCopyRows(tx, report.value, unitRows, o, warnings)

  // 6b. Таблиці, що є до кроків: звірка сліду дивиться лише на них, бо
  // створена планом таблиця нікого не блокує. Застосування з COMMIT звірки
  // не робить — це перевірка моделі сліду на доказі й репетиції
  if (o.mode !== "apply") phase("existing")
  const existing = o.mode === "apply" ? undefined : await readExistingTables(tx)

  // 7. Базова лінія тіл функцій — у тій самій транзакції, під блокуваннями,
  // до першого кроку (спека промоції §7.2): помилка, що була до плану,
  // не стає відмовою після нього
  const revalidation = revalidationSettings(plan.revalidationSearchPath)
  const plpgsqlCheck = () => readPlpgsqlChecked(tx, plan, o, warnings)
  phase("baseline")
  const baseline = await withLocalSettings(tx, revalidation, async () => ({
    validators: await readValidatorErrors(tx),
    plpgsql: await plpgsqlCheck(),
  }))

  // 7а. Глобальні типові привілеї ролі — вбудовані, доки вона створює об'єкти
  // (спека промоції §7.2 «Типові привілеї ролі»): і тимчасові таблиці
  // обчислення, яких роль інакше могла б не прочитати, і об'єкти кроків. В
  // усіх режимах: репетиція й доказ ідуть тим самим шляхом
  phase("privilegesNeutralize")
  const defaultPrivileges = await neutralizeDefaultPrivileges(tx)

  // 8. Обчислення кроків даних у старих іменах, до кроків наміру (спека
  // промоції §7.2), лише в режимі реплікації `origin`
  // (`requireOriginReplication`)
  // Блок — за іменем походження, а не за позицією: новий блок у
  // `ORIGIN_ORDER` інакше мовчки зсунув би решту під чужу фазу
  const block = (origin: (typeof ORIGIN_ORDER)[number]) =>
    plan.steps.filter((s) => blockOf(s) === origin)
  let computed = new Map<string, number>()
  phase("compute")
  if (data.length > 0) {
    await requireOriginReplication(tx)
    computed = await withLocalSettings(tx, DATA_SETTINGS, () =>
      computeData(tx, data, (id) => phase("compute", id))
    )
  }

  // 9. Кроки наміру — під налаштуваннями транзакції
  phase("intent")
  await runSteps(tx, block("intent"), parse, (id) => phase("intent", id))

  // 9а. Перехід групи (спека промоції §5, кроки 1–5) — до двигуна: далі двигун
  // бачить канонічні назви з обох боків
  // Звірка рядків стоїть між обчисленням і першою зміною бази. Копія доказу
  // рядків не має, а кожен запит звірки план уже виконав на ній
  const group = block("group")
  let judged: RowFindings | undefined
  let kept: KeptRows[] = []
  if (plan.group !== null) {
    phase("measureBefore")
    kept = keptRows(plan.group, o.mode === "rehearse")
    await keepGroupRows(tx, kept)
  }
  // Група без жодного кроку (назви ті самі, реквізити голі) звіряється так
  // само: нові правила її рядкам ставить двигун
  const isJudged = plan.group !== null && o.mode !== "proof"
  if (isJudged)
    judged = await judgeGroup(
      tx,
      {
        move: plan.group!,
        rows: plan.groupRows!,
        steps: group.filter((s) => s.data === "compute"),
        counts: unitRows,
      },
      o,
      phase
    )
  const moving = isJudged ? group.filter((s) => s.data !== "compute") : group
  if (moving.length > 0) {
    phase("group")
    await runGroupBlock(tx, moving, parse, (id) => phase("group", id))
  }

  // 10. Запис кроків даних — після наміру (колонка-ціль уже є) і до кроків
  // двигуна (сторож звуження бачить записане, `SET NOT NULL` іде після).
  // Відкладене — один раз після запису всіх таблиць (спека промоції §7.2): раніше
  // воно перевірило б проміжний стан, де записано лише частину одиниці.
  // І до увімкнення тригерів: увімкнення — `ALTER TABLE`, а з відкладеними
  // подіями на таблиці він падає `55006`, як і наступна DDL тієї самої
  // таблиці. Відновити «як було» не можна: `ALL DEFERRED` відклав би й
  // обмеження `INITIALLY IMMEDIATE`, а фаза 13 однаково робить те саме для
  // решти плану. Відкладені тригери користувача спрацьовують уже під
  // налаштуваннями транзакції, як у фазі 13: закріплений `search_path`
  // зламав би тіло, що називає об'єкти без схеми. Результат запису
  // (обчислено й записано за таблицею) — для звіту репетиції
  phase("write")
  let written: Awaited<ReturnType<typeof writeData>> = []
  if (data.length > 0) {
    written = await withLocalSettings(tx, DATA_SETTINGS, () =>
      writeData(tx, data, computed, (id) => phase("write", id))
    )
    phase("write", "constraints-data")
    await constraintsNow(tx, "data")
    await enableTriggers(tx, data)
  }
  // 11. Кроки двигуна разом зі сторожами — під преамбулою, такою, як її
  // записав план, і з поверненням налаштувань транзакції після них. Пару
  // виконуємо лише разом із ревалідацією (спека промоції §7.2):
  // `check_function_bodies = off` пропускає тіло, яке ловить фаза 15.
  // Кроки заповнення блоку — у порядку плану, кожен окремим викликом під
  // своїми налаштуваннями (платформна спека §6.6)
  phase("engine")
  const backfills = await runEngineBlock(
    tx,
    plan,
    block("engine"),
    parse,
    (id) => phase("engine", id)
  )
  // 11а′. Кроки нумерації (`docs/architecture/numbering.md` «План
  // застосування») — після двигуна (таблиці й тригери вже є) і до копій носіїв,
  // `versions` і засіву: засів вставляє рядки, і призначення дало б їм номер з
  // ще не засіяного лічильника. Раннер копій:
  // `row_security = off` — під `FORCE ROW LEVEL SECURITY` вибірка реєстру
  // інакше мовчки пропустила б рядки, яких не пропускають політики, і реєстр
  // мав би дірки, а унікальність — ні
  const numbering = block("numbering")
  if (numbering.length > 0) {
    phase("numbering")
    await runCarrierSteps(tx, numbering, parse, (id) => phase("numbering", id))
  }
  // 11а. Кроки копій носіїв (спека промоції §7.2) — після двигуна: колонку-копію
  // створює він, а кроки даних промоції (фаза 10) йдуть ще до нього. Фаза —
  // лише для непорожнього блоку: план без копій лишає журнал фаз як був.
  // Позначка — до перевірки режиму, тож її час рахується фазі копій
  const carriers = block("carriers")
  if (carriers.length > 0) {
    phase("carriers")
    await runCarrierBlock(tx, carriers, parse, (id) => phase("carriers", id))
  }
  // 11б. Блок `versions` (засів послідовності версій, епоха) — лише для
  // непорожнього блоку. Ці кроки пишуть версію з вимкненими тригерами, тож
  // `touch` синхронного коміту не ставить: умова в одному місці
  const versions = block("versions")
  if (versions.length > 0) {
    phase("versions")
    await tx.query(RAISE_SYNCHRONOUS_COMMIT_SQL)
    await runVersionSteps(tx, versions, parse, (id) => phase("versions", id))
  }
  // 11в. Збереження рядків групи (спека промоції §7.2) — до засіву: він
  // законно додає передвизначені рядки
  let moved: TableRows[] = []
  if (kept.length > 0) {
    phase("measureAfter")
    moved = await proveGroupRows(tx, kept)
  }
  // 11г. Кроки засіву (Р-B2-7) — після DDL і блоку `versions`, тим самим
  // раннером, що й копії: вставка мусить пройти тригери рядка (`origin`), а
  // `row_security = off` під `FORCE ROW LEVEL SECURITY` не пропустить рядок
  // мовчки. Фаза — лише для непорожнього блоку
  const seeds = block("seeds")
  if (seeds.length > 0) {
    phase("seeds")
    await runCarrierSteps(tx, seeds, parse, (id) => phase("seeds", id))
  }
  // 12. Відновлення типових привілеїв — після останнього кроку, що створює
  // об'єкти, і до перевірок: перевидання й запис стану прав не дають
  phase("privilegesRestore")
  await restoreDefaultPrivileges(tx, defaultPrivileges)

  // 12a. Перевидання функцій (спека промоції §7.2, «Перевидання функцій»):
  // тепла сесія пулу інакше лишається з планом plpgsql, скомпільованим до
  // кроків. Після кроків — щоб кожна перевірка після них бачила вже
  // перевидане; на верхньому рівні, без SAVEPOINT — у тій самій транзакції,
  // що й зміна. Фаза — лише коли вона йде: план без кроків журнал не змінює
  if (plan.steps.length > 0) {
    phase("reissue")
    const skipped = await reissueFunctions(tx, plan.scope.schemas)
    // Копія доказу попередження не дає: набір судиться на цілі при
    // застосуванні, власники копії можуть бути іншими
    if (o.mode !== "proof") warnings.push(...reissueSkippedWarning(skipped))
  }

  // 13. Відкладені обмеження спрацьовують тут, а не при `COMMIT`: `ROLLBACK`
  // репетиції їх не запускає, і порушення лишилося б непоміченим. Стоїть до
  // замірів «після», бо відкладений тригер користувача може змінити рядки
  phase("deferred", "constraints-deferred")
  await constraintsNow(tx, "steps")

  // 14. Заміри «після» — у нових іменах, після кроків, під тими самими
  // закріпленими налаштуваннями даних, що й «до»: текст значень порівнюваний
  phase("measureAfter")
  const proven = await underDataSettings(tx, preserved, () =>
    provePreservation(tx, preserved, before, parse)
  )

  // 15. Ревалідація тіл проти базової лінії. `plpgsql_check`, пропущений до
  // кроків, пропускається й після: порівнювати нема з чим. Сліпі функції
  // називає попередження застосування й репетиції; копія доказу його не дає, бо вивід плану вже назвав
  // перелік цілі
  phase("revalidation")
  const after = await withLocalSettings(tx, revalidation, async () => ({
    validators: await readValidatorErrors(tx),
    plpgsql:
      baseline.plpgsql === "skipped"
        ? ("skipped" as const)
        : await plpgsqlCheck(),
    blind:
      o.mode === "proof"
        ? []
        : await readBlindFunctions(
            tx,
            plan.plpgsqlCheck === "unavailable" ? "unavailable" : "available",
            plan.platformFunctions
          ),
  }))
  checkFunctionErrors([
    [baseline.validators, after.validators],
    ...(baseline.plpgsql === "skipped" || after.plpgsql === "skipped"
      ? []
      : [[baseline.plpgsql, after.plpgsql] as const]),
  ])

  // 16. Недійсне (`NOT VALID`, невдалий `CONCURRENTLY`), чого немає в
  // бажаному стані, не лишається: відбиток таке не завжди відрізняє
  phase("validity")
  const desiredInvalid = new Set(plan.desiredInvalid)
  const invalid = (await readInvalidObjects(tx, plan.scope)).filter(
    (object) => !desiredInvalid.has(object)
  )
  if (invalid.length > 0)
    throw stop("failed", "apply.constraint-invalid", {
      objects: invalid.join("; "),
    })

  // 17. Результат — бажаний стан доказу; без `owner`, бо бажана тінь — інша
  // база. На цілі розбіжність називає ще й шляхи моделі, поки зміни кроків
  // живі; на копії доказу їх уже дає план «копія → тінь» у `prove()`
  phase("verify")
  const resultFingerprint = await readFingerprint(tx, plan.scope)
  const diverged = differing(plan.desiredFingerprint, resultFingerprint, {
    owner: false,
  })
  if (diverged.length > 0)
    throw stop("failed", "apply.verify-failed", {
      sections: diverged.join(", "),
      ...(o.mode === "proof" ? {} : { paths: await divergedPaths(tx, plan) }),
    })

  // 18. Повний доказ двигуна: після кроків ціль, витягнута тим самим
  // з'єднанням, не має плану до бажаного каталогу. Відбиток із фази 17
  // бачить не все, що бачить двигун, а репетиція — єдине місце, де цей
  // доказ дешево перевірити до `COMMIT`
  if (o.mode === "rehearse") {
    phase("proof")
    await proveWithEngine(tx, plan, o.rehearsal, ownersDiffer, parse)
  }

  // 18а. Той самий перепис після всіх змін: функцію міг відкрити чи створити
  // сам крок. Копію доказу не звіряє: ціль уже перевірено до побудови копії, а
  // копія — окрема база
  if (o.mode !== "proof") {
    phase("targetChecks")
    await refuseForeignExecute(tx, plan)
  }

  // 19. Стан у тій самій транзакції. Marker отримує повний відбиток
  // результату з власником: наступний гейт порівнює ціль ↔ ціль. Прийнятий
  // дрейф лишається в ledger, а marker стає новою базою (платформна спека §6.2)
  phase("state")
  for (const statement of writeApplyStateStatements({
    planHash: o.planHash,
    fromHash: plan.fromHash,
    toHash: plan.toHash,
    snapshot: o.snapshot,
    runtimeCatalog: o.runtimeCatalog,
    scope: plan.scope,
    catalog: plan.resultCatalog,
    engine: plan.engine,
    targetFingerprint,
    resultFingerprint,
    allow: o.allow,
    drift: plan.drift,
    promotion:
      plan.promotion === null
        ? null
        : { hash: plan.promotion.recordHash, record: plan.promotion.record },
    // Хеш звіту — лише застосування промоції; решта пише SQL NULL
    rehearsalHash: report?.hash ?? null,
    applyId,
  }))
    await tx.query(statement.sql, statement.params)

  // 19a. Звірка сліду перед відкатом репетиції чи кінцем доказу: замок,
  // якого слід плану не передбачив, — прогалина моделі сліду
  if (existing !== undefined) phase("footprint")
  const gaps =
    existing === undefined ? [] : await footprintGaps(tx, plan, existing)
  // 20. `COMMIT` чи `ROLLBACK` виконує порт за `end`
  return {
    backfills,
    ...(judged === undefined ? {} : { judged }),
    warnings: [
      ...warnings,
      ...blindWarning(after.blind),
      ...gaps.map((gap) =>
        applyDiagnostic("apply.lock-footprint-exceeded", "warning", gap)
      ),
    ],
    ...(timed === undefined || identity === undefined
      ? {}
      : {
          evidence: {
            ...identity,
            rows: unitRows,
            losses: (judged?.findings ?? []).map(countsOnly),
            durations: timed.durations(),
            data: written,
            backfills: backfills.map(
              ({ step, schema, table, column, rows }) => ({
                step,
                schema,
                table,
                column,
                rows,
              })
            ),
            preservation: [
              ...preserved.map((t, i) => ({
                ...oldName(t),
                rows: countOf(proven[i]!.rows),
              })),
              ...moved,
            ],
            plpgsqlCheck:
              baseline.plpgsql === "skipped" || after.plpgsql === "skipped"
                ? "skipped"
                : {
                    mode: plan.plpgsqlCheck,
                    baseline: baseline.plpgsql.errors,
                    after: after.plpgsql.errors,
                  },
            // Звірені з живими перед вимкненням (фаза 10), у старих іменах
            triggers: data.flatMap((t) =>
              t.triggers.map((trigger) => ({
                schema: t.before.schema,
                table: t.before.table,
                name: trigger.name,
                enabled: trigger.enabled,
              }))
            ),
            lockFootprint: gaps,
          },
        }),
  }
}

/**
 * Налаштування фази 12a — допустимі пари преамбули двигуна, а не
 * `plan.preamble`: двигун прибирає з преамбули `check_function_bodies`, коли
 * план не чіпає функцій, а саме такий план — випадок перевидання; з увімкненою
 * перевіркою валідатор мови впав би на тілі з некваліфікованими іменами під
 * `search_path = pg_catalog`. Той самий шлях — і для друку тексту, і для
 * його розбору: текст розбирається так, як надрукований.
 */
const REISSUE_SETTINGS: readonly EngineSetting[] = Object.entries(
  ENGINE_PREAMBLE_ALLOWED
).map(([name, value]) => ({ name, value }))

/**
 * Набір перевидання: функції `sql` і `plpgsql` схем межі плану без агрегатів
 * (`pg_get_functiondef` їх не друкує) і без членів розширень — обсяг той
 * самий, що в перевірки тіл (`FUNCTION_SCOPE_SQL`), звужений до межі. Інших
 * мов не беремо: кеш планів сесії мають лише ці дві. `skip` — чому функцію
 * не перевидати: `owner` — роль застосування без привілеїв власника (той
 * самий предикат, що в гейта власника плану), `schema-create` — без `CREATE`
 * на схему; обидві умови Postgres ставить `CREATE OR REPLACE`. Порядок
 * детермінований — репетиція й робота йдуть однаково.
 */
const REISSUE_SET_SQL = `SELECT p.oid::pg_catalog.regprocedure::text AS name,
       pg_catalog.pg_get_functiondef(p.oid) AS definition,
       CASE
         WHEN NOT ${sessionHasOwnerPrivilegesSql("p.proowner")} THEN 'owner'
         WHEN NOT pg_catalog.has_schema_privilege(n.oid, 'CREATE')
           THEN 'schema-create'
       END AS skip
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  JOIN pg_catalog.pg_language l ON l.oid = p.prolang
 WHERE ${FUNCTION_SCOPE_SQL}
   AND n.nspname = ANY($1::text[])
   AND p.prokind <> 'a'
   AND l.lanname IN ('sql', 'plpgsql')
 ORDER BY n.nspname, p.oid::pg_catalog.regprocedure::text`

/** Функція набору, яку роль застосування не може перевидати, і чому. */
interface SkippedFunction {
  name: string
  skip: "owner" | "schema-create"
}

/**
 * Фаза 12a: кожна функція набору, яку роль може замінити, — `CREATE OR
 * REPLACE` її ж текстом окремим оператором. Збій, що не повторюється, —
 * відмова з іменем функції, а не пропуск: інакше тепла сесія мовчки
 * лишилася б зі старим планом. Решту набору повертає для попередження.
 */
async function reissueFunctions(
  tx: ApplyTransaction,
  schemas: readonly string[]
): Promise<SkippedFunction[]> {
  return withLocalSettings(tx, REISSUE_SETTINGS, async () => {
    const functions = await tx.query<{
      name: string
      definition: string
      skip: SkippedFunction["skip"] | null
    }>(REISSUE_SET_SQL, [schemas])
    const skipped: SkippedFunction[] = []
    for (const f of functions) {
      if (f.skip !== null) {
        skipped.push({ name: f.name, skip: f.skip })
        continue
      }
      try {
        await tx.query(f.definition)
      } catch (error) {
        if (!(error instanceof ApplyDbError) || retryable(error)) throw error
        throw stop("failed", "apply.function-reissue-failed", {
          function: f.name,
          sqlstate: error.sqlstate ?? "unknown",
          error: error.message,
        })
      }
    }
    return skipped
  })
}

/**
 * Попередження про функції, яких фаза 12a не перевидала: їхні плани в теплих
 * сесіях — відповідальність власника (спека промоції §7.2).
 */
function reissueSkippedWarning(
  skipped: readonly SkippedFunction[]
): EngineDiagnostic[] {
  return skipped.length === 0
    ? []
    : [
        applyDiagnostic("apply.function-reissue-skipped", "warning", {
          count: skipped.length,
          functions: skipped
            .slice(0, FUNCTION_LIMIT)
            .map((f) => `${f.name} (${f.skip})`)
            .join(", "),
        }),
      ]
}

/**
 * Фаза 6c. Таблиця з рядками на цілі й порожня на копії — відмова: репетиція
 * не довела нічого про її дані (кроки даних, сторожі, тривалості). Менше
 * рядків на копії — попередження: тривалості звіту недооцінюють ціль, і
 * формула тайм-ауту масштабує їх відношенням. Явний `statementTimeoutMs`
 * людини має перевагу: злиті `timeouts` уже несуть типове значення, тож
 * дивимося на заданий. `statement_timeout` немає ні в `DATA_SETTINGS`, ні в
 * преамбулі, ні в ревалідації, тож `withLocalSettings` його не перекриє.
 */
async function checkCopyRows(
  tx: ApplyTransaction,
  report: RehearsalReport,
  target: readonly TableRows[],
  o: ExecuteOptions,
  warnings: EngineDiagnostic[]
): Promise<void> {
  for (const t of target) {
    // Склад звіту звірено до транзакції (`rehearsalRefusals`)
    const copy = report.rows.find(
      (r) => r.schema === t.schema && r.table === t.table
    )
    if (copy === undefined)
      throw new Error(`the rehearsal report has no rows of ${t.table}`)
    const table = `${t.schema}.${t.table}`
    if (t.rows > 0 && copy.rows === 0)
      throw stop("refused", "apply.rehearsal-copy-empty", { table })
    if (copy.rows < t.rows)
      warnings.push(
        applyDiagnostic("apply.rehearsal-fewer-rows", "warning", {
          table,
          copy: copy.rows,
          target: t.rows,
        })
      )
  }
  if (o.timeouts?.statementTimeoutMs !== undefined) return
  const timeout = statementTimeoutFromReport(report, target)
  // Притиснутий до межі Postgres тайм-аут фактично знято: людина має знати,
  // що жоден оператор цього застосування не обірветься за часом
  if (timeout.clamped)
    warnings.push(
      applyDiagnostic("apply.rehearsal-timeout-unbounded", "warning", {
        computed: timeout.computed,
        limit: timeout.ms,
      })
    )
  await tx.query(
    "SELECT pg_catalog.set_config('statement_timeout', $1, true)",
    [`${timeout.ms}ms`]
  )
}

/** Рядки таблиці одиниці чи групи в старих іменах. */
type TableRows = { schema: string; table: string; rows: number }

/** Таблиця заміру в старих іменах — як її знає ціль і звіт репетиції. */
const oldName = (t: PreservedTable): { schema: string; table: string } => ({
  schema: t.before.schema,
  table: t.before.table,
})

/**
 * `SET CONSTRAINTS ALL IMMEDIATE` фаз 10 (`after: "data"`), 13 (`"steps"`)
 * і кроку заповнення (`"backfill"`): не-повторну помилку дає відкладене
 * обмеження чи тригер-обмеження користувача — своїм кодом, з місцем у
 * транзакції.
 */
async function constraintsNow(
  tx: ApplyTransaction,
  after: "data" | "steps" | "backfill"
): Promise<void> {
  try {
    await tx.query("SET CONSTRAINTS ALL IMMEDIATE")
  } catch (error) {
    if (!(error instanceof ApplyDbError) || isRetryable(error)) throw error
    throw stop("failed", "apply.deferred-constraint-failed", {
      after,
      sqlstate: error.sqlstate ?? "unknown",
      error: error.message,
    })
  }
}

type DataColumn = DataTable["columns"][number]

/** Таблиця кроків даних у діагностиках — у нових іменах, як заміри «після». */
const dataTableName = (t: DataTable): string =>
  `${t.after.schema}.${t.after.table}`

/**
 * Фаза 8 (спека промоції §7.2) під `DATA_SETTINGS`, на таблицю:
 * ім'я тимчасової таблиці вільне, сторожі приведення, CTAS у старих іменах і
 * лічильник обчислених. Повертає temp → обчислено.
 */
async function computeData(
  tx: ApplyTransaction,
  tables: readonly DataTable[],
  statement: (id: string) => void
): Promise<Map<string, number>> {
  const computed = new Map<string, number>()
  for (const [n, t] of tables.entries()) {
    await freeTempName(tx, `pg_temp.${quoteIdent(t.temp)}`)
    for (const c of t.columns) await dataGuard(tx, t, c)
    statement(`compute-table-${n + 1}`)
    await dataQuery(tx, t, "compute", dataComputeSql(t))
    const [row] = await dataQuery<{ computed: string | number }>(
      tx,
      t,
      "compute",
      dataCountSql(t)
    )
    if (row === undefined) throw new Error("the computed count returned no row")
    computed.set(t.temp, countOf(row.computed))
  }
  return computed
}

/**
 * За пулером на backend може лишитися сесійна тимчасова таблиця попереднього
 * клієнта з тим самим іменем: CTAS дав би сирий `42P07`, а читання
 * `pg_temp.<ім'я>` — чужі рядки.
 */
async function freeTempName(tx: ApplyTransaction, name: string): Promise<void> {
  const [slot] = await tx.query<{ taken: boolean }>(
    "SELECT pg_catalog.to_regclass($1) IS NOT NULL AS taken",
    [name]
  )
  if (slot === undefined) throw new Error("to_regclass returned no row")
  if (slot.taken) throw stop("refused", "apply.temp-name-taken", { name })
}

/**
 * Сторож приведення кроку (спека промоції §7.2): значення виразу, яке приведення до
 * типу запису змінює, зупиняє спробу до обчислення. Помилка бази на сторожі,
 * що не повторювана, — своїм кодом із кроком, а не сирий збій.
 */
async function dataGuard(
  tx: ApplyTransaction,
  t: DataTable,
  c: DataColumn
): Promise<void> {
  let lost: number
  try {
    const [row] = await tx.query<{ lost: string | number }>(c.guard)
    if (row === undefined) throw new Error("the cast guard returned no row")
    lost = Number(row.lost)
  } catch (error) {
    if (!(error instanceof ApplyDbError) || retryable(error)) throw error
    throw stop("failed", "apply.data-step-failed", {
      phase: "cast-guard",
      step: c.step,
      table: dataTableName(t),
      column: c.column,
      sqlstate: error.sqlstate ?? "unknown",
    })
  }
  if (lost > 0)
    throw stop("failed", "apply.data-step-narrowing", {
      step: c.step,
      table: dataTableName(t),
      column: c.column,
      lost,
    })
}

/**
 * Оператор фази запису (спека промоції §7.2): збій `ALTER TABLE` на тригері — не
 * проблема даних, тож діагностика називає оператор, і порада йде за ним.
 */
type WriteStatement = "trigger-disable" | "update" | "trigger-enable"

/**
 * Оператор таблиці даних (CTAS, лічильник, тригери, `UPDATE`). Помилка бази,
 * що не повторювана, — `apply.data-step-failed` з таблицею й її кроками;
 * повторювана летить на повтор спроби, як скрізь у раннері. `at` — фаза 8
 * (`compute`) чи оператор фази 10 (`phase: "write"` з `statement`).
 */
async function dataQuery<R extends Record<string, unknown>>(
  tx: ApplyTransaction,
  t: DataTable,
  at: "compute" | WriteStatement,
  sql: string
): Promise<R[]> {
  try {
    return await tx.query<R>(sql)
  } catch (error) {
    if (!(error instanceof ApplyDbError) || retryable(error)) throw error
    throw stop("failed", "apply.data-step-failed", {
      ...(at === "compute"
        ? { phase: "compute" }
        : { phase: "write", statement: at }),
      table: dataTableName(t),
      steps: t.columns.map((c) => c.step).join(", "),
      sqlstate: error.sqlstate ?? "unknown",
      error: error.message,
    })
  }
}

/**
 * Фаза 10 під `DATA_SETTINGS`, на таблицю в нових іменах: звірка тригерів
 * користувача з планом (до вимкнення: після нього живий перелік уже `D`),
 * `DISABLE TRIGGER` поштучно, один `UPDATE`, записано = обчислено. Тригери
 * вмикає `enableTriggers` після `SET CONSTRAINTS` (спека промоції §7.2): `55006`
 * перевіряється на таблицю, тож вимкнення наступної таблиці чужі відкладені
 * події не зупиняють. Повертає лічильники таблиць у старих іменах.
 */
async function writeData(
  tx: ApplyTransaction,
  tables: readonly DataTable[],
  computed: ReadonlyMap<string, number>,
  statement: (id: string) => void
): Promise<
  { schema: string; table: string; computed: number; written: number }[]
> {
  const out: {
    schema: string
    table: string
    computed: number
    written: number
  }[] = []
  for (const [n, t] of tables.entries()) {
    // Канонічно, як FK (4c): обидва боки впорядковано за
    // іменем, а план із файлу розібрано схемою артефакту
    const live = await readUserTriggers(tx, t.after)
    if (canonicalize(live) !== canonicalize(t.triggers))
      throw stop("refused", "apply.target-changed", { sections: "triggers" })
    for (const sql of triggerSql(t, false))
      await dataQuery(tx, t, "trigger-disable", sql)
    statement(`write-table-${n + 1}`)
    const [row] = await dataQuery<{ written: string | number }>(
      tx,
      t,
      "update",
      dataWriteSql(t)
    )
    if (row === undefined) throw new Error("the written count returned no row")
    const written = countOf(row.written)
    const was = computed.get(t.temp)
    if (was === undefined) throw new Error(`no computed count for ${t.temp}`)
    // Рядок без пари в обчисленні (чи пара без рядка) лишив би значення
    // незаписаним, а ціль — `NULL`
    if (written !== was)
      throw stop("failed", "apply.data-write-mismatch", {
        table: dataTableName(t),
        computed: was,
        written,
      })
    out.push({
      schema: t.before.schema,
      table: t.before.table,
      computed: was,
      written,
    })
  }
  return out
}

/**
 * Кінець фази 10: тригери користувача всіх таблиць одиниці — у режимі, який
 * звірено з планом (`ENABLE` чи `ENABLE ALWAYS`), після `SET CONSTRAINTS`.
 * Під налаштуваннями транзакції: імена в операторі кваліфіковані.
 */
async function enableTriggers(
  tx: ApplyTransaction,
  tables: readonly DataTable[]
): Promise<void> {
  for (const t of tables)
    for (const sql of triggerSql(t, true))
      await dataQuery(tx, t, "trigger-enable", sql)
}

/**
 * Фаза 18. Збій самого витягу — не обрив і не конфлікт блокувань — така сама
 * відмова, що й розбіжність: довести стан не вдалося, а `COMMIT` без доказу
 * репетиція не схвалює. Обрив і повторюваний конфлікт летять як усюди в
 * раннері, бо їх обробляє повтор спроби чи пошук за `applyId`.
 * `ownersDiffer` (фаза 6): витяг копії несе її власників, і двигун бачить
 * дії ACL, а не `OWNER TO` (привілеї несуть власника; спека промоції §8), тож причину
 * відмови називає параметр `cause`, а перша дія лишається як є.
 */
async function proveWithEngine(
  tx: ApplyTransaction,
  plan: ExecutablePlan,
  proof: RehearsalProof,
  ownersDiffer: boolean,
  parse: SqlParser
): Promise<void> {
  let after: Extracted
  try {
    after = await tx.extract(plan.scope)
  } catch (error) {
    if (error instanceof ApplyConnectionLost || retryable(error)) throw error
    const message = error instanceof Error ? error.message : String(error)
    throw stop("failed", "apply.rehearsal-proof-failed", {
      count: 1,
      first: `(the extract failed: ${message})`,
    })
  }
  const rest = proof.engine.plan(after.catalog, proof.desired, plan.scope)
  const errors = rest.diagnostics.filter((d) => d.severity === "error")
  const count = rest.actions.length + errors.length
  if (count === 0) return
  // Причина «власники» — лише коли кожна дія двигуна змінює права чи
  // власника, а помилок двигуна немає: дія над схемою чи даними означає
  // справжню розбіжність, і порада про `--no-owner` її б сховала
  const owners =
    ownersDiffer &&
    errors.length === 0 &&
    rest.actions.every((a) => changesOnlyAccess(a.sql, parse))
  throw stop("failed", "apply.rehearsal-proof-failed", {
    ...(owners ? { cause: "owners" } : {}),
    count,
    // `count > 0` і `actions` порожній, тож `errors[0]` існує
    first: rest.actions[0]?.sql ?? errors[0]!.message,
  })
}

/**
 * Чи дія двигуна лише змінює права чи власника: кожен оператор — `GRANT`/
 * `REVOKE` привілеїв, `ALTER … OWNER TO` чи `ALTER TABLE`, усі команди якого
 * — `OWNER TO`. Структурно, вузлами розбору: `EngineAction` виду дії не
 * несе, а текстовий префікс пропустив би `ALTER TABLE … OWNER TO …, ADD …`.
 * Нерозібраний текст — не доступ: причину тоді не називаємо.
 */
function changesOnlyAccess(sql: string, parse: SqlParser): boolean {
  const result = parse(sql)
  if (!result.ok || result.statements.length === 0) return false
  return result.statements.every(({ stmt }) => {
    if ("GrantStmt" in stmt || "AlterOwnerStmt" in stmt) return true
    if (!("AlterTableStmt" in stmt)) return false
    const cmds = stmt.AlterTableStmt.cmds ?? []
    return (
      cmds.length > 0 &&
      cmds.every(
        (c) =>
          "AlterTableCmd" in c && c.AlterTableCmd.subtype === "AT_ChangeOwner"
      )
    )
  })
}

/**
 * Шляхи розбіжності до відкату (спека промоції §7.2): витяг двигуна в
 * тій самій транзакції проти `resultCatalog` доказу, з точним порядком
 * колонок, як marker ↔ ціль, бо копія відтворює ціль. Збій витягу —
 * будь-який, зокрема обрив, — лише текст параметра: розбіжність уже
 * доведено відбитком, і відмова лишається `apply.verify-failed`, а
 * `COMMIT` після неї не настає.
 */
async function divergedPaths(
  tx: ApplyTransaction,
  plan: ExecutablePlan
): Promise<string> {
  let extracted: Extracted
  try {
    extracted = await tx.extract(plan.scope)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return `(the diagnostic extract failed: ${message})`
  }
  const paths = differencePaths(
    diffCatalogModels(plan.resultCatalog, extracted.model, {
      columnOrder: true,
    })
  )
  return paths.length === 0
    ? "(the catalog model shows no difference)"
    : paths.join(", ")
}

/**
 * Помилки `plpgsql_check` цієї бази (спека промоції §7.2, крок 3).
 * Розширення не вдалося взяти, а план його чекає:
 * - на цілі — `apply.plpgsql-check-unavailable`: план обіцяв перевірку;
 * - на копії доказу — план без промоції попереджає й пропускає перевірку:
 *   шаблон тіні може бути без розширення; промоція — відмова того самого коду, що називає копію
 *   (спека промоції вимагає перевірки).
 */
async function readPlpgsqlChecked(
  tx: ApplyTransaction,
  plan: ExecutablePlan,
  o: ExecuteOptions,
  warnings: EngineDiagnostic[]
): Promise<CheckResult | "skipped"> {
  try {
    return await readPlpgsqlErrors(
      tx,
      plan.plpgsqlCheck,
      plan.platformFunctions
    )
  } catch (error) {
    if (error instanceof CheckNameTaken)
      throw stop("refused", "apply.temp-name-taken", { name: error.taken })
    if (!(error instanceof PlpgsqlCheckUnavailable)) throw error
    const params = { sqlstate: error.sqlstate, error: error.message }
    if (o.mode !== "proof")
      throw stop("failed", "apply.plpgsql-check-unavailable", params)
    const copy = applyDiagnostic(
      "plan.plpgsql-check-unavailable",
      movesTables(plan) ? "error" : "warning",
      { on: "copy", ...params }
    )
    if (movesTables(plan)) throw new AttemptStop("failed", [copy])
    warnings.push(copy)
    return "skipped"
  }
}

/**
 * Режим реплікації транзакції — лише `origin` (спека промоції
 * §7.2): у `replica` не спрацювали б ні внутрішні тригери FK (запис даних
 * обійшов би перевірку посилань), ні тригери носіїв (крок копій записав би
 * значення без перевиведення). План це вже бачив, але налаштування бази чи
 * ролі могло змінитися після нього, тож гарантія — тут.
 */
async function requireOriginReplication(tx: ApplyTransaction): Promise<void> {
  const [session] = await tx.query<{ role: string }>(
    "SELECT pg_catalog.current_setting('session_replication_role') AS role"
  )
  if (session === undefined) throw new Error("current_setting returned no row")
  if (session.role !== "origin")
    throw stop("refused", "apply.replication-role", { value: session.role })
}

/** Таблиця й тригери, які крок вимикає й повертає (`triggerSql`). */
type TriggerTarget = Pick<DataTable, "after" | "triggers">

const NUMBER_ASSIGN_SQL = `
select n.nspname::text as schema, c.relname::text as "table",
  t.tgname::text as name, t.tgenabled::text as enabled
from pg_catalog.pg_trigger t
join pg_catalog.pg_class c on c.oid = t.tgrelid
join pg_catalog.pg_namespace n on n.oid = c.relnamespace
join pg_catalog.pg_proc p on p.oid = t.tgfoid
join pg_catalog.pg_namespace f on f.oid = p.pronamespace
where f.nspname = $1 and p.proname = $2
  and not t.tgisinternal and t.tgenabled in ('O', 'A')
  and exists (
    select from pg_catalog.json_to_recordset($3::pg_catalog.json) as x(schema text, name text)
    where x.schema = n.nspname and x.name = c.relname
  )
order by n.nspname, c.relname, t.tgname
`

/**
 * Увімкнені тригери призначення номера на таблицях, які пише технічний
 * `UPDATE` застосування — кроки копій носіїв і заповнення `NULL` (спека промоції
 * §7.2). Їх вимикають і повертають у прочитаному режимі (`triggerSql`): номер
 * рядкові дає запис застосунку, а не крок плану. За функцією, а не за назвою
 * тригера: назва довгої таблиці скорочена.
 */
async function readNumberAssign(
  tx: ApplyTransaction,
  tables: readonly { schema: string; name: string }[]
): Promise<TriggerTarget[]> {
  if (tables.length === 0) return []
  const rows = await tx.query<{
    schema: string
    table: string
    name: string
    enabled: "O" | "A"
  }>(NUMBER_ASSIGN_SQL, [
    NUMBER_ASSIGN_FUNCTION.schema,
    NUMBER_ASSIGN_FUNCTION.name,
    JSON.stringify(tables.map(({ schema, name }) => ({ schema, name }))),
  ])
  return rows.map(({ schema, table, name, enabled }) => ({
    after: { schema, table, key: "" },
    triggers: [{ name, enabled }],
  }))
}

/**
 * Кроки копій носіїв (спека промоції §7.2) — лише під `row_security = off`: під
 * `FORCE ROW LEVEL SECURITY` власник без `BYPASSRLS` інакше оновив би лише
 * рядки, які пропускають політики, і тихо лишив би решту без копій; з `off`
 * Postgres такий оператор відхиляє гучно. Не `DATA_SETTINGS`: крок нічого не
 * обчислює й не приводить, а тригери, крім призначення номера
 * (`readNumberAssign`), не вимикаються (тригер носіїв
 * перевиводить ту саму копію, `contentChangeCondition` придушує механіку й
 * підписки), тож закріплений `search_path` зламав би тіло дослівного чи
 * прийнятого тригера, що називає об'єкти без схеми. Експорт — для DB-тесту.
 */
export async function runCarrierSteps(
  tx: ApplyTransaction,
  steps: readonly PlanStep[],
  parse: SqlParser,
  onStep: (id: string) => void
): Promise<void> {
  await requireOriginReplication(tx)
  await withLocalSettings(tx, CARRIER_STEP_SETTINGS, () =>
    runSteps(tx, steps, parse, onStep)
  )
}

/**
 * Блок групи (спека промоції §7.2): кожен крок — під своїми налаштуваннями
 * (`groupStepSettings`). Порядок кроків тримає план, а `SET CONSTRAINTS ALL
 * IMMEDIATE` після запису — окремий крок групи.
 */
async function runGroupBlock(
  tx: ApplyTransaction,
  steps: readonly PlanStep[],
  parse: SqlParser,
  statement: (id: string) => void
): Promise<void> {
  if (steps.some((s) => s.data !== undefined))
    await requireOriginReplication(tx)
  for (const step of steps)
    await withLocalSettings(tx, groupStepSettings(step), () =>
      runSteps(tx, [step], parse, statement)
    )
}

/** Рядки таблиць групи до кроків, у старих назвах. */
const countGroupRows = (
  tx: ApplyTransaction,
  move: GroupMove
): Promise<TableRows[]> =>
  withLocalSettings(tx, DATA_SETTINGS, async () => {
    const out: TableRows[] = []
    for (const t of move.tables) {
      const [row] = await tx.query<{ rows: string | number }>(
        `SELECT pg_catalog.count(*) AS rows FROM ${quoteIdent(t.schema)}.${quoteIdent(t.from)}`
      )
      if (row === undefined) throw new Error("the row count returned no row")
      out.push({ schema: t.schema, table: t.from, rows: countOf(row.rows) })
    }
    return out
  })

/** Скільки прикладів рядків несе одна перевірка репетиції. */
const ROW_EXAMPLES = 20

const countsOnly = (f: RowFindings["findings"][number]): RowCount => ({
  kind: f.kind,
  schema: f.schema,
  table: f.table,
  columns: f.columns,
  ...(f.rule === undefined ? {} : { rule: f.rule }),
  rows: f.rows,
})

/**
 * Обчислення значень групи й звірка майбутніх рядків (спека промоції §8.2), до
 * першої зміни бази. Репетиція називає всі вади разом із прикладами рядків;
 * застосування читає лише кількості. Вада, яку треба виправити, спиняє обидва
 * режими, а втрата без згоди — лише застосування.
 */
async function judgeGroup(
  tx: ApplyTransaction,
  group: {
    move: GroupMove
    rows: GroupRows
    /** Кроки обчислення: по одному на `writtenTables`. */
    steps: readonly PlanStep[]
    counts: readonly TableRows[]
  },
  o: ExecuteOptions,
  phase: Mark
): Promise<RowFindings> {
  const rehearse = o.mode === "rehearse"
  const fell = await computeGroup(tx, group, rehearse, phase)
  phase("rows")
  const findings = await judgeRows(tx, group.rows.checks, rehearse)
  const blocking = findings.filter(
    (f) =>
      !(LOSS_KINDS as readonly string[]).includes(f.kind) ||
      (!rehearse && lossTokens(f).some((token) => !o.allow.includes(token)))
  )
  const rows: RowFindings = {
    notChecked: group.counts
      .filter((t) => t.rows === 0)
      .map(({ schema, table }) => ({ schema, table })),
    findings,
  }
  if (blocking.length > 0)
    throw new AttemptStop(
      "refused",
      [
        applyDiagnostic("apply.promotion-rows", "error", {
          items: blocking
            .map(
              (f) =>
                `${f.kind} ${f.schema}.${f.table} (${f.columns.join(", ")})${f.rule === undefined ? "" : ` ${f.rule}`}: ${f.rows}`
            )
            .join("; "),
        }),
      ],
      rehearse ? rows : undefined
    )
  // Значення по одному рядку кроків групи не замінюють: обчислення впало
  if (fell !== undefined) throw fell
  return rows
}

/**
 * Кроки обчислення групи. Падіння на рядку застосування спиняє, а репетиція
 * обчислює рядки по одному й повертає відмову, на яку розраховує викликач.
 */
async function computeGroup(
  tx: ApplyTransaction,
  group: { move: GroupMove; rows: GroupRows; steps: readonly PlanStep[] },
  rehearse: boolean,
  phase: Mark
): Promise<AttemptStop | undefined> {
  if (group.steps.length === 0) return undefined
  await requireOriginReplication(tx)
  const written = writtenTables(group.move)
  for (const [n] of written.entries())
    await freeTempName(tx, `pg_temp.${fillTable(n)}`)
  const fellOn = (step: PlanStep, error: ApplyDbError): AttemptStop =>
    stop("failed", "apply.step-failed", {
      step: step.id,
      sqlstate: error.sqlstate ?? "unknown",
      error: error.message,
    })
  if (rehearse) await tx.query("SAVEPOINT simetra_group_values")
  for (const [n, step] of group.steps.entries())
    try {
      await withLocalSettings(tx, groupStepSettings(step), () => {
        phase("group", step.id)
        return tx.query(step.sql)
      })
    } catch (error) {
      if (!(error instanceof ApplyDbError) || retryable(error)) throw error
      if (!isRowFailure(error)) throw fellOn(step, error)
      const t = written[n]!
      if (!rehearse)
        throw stop("refused", "apply.promotion-rows", {
          items: `unfit ${t.schema}.${t.from} (SQLSTATE ${error.sqlstate ?? "unknown"})`,
        })
      // Відкат повертає й налаштування, які зняв би `withLocalSettings`
      await tx.query("ROLLBACK TO SAVEPOINT simetra_group_values")
      phase("rows")
      await withLocalSettings(tx, groupStepSettings(step), async () => {
        for (const sql of group.rows.byRow)
          try {
            await tx.query(sql)
          } catch (again) {
            if (!(again instanceof ApplyDbError) || retryable(again))
              throw again
            throw fellOn(step, again)
          }
      })
      return fellOn(step, error)
    }
  return undefined
}

/** Звірка: кількості, а на репетиції ще й перші рядки за ключем. */
async function judgeRows(
  tx: ApplyTransaction,
  checks: readonly RowCheck[],
  examples: boolean
): Promise<RowFindings["findings"]> {
  const found = new Map<RowCheck, RowFindings["findings"][number]>()
  // Налаштування — раз на вид запиту, а не на кожну перевірку
  for (const data of ["compute", "write"] as const)
    await withLocalSettings(tx, groupStepSettings({ data }), async () => {
      for (const c of checks.filter((x) => x.data === data)) {
        const rows = await checkQuery(tx, c, examples)
        const total = countOf(rows[0]?.total ?? 0)
        if (total === 0) continue
        found.set(c, {
          kind: c.kind,
          schema: c.table.schema,
          table: c.table.name,
          columns: c.columns,
          ...(c.rule === undefined ? {} : { rule: c.rule }),
          ...(c.period === undefined ? {} : { period: c.period }),
          ...(c.length === undefined ? {} : { length: c.length }),
          rows: total,
          examples: examples
            ? rows.map(({ key, was }) => ({ key: key!, was: was! }))
            : [],
        })
      }
    })
  return checks.flatMap((c) => found.get(c) ?? [])
}

type CheckRow = { total: string | number } & Partial<RowFinding>

/** Порівняння може впасти на самих даних; текст бази тоді несе значення. */
async function checkQuery(
  tx: ApplyTransaction,
  c: RowCheck,
  examples: boolean
): Promise<CheckRow[]> {
  try {
    return await tx.query<CheckRow>(
      examples
        ? `SELECT s.key, s.was, pg_catalog.count(*) OVER () AS total FROM (${c.sql}) AS s ORDER BY s.key LIMIT ${ROW_EXAMPLES}`
        : `SELECT pg_catalog.count(*) AS total FROM (${c.sql}) AS s`
    )
  } catch (error) {
    if (!(error instanceof ApplyDbError) || retryable(error)) throw error
    throw stop("failed", "apply.promotion-check-failed", {
      kind: c.kind,
      table: `${c.table.schema}.${c.table.name}`,
      columns: c.columns.join(", "),
      ...(c.rule === undefined ? {} : { rule: c.rule }),
      sqlstate: error.sqlstate ?? "unknown",
    })
  }
}

const groupTable = (t: GroupMove["tables"][number], side: "from" | "to") =>
  `${t.schema}.${t[side]}`

/** Старі ключі (а на репетиції й значення) — у тимчасові таблиці. */
const keepGroupRows = (
  tx: ApplyTransaction,
  kept: readonly KeptRows[]
): Promise<void> =>
  withLocalSettings(tx, DATA_SETTINGS, async () => {
    for (const { table, create } of kept) {
      if (create === undefined) continue
      await freeTempName(tx, create.name)
      await groupMeasure(tx, groupTable(table, "from"), "before", create.sql)
    }
  })

/** Жоден рядок групи не зник, не з'явився й не підмінений. */
const proveGroupRows = (
  tx: ApplyTransaction,
  kept: readonly KeptRows[]
): Promise<TableRows[]> =>
  withLocalSettings(tx, DATA_SETTINGS, async () => {
    const out: TableRows[] = []
    for (const k of kept) {
      const table = groupTable(k.table, "to")
      const measured = (sql: string) => groupMeasure(tx, table, "after", sql)
      const [keys] = await measured(k.keys)
      const [was, now, lost, added] = [
        keys?.was,
        keys?.now,
        keys?.lost,
        keys?.added,
      ].map(countOf) as [number, number, number, number]
      if (was !== now || lost > 0 || added > 0)
        throw stop("failed", "apply.preservation-failed", {
          table,
          rows: `${was} → ${now}`,
          lost,
          added,
        })
      if (k.values !== undefined) {
        const [values] = await measured(k.values)
        const changed = stayingColumns(k.table).find(
          (_, c) => countOf(values?.[`c${c}`]) > 0
        )
        if (changed !== undefined)
          throw stop("failed", "apply.preservation-failed", {
            table,
            column: changed.to,
          })
      }
      out.push({ schema: k.table.schema, table: k.table.from, rows: now })
    }
    return out
  })

async function groupMeasure(
  tx: ApplyTransaction,
  table: string,
  side: "before" | "after",
  sql: string
): Promise<Measurement[]> {
  try {
    return await tx.query(sql)
  } catch (error) {
    if (!(error instanceof ApplyDbError) || retryable(error)) throw error
    throw stop("failed", "apply.preservation-measure-failed", {
      table,
      side,
      sqlstate: error.sqlstate ?? "unknown",
      error: error.message,
    })
  }
}

/**
 * Класи SQLSTATE, чий текст називає об'єкти бази, а не значення: форма, права,
 * залежності й збої сервера. Класу `23` тут немає: його звичайно ставить і
 * власний `RAISE` тригера застосунку, а той цитує рядок.
 */
const NAMES_ONLY = /^(0A|2B|25|40|42|53|55|57)/

/**
 * Відмова плану з групою без значень рядків (спека промоції §8.4): текст бази
 * (`22P02` цитує значення) і ключі сторожів не виходять жодним шляхом.
 */
function withoutValues(d: EngineDiagnostic): EngineDiagnostic {
  const { sqlstate, error, keys } = d.params
  const hidden = {
    ...(error === undefined || NAMES_ONLY.test(String(sqlstate))
      ? {}
      : { error: "the text may hold row values and is not shown" }),
    ...(keys === undefined ? {} : { keys: "not shown" }),
  }
  return Object.keys(hidden).length === 0
    ? d
    : applyDiagnostic(d.code, d.severity, { ...d.params, ...hidden })
}

/**
 * Блок `carriers`: призначення номера вимкнено на всіх таблицях його кроків,
 * зокрема на нумерованих, які пише тригер поширення (`carrierBackfillSteps`), —
 * до першого кроку й до кінця блоку. Вмикається після `SET CONSTRAINTS`, бо
 * `ALTER TABLE` з відкладеними подіями на таблиці падає `55006`.
 */
async function runCarrierBlock(
  tx: ApplyTransaction,
  steps: readonly PlanStep[],
  parse: SqlParser,
  statement: (id: string) => void
): Promise<void> {
  const disabled: { step: PlanStep; target: TriggerTarget }[] = []
  // Уже вимкнений тригер читання не бачить, тож спільна таблиця двох кроків
  // дає одну пару `DISABLE` — `ENABLE`
  for (const step of steps)
    for (const target of await readNumberAssign(tx, step.lockedTables)) {
      for (const sql of triggerSql(target, false))
        await stepQuery(tx, step, sql)
      disabled.push({ step, target })
    }
  await runCarrierSteps(tx, steps, parse, statement)
  if (disabled.length === 0) return
  await constraintsNow(tx, "steps")
  for (const { step, target } of disabled)
    for (const sql of triggerSql(target, true)) await stepQuery(tx, step, sql)
}

/**
 * Блок `versions`: кроки підвищення версії пишуть `version` з вимкненими
 * тригерами таблиці (інакше `touch` зсунув би й `updated_at`). Живі тригери
 * звіряються з планом до вимкнення, як у `writeData`; вмикаються після всього
 * блоку й після `SET CONSTRAINTS`, бо `ENABLE TRIGGER` з відкладеними подіями
 * падає `55006`. Збій на будь-якому кроці відкочує всю транзакцію разом із
 * `DISABLE`, тож окремо вмикати тригери на шляху помилки не треба.
 */
async function runVersionSteps(
  tx: ApplyTransaction,
  steps: readonly PlanStep[],
  parse: SqlParser,
  statement: (id: string) => void
): Promise<void> {
  const disabled: {
    step: PlanStep
    target: TriggerTarget
  }[] = []
  for (const step of steps) {
    const table = step.lockedTables[0]
    if (step.triggers !== undefined && table !== undefined) {
      const target = {
        after: { schema: table.schema, table: table.name, key: "" },
        triggers: step.triggers,
      }
      const live = await readUserTriggers(tx, target.after)
      if (canonicalize(live) !== canonicalize(step.triggers))
        throw stop("refused", "apply.target-changed", { sections: "triggers" })
      for (const sql of triggerSql(target, false))
        await stepQuery(tx, step, sql)
      disabled.push({ step, target })
    }
    await runSteps(tx, [step], parse, statement)
  }
  if (disabled.length === 0) return
  await constraintsNow(tx, "data")
  for (const { step, target } of disabled)
    for (const sql of triggerSql(target, true)) await stepQuery(tx, step, sql)
}

/**
 * Оператор раннера від імені кроку (`ALTER TABLE … TRIGGER` кроків
 * підвищення й заповнення, `UPDATE` заповнення): збій — як збій самого
 * кроку.
 */
async function stepQuery<R extends Record<string, unknown>>(
  tx: ApplyTransaction,
  step: PlanStep,
  sql: string
): Promise<R[]> {
  try {
    return await tx.query<R>(sql)
  } catch (error) {
    if (!(error instanceof ApplyDbError) || retryable(error)) throw error
    throw stop("failed", "apply.step-failed", {
      step: step.id,
      sqlstate: error.sqlstate ?? "unknown",
      error: error.message,
    })
  }
}

/**
 * Блок двигуна (фаза 11): кроки двигуна — під преамбулою плану, кожна
 * послідовність без перерви одним викликом, а крок заповнення між ними —
 * окремо, під налаштуваннями транзакції й `BACKFILL_SETTINGS`, як кроки
 * копій носіїв (платформна спека §6.6). Порядок — порядок плану: default
 * колонки ставить крок двигуна до заповнення, а `SET NOT NULL` — після.
 */
async function runEngineBlock(
  tx: ApplyTransaction,
  plan: ExecutablePlan,
  steps: readonly PlanStep[],
  parse: SqlParser,
  statement: (id: string) => void
): Promise<BackfillResult[]> {
  const out: BackfillResult[] = []
  let run: PlanStep[] = []
  const flush = async () => {
    if (run.length === 0) return
    const engine = run
    run = []
    await withLocalSettings(tx, plan.preamble, () =>
      runSteps(tx, engine, parse, statement)
    )
  }
  for (const step of steps) {
    if (step.backfill === undefined) {
      run.push(step)
      continue
    }
    await flush()
    const later = plan.steps.slice(plan.steps.indexOf(step) + 1)
    out.push(await runBackfill(tx, plan, step, later, parse, statement))
  }
  await flush()
  return out
}

/**
 * Крок заповнення (платформна спека §6.6, спека промоції §7.2), у тій самій
 * транзакції під уже взятим `ACCESS EXCLUSIVE`:
 * - режим реплікації `origin`, бо платформні тригери мусять спрацювати;
 * - живі тригери таблиці читаються тут, а не з плану: попередні кроки блоку
 *   створюють і знімають тригери, тож рівність «план = живе» дала б хибну
 *   відмову. Вимикаються лише показані тригери користувача
 *   (`backfillTriggers`) і призначення номера (`readNumberAssign`) — лише на
 *   власній таблиці: до іншої нумерованої поширення копій від заповнення не
 *   доходить. Заповнення колонки, яку читає копія, план відмовляє
 *   (`carrierReader`, `plan.backfill-carrier-source`); очищення в групах цю
 *   перевірку минає, але чіпає лише нову колонку з default, а
 *   носій-посилання його не має (`reference.default-to-table`);
 * - `UPDATE` — під `BACKFILL_SETTINGS`: роль бачить усі рядки або дає гучне
 *   `42501`, а не тихо лишає `NULL`;
 * - на кроці з дозволом рядків не більше, ніж план показав: згода власника
 *   — на обсяг, а «невідоме» після заповнення не відновити;
 * - після повернення налаштувань транзакції — завжди `SET CONSTRAINTS ALL
 *   IMMEDIATE`: відкладені тригери споживача не мусять іти під
 *   `row_security = off`, а увімкнення тригерів і наступний `SET NOT NULL` —
 *   `ALTER TABLE`, який з відкладеними подіями падає `55006`;
 * - тригери вмикаються назад у прочитаному режимі (`O` чи `A`).
 * Збій будь-якого оператора відкочує всю транзакцію разом із `DISABLE`.
 */
async function runBackfill(
  tx: ApplyTransaction,
  plan: ExecutablePlan,
  step: PlanStep,
  later: readonly PlanStep[],
  parse: SqlParser,
  statement: (id: string) => void
): Promise<BackfillResult> {
  const facts = step.backfill!
  const name = `${facts.table.schema}.${facts.table.name}`
  await requireOriginReplication(tx)
  const checked = backfillTriggers({
    step,
    live: await readLiveTriggers(tx, facts.table),
    later,
    desired: plan.resultCatalog,
    parse,
  })
  if (!checked.ok)
    throw stop("refused", "apply.backfill-triggers-changed", {
      step: step.id,
      table: name,
      reason: checked.reason,
      triggers: checked.triggers.join(", "),
    })
  const target = {
    after: { schema: facts.table.schema, table: facts.table.name, key: "" },
    triggers: [
      ...checked.disable,
      ...(await readNumberAssign(tx, [facts.table])).flatMap((t) => t.triggers),
    ],
  }
  for (const sql of triggerSql(target, false)) await stepQuery(tx, step, sql)
  const rows = await withLocalSettings(tx, BACKFILL_SETTINGS, async () => {
    statement(step.id)
    const [row] = await stepQuery<{ n: string | number }>(
      tx,
      step,
      `WITH filled AS (${step.sql} RETURNING 1) SELECT pg_catalog.count(*) AS n FROM filled`
    )
    if (row === undefined) throw new Error("the backfill count returned no row")
    return countOf(row.n)
  })
  if (facts.permission && rows > facts.rowsAtPlan)
    throw stop("refused", "apply.backfill-rows-changed", {
      step: step.id,
      table: name,
      column: facts.column,
      planned: facts.rowsAtPlan,
      rows,
    })
  await constraintsNow(tx, "backfill")
  for (const sql of triggerSql(target, true)) await stepQuery(tx, step, sql)
  return {
    step: step.id,
    schema: facts.table.schema,
    table: facts.table.name,
    column: facts.column,
    rowsAtPlan: facts.rowsAtPlan,
    rows,
    ...(facts.folder?.rows === "folders" ? { cleared: true as const } : {}),
  }
}

/**
 * Лічба сторожа перед кроком: під `BACKFILL_SETTINGS`, а її збій — збій кроку.
 */
async function guardCount<T>(
  tx: ApplyTransaction,
  step: PlanStep,
  count: () => Promise<T>
): Promise<T> {
  try {
    return await withLocalSettings(tx, BACKFILL_SETTINGS, count)
  } catch (error) {
    if (!(error instanceof ApplyDbError) || retryable(error)) throw error
    throw stop("failed", "apply.step-failed", {
      step: step.id,
      sqlstate: error.sqlstate ?? "unknown",
      error: error.message,
    })
  }
}

/**
 * Перевірка перед кроком, що робить колонку `NOT NULL` без заповнення
 * (платформна спека §6.6): `NULL` могли з'явитися після плану, зокрема від
 * `USING` зміни типу в тому самому плані; рядки — в таблиці, порожній на
 * плані, куди додають колонку без значення; вираз генерованої колонки дає
 * `NULL` для рядків, що з'явилися після плану. Рахує під
 * `BACKFILL_SETTINGS`, бо політика, що ховає рядки, дала б неправдивий
 * нуль; порушення є — керована відмова замість сирого `23502` кроку. Для
 * `rows` повний `count(*)` дешевий саме там, де крок пройде: таблиця
 * порожня.
 */
async function notNullGuard(
  tx: ApplyTransaction,
  step: PlanStep,
  c: NonNullable<PlanStep["notNull"]>[number]
): Promise<void> {
  const table = `${quoteIdent(c.table.schema)}.${quoteIdent(c.table.name)}`
  const where = notNullViolation(c, quoteIdent(c.column))
  const rows = await guardCount(tx, step, async () => {
    const [row] = await tx.query<{ n: string | number }>(
      `SELECT pg_catalog.count(*) AS n FROM ${table}${
        where === undefined ? "" : ` WHERE ${where}`
      }`
    )
    if (row === undefined) throw new Error("the NULL count returned no row")
    return countOf(row.n)
  })
  if (rows > 0)
    throw stop("failed", "apply.not-null-violation", {
      step: step.id,
      table: `${c.table.schema}.${c.table.name}`,
      column: c.column,
      rows,
      detail: c.count,
    })
}

/**
 * Правило групи довідника, яке ставить крок: порушення могли з'явитися після
 * плану, їх міг записати попередній крок, або план порахувати їх не міг. Рахує
 * під `BACKFILL_SETTINGS`, як `notNullGuard`; порушення є — керована відмова
 * з ключами рядків замість сирого `23514` чи мовчазного прийняття наявних
 * рядків тригером.
 */
async function folderGuard(
  tx: ApplyTransaction,
  step: PlanStep,
  check: FolderCheck
): Promise<void> {
  const found = await guardCount(tx, step, () => countFolderCheck(tx, check))
  if (found.rows > 0)
    throw stop("failed", "apply.folder-violation", {
      step: step.id,
      table: `${check.table.schema}.${check.table.name}`,
      column: check.column,
      rows: found.rows,
      keys: found.keys.join(", "),
      detail: check.count,
    })
}

/**
 * Обмеження ключа запису регістра, яке ставить крок: рахує те саме, що план, під
 * `BACKFILL_SETTINGS`, як `folderGuard`.
 */
async function registerGuard(
  tx: ApplyTransaction,
  step: PlanStep,
  check: RegisterCheck
): Promise<void> {
  const rows = await guardCount(tx, step, () => countRegisterCheck(tx, check))
  if (rows > 0)
    throw stop(
      "failed",
      check.count === "untruncated"
        ? "apply.register-period-untruncated"
        : "apply.register-key-duplicates",
      { step: step.id, ...registerCheckParams(check, rows) }
    )
}

/** Кроки блоку по черзі, кожен після своїх сторожів. */
async function runSteps(
  tx: ApplyTransaction,
  steps: readonly PlanStep[],
  parse: SqlParser,
  statement: (id: string) => void
): Promise<void> {
  // Конфлікт блокувань летить далі на повтор спроби. Сторожі від
  // `search_path` не залежать: таблиця й типи в них повністю кваліфіковані
  for (const step of steps) {
    const folders = async (when: "before" | "after") => {
      for (const g of step.folders ?? [])
        if (g.when === when) await folderGuard(tx, step, g.check)
    }
    for (const c of step.notNull ?? []) await notNullGuard(tx, step, c)
    await folders("before")
    for (const check of step.registers ?? [])
      await registerGuard(tx, step, check)
    for (const guard of step.guards) await runGuard(tx, step.id, guard, parse)
    try {
      statement(step.id)
      await tx.query(step.sql)
    } catch (error) {
      if (error instanceof ApplyDbError && !retryable(error))
        throw stop("failed", "apply.step-failed", {
          step: step.id,
          sqlstate: error.sqlstate ?? "unknown",
          error: error.message,
        })
      throw error
    }
    await folders("after")
  }
}

/**
 * Ревалідація проти базової лінії (спека промоції §7.2): пари «до» і
 * «після» кожної перевірки — валідаторів і `plpgsql_check`. Обрізаний
 * перелік з будь-якого боку порівняти не можна — відмова, що називає
 * обрізаний бік, а не тиша; інакше нові помилки мультимножиною однією
 * діагностикою — `apply.function-check-failed`.
 */
function checkFunctionErrors(
  pairs: readonly (readonly [CheckResult, CheckResult])[]
): void {
  const cut = (r: CheckResult) => r.errors.length < r.total
  for (const [baseline, after] of pairs) {
    const side = cut(baseline) ? baseline : cut(after) ? after : undefined
    if (side !== undefined)
      throw stop("failed", "apply.function-check-failed", {
        cut: side === baseline ? "baseline" : "after",
        count: side.total,
        limit: FUNCTION_ERROR_LIMIT,
      })
  }
  const found = pairs.flatMap(([baseline, after]) =>
    newFunctionErrors(baseline.errors, after.errors)
  )
  if (found.length > 0)
    throw stop("failed", "apply.function-check-failed", {
      count: found.length,
      functions: found.slice(0, FUNCTION_LIMIT).map(describeError).join("; "),
    })
}

const describeError = (e: FunctionError): string =>
  `${e.signature}${e.relation === null ? "" : ` on ${e.relation}`}: ${e.sqlstate} ${e.message}`

/** Замки плану на таблицях, що є в цій базі (`relkind` r/p). */
async function presentLocks(
  tx: ApplyTransaction,
  locks: readonly TableLock[]
): Promise<TableLock[]> {
  if (locks.length === 0) return []
  const rows = await tx.query<{ schema: string; name: string }>(
    `SELECT x.schema, x.name
     FROM pg_catalog.json_to_recordset($1::pg_catalog.json) AS x(schema text, name text)
     JOIN pg_catalog.pg_namespace n ON n.nspname = x.schema
     JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = x.name
       AND c.relkind IN ('r', 'p')`,
    [JSON.stringify(locks.map(({ schema, name }) => ({ schema, name })))]
  )
  const present = new Set(rows.map((r) => tableKey(r.schema, r.name)))
  return locks.filter((l) => present.has(tableKey(l.schema, l.name)))
}

/**
 * Наявна таблиця (`relkind` r/p) на початку кроків: oid і ім'я до них, oid
 * усіх предків за успадкуванням чи партиціюванням.
 */
interface ExistingTable {
  oid: string
  schema: string
  name: string
  ancestors: string[]
}

/**
 * Таблиці користувача, що є до кроків, з іменами до кроків — тими самими
 * вихідними іменами, якими план називає замки. Схеми каталогу Postgres —
 * поза звіркою: їх DDL займає службово, і слід плану про них не каже.
 * Предки — бо замок батька без `ONLY` і рекурсія кроку займають нащадка в
 * режимі батька, а слід називає лише батька.
 */
async function readExistingTables(
  tx: ApplyTransaction
): Promise<ExistingTable[]> {
  return tx.query<{
    oid: string
    schema: string
    name: string
    ancestors: string[]
  }>(
    `WITH RECURSIVE up AS (
       SELECT i.inhrelid AS child, i.inhparent AS ancestor
       FROM pg_catalog.pg_inherits i
       UNION
       SELECT up.child, i.inhparent
       FROM up JOIN pg_catalog.pg_inherits i ON i.inhrelid = up.ancestor
     )
     SELECT c.oid::text AS oid, n.nspname AS schema, c.relname AS name,
       ARRAY(SELECT up.ancestor::text FROM up WHERE up.child = c.oid) AS ancestors
     FROM pg_catalog.pg_class c
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p')
       AND n.nspname NOT IN ('pg_catalog', 'information_schema')`
  )
}

/** Режим `pg_locks` сильніший за `ROW EXCLUSIVE`; слабші звірка не бачить. */
const HELD_MODES: Readonly<Record<string, TableLockMode>> = {
  ShareUpdateExclusiveLock: "shareUpdateExclusive",
  ShareLock: "share",
  ShareRowExclusiveLock: "shareRowExclusive",
  ExclusiveLock: "exclusive",
  AccessExclusiveLock: "accessExclusive",
}

/**
 * Звірка сліду (спека промоції §7.2, «З'єднання й блокування»): замки
 * сесії (`pg_locks` власного backend) на таблицях, що були до кроків, проти сліду плану — явних і
 * неявних замків. Замок сильніший за `ROW EXCLUSIVE` на таблиці поза слідом
 * чи сильніший за запланований — попередження `apply.lock-footprint-exceeded`:
 * такий замок узявся посеред кроків, а не наперед.
 */
async function footprintGaps(
  tx: ApplyTransaction,
  plan: ExecutablePlan,
  existing: readonly ExistingTable[]
): Promise<RehearsalEvidence["lockFootprint"]> {
  const rows = await tx.query<{ oid: string; mode: string }>(
    `SELECT l.relation::text AS oid, l.mode
     FROM pg_catalog.pg_locks l
     WHERE l.pid = pg_catalog.pg_backend_pid() AND l.locktype = 'relation'
       AND l.granted AND l.relation::text = ANY($1::text[])`,
    [existing.map((t) => t.oid)]
  )
  const byOid = new Map(existing.map((t) => [t.oid, t]))
  const planned = new Map(
    [...plan.locks, ...plan.implicitLocks].map((l) => [
      tableKey(l.schema, l.name),
      l.mode,
    ])
  )
  // Таблиця може тримати кілька режимів: звіряється найсильніший разом
  const held = new Map<string, TableLockMode>()
  for (const row of rows) {
    const mode = HELD_MODES[row.mode]
    if (mode === undefined || !byOid.has(row.oid)) continue
    const seen = held.get(row.oid)
    held.set(row.oid, seen === undefined ? mode : joinModes(seen, mode))
  }
  const out: { table: string; mode: TableLockMode; planned?: TableLockMode }[] =
    []
  // Запланований режим таблиці — разом із режимами її предків: замок предка
  // без `ONLY` чи рекурсія кроку на ньому займає й нащадка
  const plannedFor = (table: ExistingTable): TableLockMode | undefined => {
    let out: TableLockMode | undefined
    for (const t of [
      table,
      ...table.ancestors.flatMap((a) => byOid.get(a) ?? []),
    ]) {
      const mode = planned.get(tableKey(t.schema, t.name))
      if (mode !== undefined)
        out = out === undefined ? mode : joinModes(out, mode)
    }
    return out
  }
  for (const [oid, mode] of held) {
    const table = byOid.get(oid)!
    const expected = plannedFor(table)
    if (expected !== undefined && coversMode(expected, mode)) continue
    out.push({
      table: `${quoteIdent(table.schema)}.${quoteIdent(table.name)}`,
      mode,
      ...(expected === undefined ? {} : { planned: expected }),
    })
  }
  return out
    .sort((a, b) => (a.table < b.table ? -1 : a.table > b.table ? 1 : 0))
    .map((gap) => ({
      table: gap.table,
      mode: LOCK_MODE_SQL[gap.mode],
      planned: gap.planned === undefined ? "none" : LOCK_MODE_SQL[gap.planned],
    }))
}

/**
 * Сторож звуження типу перед кроком (платформна спека §6.6): значення, які
 * приведення туди й назад не зберігає, чи збій самого приведення (SQLSTATE
 * класу `22`) зупиняють спробу до кроку, що обрізав би їх мовчки. Інша
 * помилка сторожа — своїм кодом, а не сирим збоєм кроку: крок ще не
 * виконувався.
 */
async function runGuard(
  tx: ApplyTransaction,
  step: string,
  guard: string,
  parse: SqlParser
): Promise<void> {
  const { table, column } = guardTarget(guard, parse)
  let lost: number
  try {
    const [row] = await tx.query<{ lost: string | number }>(guard)
    lost = Number(row?.lost ?? 0)
  } catch (error) {
    if (!(error instanceof ApplyDbError) || retryable(error)) throw error
    const sqlstate = error.sqlstate ?? "unknown"
    if (sqlstate.startsWith("22"))
      throw stop("failed", "apply.type-narrowing", {
        step,
        table,
        column,
        sqlstate,
      })
    throw stop("failed", "apply.type-guard-failed", {
      step,
      column,
      sqlstate,
      error: error.message,
    })
  }
  if (lost > 0)
    throw stop("failed", "apply.type-narrowing", { step, table, column, lost })
}

/**
 * Заміри під `DATA_SETTINGS`. План без промоції замірів не має, тож і
 * налаштувань не ставить.
 */
const underDataSettings = <T>(
  tx: ApplyTransaction,
  preserved: readonly PreservedTable[],
  run: () => Promise<T>
): Promise<T> =>
  withLocalSettings(tx, preserved.length === 0 ? [] : DATA_SETTINGS, run)

/** Один рядок заміру: `rows` і суми `c<i>` колонок у порядку секції. */
type Measurement = Record<string, unknown>

/**
 * Один замір. Помилка бази, що не конфлікт блокувань, — своїм кодом із
 * таблицею й боком, а не сирий збій: без заміру доказу збереження немає.
 * `probeCasts` — замір «до» таблиці з приведеннями: збій приведення (клас
 * `22`) летить як є до проб приведення `measureBefore`. Після кроків змін типу
 * вже немає, тож клас `22` там назвати звуженням нічим.
 */
async function measure(
  tx: ApplyTransaction,
  t: PreservedTable,
  side: "before" | "after",
  probeCasts = false
): Promise<Measurement> {
  let row: Measurement | undefined
  try {
    ;[row] = await tx.query(preservationQuery(t, side))
  } catch (error) {
    if (!(error instanceof ApplyDbError) || retryable(error)) throw error
    if (probeCasts && castFailure(error)) throw error
    throw measureFailed(t, side, error)
  }
  if (row === undefined)
    throw new Error("preservation measurement returned no row")
  return row
}

const measureFailed = (
  t: PreservedTable,
  side: "before" | "after",
  error: ApplyDbError
): AttemptStop =>
  stop("failed", "apply.preservation-measure-failed", {
    table: tableName(side === "before" ? t.before : t.after),
    side,
    sqlstate: error.sqlstate ?? "unknown",
    error: error.message,
  })

const tableName = (t: PreservedTable["after"]): string =>
  `${t.schema}.${t.table}`

/**
 * Заміри «до». Колонка зі зміною типу читається через приведення до нового
 * типу, і невдале приведення (SQLSTATE класу `22`) — те саме звуження, що
 * зловив би сторож кроку: його називає `apply.type-narrowing` з id кроку
 * зміни типу, а не сирий збій. Один прохід не каже, яка колонка впала, тож
 * таблицю з приведеннями міряємо в точці збереження й після збою пробуємо
 * приведення по одному, кожне окремо від ключа.
 */
async function measureBefore(
  tx: ApplyTransaction,
  tables: readonly PreservedTable[],
  filled: ReadonlyMap<string, DataColumn>,
  parse: SqlParser
): Promise<Measurement[]> {
  const out: Measurement[] = []
  for (const t of tables) {
    const casts = t.columns.filter(
      (c) => c.typeChangeStep !== undefined || c.dataStep !== undefined
    )
    if (casts.length === 0) {
      out.push(await measure(tx, t, "before"))
      continue
    }
    await tx.query("SAVEPOINT simetra_preservation")
    try {
      out.push(await measure(tx, t, "before", true))
    } catch (error) {
      if (!castFailure(error)) throw error
      await tx.query("ROLLBACK TO SAVEPOINT simetra_preservation")
      // Невдала проба перериває транзакцію, але після неї спроба однаково
      // зупиняється; вдала нічого не змінює. Ціль кроку даних пробується
      // двічі (спека промоції §7.2): спершу лише вираз у типі запису —
      // його збій називає крок даних; потім, зі зміною типу, повний замір —
      // звуження кроку двигуна
      const probe = async (
        c: PreservedTable["columns"][number],
        failed: (sqlstate: string) => AttemptStop
      ) => {
        try {
          await tx.query(castProbeQuery(t, c))
        } catch (error) {
          if (!(error instanceof ApplyDbError) || retryable(error)) throw error
          if (!castFailure(error)) throw measureFailed(t, "before", error)
          throw failed(error.sqlstate!)
        }
      }
      for (const c of casts) {
        const column = preservedColumnName(c.after, parse)
        const fill =
          c.dataStep === undefined ? undefined : filled.get(c.dataStep)
        if (fill !== undefined)
          await probe({ ...c, before: castExpression(fill) }, (sqlstate) =>
            stop("failed", "apply.data-step-failed", {
              phase: "measure-before",
              step: fill.step,
              table: tableName(t.after),
              column,
              sqlstate,
            })
          )
        if (c.typeChangeStep !== undefined)
          await probe(c, (sqlstate) =>
            stop("failed", "apply.type-narrowing", {
              step: c.typeChangeStep!,
              table: tableName(t.after),
              column,
              sqlstate,
            })
          )
      }
      // Жодне приведення окремо не впало: збій не звуження, але той самий
      // збій заміру
      throw measureFailed(t, "before", error)
    }
    await tx.query("RELEASE SAVEPOINT simetra_preservation")
  }
  return out
}

const castFailure = (error: unknown): error is ApplyDbError =>
  error instanceof ApplyDbError &&
  error.sqlstate !== undefined &&
  error.sqlstate.startsWith("22")

/**
 * Заміри «після» проти «до». Розбіжність — `apply.preservation-failed`:
 * спершу кількість рядків, далі перша колонка в порядку секції. Виняток
 * відкочує транзакцію. Повертає заміри «після» — доказ для звіту репетиції.
 */
async function provePreservation(
  tx: ApplyTransaction,
  tables: readonly PreservedTable[],
  before: readonly Measurement[],
  parse: SqlParser
): Promise<Measurement[]> {
  const out: Measurement[] = []
  for (const [i, t] of tables.entries()) {
    const was = before[i]!
    const now = await measure(tx, t, "after")
    out.push(now)
    const table = tableName(t.after)
    if (String(was.rows) !== String(now.rows))
      throw stop("failed", "apply.preservation-failed", {
        table,
        rows: `${String(was.rows)} → ${String(now.rows)}`,
      })
    // Сума порожньої таблиці — `NULL` з обох боків
    const changed = t.columns.findIndex(
      (_, c) => String(was[`c${c}`]) !== String(now[`c${c}`])
    )
    if (changed >= 0)
      throw stop("failed", "apply.preservation-failed", {
        table,
        column: preservedColumnName(t.columns[changed]!.after, parse),
      })
  }
  return out
}

async function checkChain(
  tx: ApplyTransaction,
  fromHash: string | null
): Promise<void> {
  const state = await readApplyState(tx)
  if (state.status === "corrupt")
    throw new AttemptStop("refused", [state.diagnostic])
  const found = state.status === "applied" ? state.marker.snapshotHash : null
  if (found !== fromHash)
    throw stop("refused", "apply.chain", {
      expected: fromHash ?? INITIAL,
      found: found ?? INITIAL,
    })
}

/**
 * Один `LOCK TABLE` на режим. Таблиця, що зникла чи змінила вид після плану,
 * — ціль уже не та: відмова, а не збій кроку. Відмова прав (`42501`) — теж
 * відмова, без повтору: право ролі план звірив під час побудови, тож воно
 * змінилося після плану, і повтор його не поверне.
 */
async function lockTables(
  tx: ApplyTransaction,
  locks: readonly TableLock[],
  mode: TableLockMode
): Promise<void> {
  const tables = locks
    .filter((l) => l.mode === mode)
    .map((t) => `${quoteIdent(t.schema)}.${quoteIdent(t.name)}`)
  if (tables.length === 0) return
  try {
    // Без `ONLY` (спека промоції §7.2): нащадки й партиції займаються наперед у
    // тому самому режимі, як їх займе й рекурсія `ALTER TABLE` кроку
    await tx.query(
      `LOCK TABLE ${tables.join(", ")} IN ${LOCK_MODE_SQL[mode]} MODE`
    )
  } catch (error) {
    if (!(error instanceof ApplyDbError) || error.sqlstate === undefined)
      throw error
    if (VANISHED.has(error.sqlstate))
      throw stop("refused", "apply.target-changed", { sections: "relations" })
    if (error.sqlstate === LOCK_PRIVILEGE)
      throw stop("refused", "apply.lock-privilege", {
        mode: LOCK_MODE_SQL[mode],
        tables: tables.join(", "),
        error: error.message,
      })
    throw error
  }
}

/**
 * Лінт преамбули: план несе лише відоме (спека промоції §7.2), бо
 * раннер виконує її як є.
 * Схема артефакту таку пару вже не пропускає, але раннер не покладається на
 * те, що план прийшов через неї.
 */
function unknownPreamble(
  preamble: readonly EngineSetting[]
): EngineDiagnostic[] {
  return preamble
    .filter((s) => !isAllowedSetting(s))
    .map((s) =>
      applyDiagnostic("engine.preamble-unknown", "error", {
        name: s.name,
        value: s.value,
      })
    )
}

function differing(
  expected: CatalogFingerprint,
  actual: CatalogFingerprint,
  o: { owner: boolean }
): FingerprintSection[] {
  const comparison = compareFingerprints(expected, actual, o)
  // Версії звірено до транзакції; тут розбіжність версій — та сама відмова
  if (!comparison.comparable)
    throw stop("refused", "apply.plan-versions", {
      field: "fingerprintVersion",
      plan: expected.version,
      current: actual.version,
    })
  return comparison.differing
}

/**
 * Відбитки плану іншої версії не порівняти з поточними. Звіряємо до
 * транзакції: інакше розбіжність бажаного відбитка з'ясувалася б лише після
 * всіх кроків під `ACCESS EXCLUSIVE`.
 */
function fingerprintVersions(plan: ExecutablePlan): EngineDiagnostic[] {
  const versions = new Set(
    [plan.targetFingerprint, plan.desiredFingerprint]
      .map((f) => f.version)
      .filter((v) => v !== FINGERPRINT_VERSION)
  )
  return [...versions].map((version) =>
    applyDiagnostic("apply.plan-versions", "error", {
      field: "fingerprintVersion",
      plan: version,
      current: FINGERPRINT_VERSION,
    })
  )
}

/** Подвоєння від `first` до `max`, джитер ±20 %, без перевищення `max`. */
function backoff(attempt: number, o: { first: number; max: number }): number {
  const base = Math.min(o.first * 2 ** (attempt - 1), o.max)
  return Math.min(o.max, Math.round(base * (0.8 + Math.random() * 0.4)))
}

/**
 * Запас понад `idle_in_transaction_session_timeout` для очікування пошуку:
 * осиротілий backend, якому `COMMIT` так і не дійшов, живе рівно до цього
 * тайм-ауту, а сервер ще мусить його завершити й зняти блокування.
 */
const LOOKUP_MARGIN_MS = 30_000

/**
 * Обрив з'єднання: наслідок не вгадується (спека промоції §7.2). Нова транзакція
 * шукає в ledger рядок цього `applyId`; репетиція закінчується `ROLLBACK`,
 * тож її шукати нічого.
 *
 * Пошук не може обігнати `COMMIT`, що ще в дорозі: після обриву старий
 * backend може ще комітити, і знімок, узятий раніше, сказав би «не
 * застосовано», а коміт ліг би після. Тому спершу блокуюче
 * `pg_advisory_xact_lock` з тим самим ключем: транзакційні блокування
 * Postgres знімає лише тоді, коли коміт уже видно. Потім — окремим
 * оператором — пошук: за `READ COMMITTED` порту знімок береться вже після
 * блокування. Блокування може тримати й чуже паралельне застосування —
 * тоді пошук просто чекає, а результат той самий, бо шукаємо свій `applyId`.
 *
 * Межа очікування більша за `idleInTransactionMs`: осиротілий backend
 * без `COMMIT` тримає блокування, доки його не вб'є
 * `idle_in_transaction_session_timeout`, і коротша межа дала б `unknown`
 * там, де за хвилину правдою було б «не застосовано». Невдале й це
 * читання — `unknown`: краще чесне «невідомо», ніж вигадана відповідь, а
 * повтор на невідомому результаті міг би застосувати план удруге.
 */
async function afterLostConnection(
  db: ApplyDatabase,
  target: DbConnection,
  mode: ExecuteOptions["mode"],
  timeouts: ApplyTimeouts,
  applyId: string,
  attempts: number
): Promise<ExecuteOutcome> {
  const bound = `${timeouts.idleInTransactionMs + LOOKUP_MARGIN_MS}ms`
  const outcome =
    mode === "rehearse"
      ? "not-applied"
      : await db
          .transaction(target, "rollback", async (tx) => {
            // `statement_timeout` теж: очікування блокування — частина
            // оператора, і типовий тайм-аут ролі обірвав би його раніше
            await tx.query(
              "SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $1, true)",
              [bound]
            )
            await tx.query(
              `SELECT pg_advisory_xact_lock(${APPLY_ADVISORY_LOCK})`
            )
            return findApply(tx, applyId)
          })
          .catch(() => "unknown" as const)
  const diagnostics = [
    applyDiagnostic(
      "apply.connection-lost",
      outcome === "applied" ? "warning" : "error",
      { outcome, applyId }
    ),
  ]
  return outcome === "applied"
    ? { status: "committed", applyId, attempts, diagnostics }
    : { status: "failed", attempts, diagnostics }
}
