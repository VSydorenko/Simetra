import { describe, expect, it } from "vitest"
import { STUB_RUNTIME_CATALOG } from "../../../compiler/__tests__/helpers"
import {
  ApplyConnectionLost,
  ApplyDbError,
  backfillAction,
  DATA_SETTINGS,
  dataGuardSql,
  executePlan,
  FINGERPRINT_SECTIONS,
  FINGERPRINT_VERSION,
  REHEARSAL_FORMAT,
  rehearsalHash,
  rehearsalReport,
  rehearsalReportSchema,
  type ApplyDatabase,
  type CatalogFingerprint,
  type DataTable,
  type EngineCatalog,
  type ExecutablePlan,
  type ExecuteOptions,
  type ExecuteOutcome,
  type Extracted,
  type FingerprintSection,
  type GroupMove,
  type LiveForeignKey,
  type PlanStep,
  type PreservedTable,
  type RehearsalProof,
  type RehearsalReport,
  type RowCheck,
  type InfoCheck,
  type RowCount,
} from "simetra/schema"
import type { DefaultPrivilege } from "../default-privileges"
import type { ForeignExecuteRow } from "../foreign-execute"
import { RAISE_SYNCHRONOUS_COMMIT_SQL } from "../settings"
import {
  renderMessage,
  promotionRecordHash,
  type PromotionRecord,
} from "simetra/compiler"

/**
 * Раннер транзакції на фейковому порті: порядок
 * операторів спроби, паузи між спробами й те, які помилки не повторюються.
 * Справжня база — у `execute-plan.db.test.ts` designer.
 */

function fingerprint(tag: string): CatalogFingerprint {
  return {
    version: FINGERPRINT_VERSION,
    sections: Object.fromEntries(
      FINGERPRINT_SECTIONS.map((s) => [s, `${tag}-${s}`])
    ) as Record<FingerprintSection, string>,
  }
}

function step(id: string, sql: string, over: Partial<PlanStep> = {}): PlanStep {
  return {
    id,
    origin: "engine",
    sql,
    verb: "alter",
    class: "catalogOnly",
    lockClass: "accessExclusive",
    transactionality: "transactional",
    newSegmentBefore: false,
    lockedTables: [],
    produces: [],
    consumes: [],
    destroys: [],
    produced: [],
    destroyed: [],
    consumed: [],
    dataLoss: false,
    rewriteRisk: false,
    guards: [],
    ...over,
  }
}

/** Хеш плану для звіту з доказів фейкової репетиції. */
const PLAN_HASH = "e".repeat(64)

/** Факти сервера фейкової цілі — ті самі, що прочитав план. */
const SERVER = {
  major: 17,
  encoding: "UTF8",
  collate: "C.UTF-8",
  ctype: "C.UTF-8",
  localeProvider: "c",
  locale: null,
  collationVersion: null,
}

const TARGET = fingerprint("target")
const DESIRED = fingerprint("desired")

const plan: ExecutablePlan = {
  fromHash: null,
  toHash: "b".repeat(64),
  scope: { schemas: ["app", "simetra"] },
  engine: { name: "pg-delta", version: "1.0.0-alpha.60" },
  steps: [
    step("s1", "ALTER TABLE app.t ADD COLUMN d int", {
      lockedTables: [{ schema: "app", name: "t" }],
    }),
    // `share` не блокується наперед: його бере сам оператор
    step("s2", "CREATE INDEX i ON app.u (id)", {
      lockClass: "share",
      lockedTables: [{ schema: "app", name: "u" }],
    }),
    step("s3", 'ALTER TABLE app."x.y" ADD COLUMN e int', {
      lockedTables: [
        { schema: "app", name: "t" },
        { schema: "app", name: "x.y" },
      ],
    }),
  ],
  requiredPermissions: [],
  permissionItems: [],
  drift: null,
  targetFingerprint: TARGET,
  desiredFingerprint: DESIRED,
  role: "simetra_owner",
  server: SERVER,
  ledgerHead: null,
  implicitLocks: [],
  locks: [
    { schema: "app", name: "t", mode: "accessExclusive" },
    { schema: "app", name: "x.y", mode: "accessExclusive" },
  ],
  foreignKeys: { subjects: [], live: [] },
  preamble: [{ name: "search_path", value: "pg_catalog" }],
  revalidationSearchPath: '"$user", public, extensions',
  plpgsqlCheck: "unavailable",
  platformFunctions: [],
  desiredInvalid: [],
  promotion: null,
  group: null,
  groupRows: null,
  resultCatalog: { tables: [], enumTypes: [], units: [] },
}

const RECORD: PromotionRecord = {
  format: 2,
  base: "0".repeat(64),
  result: "1".repeat(64),
  objectId: "00000000-0000-4000-8000-000000000001",
  kind: "Catalog",
  tables: [],
  columns: [],
  typeChanges: [],
  dataSteps: [],
  retired: [],
  relaxed: [],
  tightened: [],
  rowLevelSecurity: [],
  deleteSemantics: [],
  conversions: [],
  movedUnits: [],
  rewrittenUnits: [],
  contractChanges: [],
}

const RECORD_HASH = await promotionRecordHash(RECORD)

/** План із промоцією: пункт `access:` поза `requiredPermissions`. */
const promoted: ExecutablePlan = {
  ...plan,
  // Поле лише показ: раннер рахує пункти з `permissionItems`, тож порожнє не допомагає
  requiredPermissions: [],
  permissionItems: [
    { token: "access:app.party", summary: ["simetra_anon: select"] },
  ],
  promotion: {
    recordHash: RECORD_HASH,
    record: RECORD,
    preservation: [],
    columns: [],
    canonicalNames: [],
    conversions: [],
    data: [],
  },
}

/**
 * Запис з однією таблицею `app.t → app.u` і його хеш: секція зі
 * збереженням мусить мати рівно один замір на кожну таблицю запису.
 */
const TABLED: PromotionRecord = {
  ...RECORD,
  tables: [{ id: RECORD.objectId, schema: "app", from: "t", to: "u" }],
}
const tabled = {
  record: TABLED,
  recordHash: await promotionRecordHash(TABLED),
}

/**
 * Заглушка доказу репетиції (фаза 18): двигун не бачить розбіжності. Тести,
 * що не перевіряють сам доказ, підставляють її в `rehearse`.
 */
const stubRehearsal: RehearsalProof = {
  engine: {
    plan: () => ({ actions: [], empty: true, preamble: [], diagnostics: [] }),
  },
  desired: {} as EngineCatalog,
}

const options: ExecuteOptions = {
  mode: "apply",
  planHash: "p".repeat(64),
  allow: [],
  snapshot: { tables: [] },
  runtimeCatalog: STUB_RUNTIME_CATALOG,
  sleep: async () => {},
}

const withMode = (mode: "apply" | "rehearse" | "proof"): ExecuteOptions =>
  mode === "rehearse"
    ? { ...options, mode, rehearsal: stubRehearsal }
    : { ...options, mode }

interface Script {
  /** Недійсні обмеження й індекси цілі після кроків (фаза 16). */
  invalid?: string[]
  locked?: boolean
  role?: string
  /** Рядки перепису `EXECUTE`; типово порожній. */
  census?: ForeignExecuteRow[]
  /** Помилка оператора з міткою `label` у спробі `attempt`. */
  fail?: (label: string, attempt: number) => Error | undefined
  /** Версія сервера цілі; типово Postgres 17. */
  serverVersion?: { num: number; version: string }
  /** Attributes of the connected role; `"none"` — no row. */
  owner?: { bypassrls: boolean; superuser: boolean } | "none"
  /** Факти сервера цілі; типово `SERVER`. */
  server?: Record<string, unknown>
  /** `apply_id` останнього рядка ledger цілі; типово ledger порожній. */
  ledgerHead?: string
  /** Ledger після обриву з'єднання: є рядок цього застосування. */
  ledgerHasApply?: boolean
  /** Форма знайденого рядка ledger; типово поточна. */
  ledgerFormat?: number
  /** Секції відбитка цілі до кроків; типово `TARGET`. */
  targetSections?: CatalogFingerprint["sections"]
  /** Секції відбитка після кроків; типово `DESIRED`. */
  resultSections?: CatalogFingerprint["sections"]
  /** Діагностичний витяг у транзакції; типово фейк витягу не має. */
  extract?: () => Promise<Extracted>
  /** Таблиці до кроків і замки сесії для звірки сліду. */
  existing?: {
    oid: string
    schema: string
    name: string
    ancestors: string[]
  }[]
  held?: { oid: string; mode: string }[]
  /** Таблиці замків, що є в базі (копії доказу). */
  present?: { schema: string; name: string }[]
  /**
   * Глобальні типові привілеї ролі за номером читання в спробі: 0 — після
   * замка, 1 — після нейтралізації, 2 — після відновлення; типово немає.
   */
  defaultPrivileges?: (call: number) => DefaultPrivilege[]
  /** FK цілі, що торкаються таблиць сліду; типово немає. */
  foreignKeys?: LiveForeignKey[]
  /**
   * Результат DO-блоку валідаторів за номером виклику в спробі: 0 — базова
   * лінія, 1 — після кроків; `"none"` — блок завершився без результату.
   * Типово помилок немає.
   */
  validators?: (call: number) => ValidatorResult | "none"
  /** Сліпі функції цілі; типово немає. */
  blind?: string[]
  /** Сліпі функції цілі з переліку пресету провайдера; типово немає. */
  /** Факти `plpgsql_check` бази поверх «немає, але можна поставити». */
  plpgsql?: Record<string, unknown>
  /** Групи помилок `plpgsql_check` за номером виклику: 0 — до, 1 — після. */
  plpgsqlGroups?: (call: number) => Record<string, unknown>[]
  /** `session_replication_role` транзакції; типово `origin`. */
  replicationRole?: string
  /** Ім'я тимчасової таблиці кроків даних уже зайняте в `pg_temp`. */
  tempTaken?: boolean
  /** Скільки значень змінює приведення сторожа кроку даних за міткою. */
  lost?: (label: string) => number
  /** Живі тригери користувача записуваної таблиці; типово немає. */
  triggers?: { name: string; enabled: string }[]
  /** Увімкнені тригери призначення номера на таблицях бази; типово немає. */
  numberAssign?: {
    schema: string
    table: string
    name: string
    enabled: string
  }[]
  /** Не внутрішні тригери таблиці кроку заповнення; типово немає. */
  liveTriggers?: { name: string; enabled: string; definition: string }[]
  /** `rowCount` кроку заповнення; типово 2. */
  filled?: number
  /** `NULL` колонки перед `SET NOT NULL` без заповнення; типово 0. */
  nulls?: number
  /** Ключі рядків, що порушують правило групи; типово немає. */
  folderKeys?: string[]
  /** Сторож приведення кроку даних не повертає рядка. */
  noGuardRow?: boolean
  /** Лічильники обчислених і записаних рядків; типово 3 і стільки ж. */
  computed?: number
  written?: number
  /** `count(*)` кожного заміру збереження; типово `1`. */
  measured?: string
  /** Відповідь на оператор за міткою — перед усіма типовими. */
  answer?: (label: string) => Record<string, unknown>[] | undefined
  /** Набір перевидання функцій (фаза 12a); типово `REISSUED`. */
  reissue?: ReissueRow[]
}

/** Рядок набору перевидання: `skip` — чому роль не може замінити функцію. */
type ReissueRow = {
  name: string
  definition: string
  skip: "owner" | "schema-create" | null
}

/**
 * Набір перевидання фейкової цілі: дві функції, тож відмова однієї видно
 * серед інших. Тексти без слів, за якими `labelOf` ховає оператор.
 */
const REISSUED: ReissueRow[] = [
  {
    name: "app.f()",
    definition:
      "CREATE OR REPLACE FUNCTION app.f()\n RETURNS integer\n LANGUAGE sql\nAS $function$select 1$function$\n",
    skip: null,
  },
  {
    name: "simetra.g(integer)",
    definition:
      "CREATE OR REPLACE FUNCTION simetra.g(x integer)\n RETURNS integer\n LANGUAGE plpgsql\nAS $function$begin return x; end$function$\n",
    skip: null,
  },
]

/** Факти бази: розширення немає, роль може його поставити. */
const PLPGSQL_FACTS = {
  installed: false,
  schema: null,
  schemaUsage: false,
  functionExecute: false,
  available: true,
  trusted: false,
  superuser: false,
  createOnDatabase: true,
  checkSchemaTaken: false,
}

/** Те, що DO-блок валідаторів віддає винятком `SIMFE`. */
interface ValidatorResult {
  total: number
  errors: {
    oid: string
    signature: string
    sqlstate: string
    message: string
  }[]
}

/** Налаштування транзакції фейкової бази до будь-якого `set_config`. */
const SESSION = { search_path: '"$user", public', check_function_bodies: "on" }

/** Чинний звіт репетиції плану з групою без таблиць. */
const groupReport = (over: Partial<RehearsalReport> = {}): RehearsalReport => ({
  format: REHEARSAL_FORMAT,
  planHash: options.planHash,
  server: SERVER,
  ledgerHead: null,
  rows: [],
  durations: { phases: [], steps: [], longestStatementMs: 100, stopMs: 0 },
  losses: [],
  data: [],
  backfills: [],
  preservation: [],
  plpgsqlCheck: "skipped",
  triggers: [],
  lockFootprint: [],
  ...over,
})

/** Мітка оператора для журналу: що саме виконав раннер. */
function labelOf(sql: string): string | undefined {
  // Перепис `EXECUTE` — першим: він називає й каталоги інших міток
  if (sql.includes("function_rows AS (")) return "census"
  // Набір перевидання (фаза 12a) — до сліпих функцій: обидва запити
  // друкують `regprocedure`
  if (sql.includes("pg_get_functiondef(p.oid) AS definition"))
    return "reissue-set"
  // До ролі: запит теж називає `current_user`
  if (sql.includes("FROM pg_catalog.pg_default_acl")) return "privileges"
  // Оператори кроків даних (фази 8 і 10)
  if (sql.includes("current_setting('session_replication_role')"))
    return "replication-role"
  if (sql.includes(" AS taken")) return "temp-name"
  if (sql.startsWith("CREATE TEMP TABLE "))
    return `compute ${/^CREATE TEMP TABLE (\S+)/.exec(sql)![1]!}`
  if (sql.includes(" AS computed FROM pg_temp."))
    return `count ${/FROM pg_temp\.(\S+)$/.exec(sql)![1]!}`
  if (sql.includes(" AS lost FROM (SELECT (\n"))
    return `guard ${/\(SELECT \(\n([\s\S]*)\n\) AS x FROM /.exec(sql)![1]!}`
  // Живі тригери кроку заповнення — до тригерів користувача: запит містить
  // і їхній фрагмент
  if (sql.includes("pg_get_triggerdef(t.oid) as definition"))
    return "live-triggers"
  if (sql.includes("p.proname = $2")) return "number-assign"
  if (sql.includes("t.tgenabled::text as enabled")) return "triggers"
  if (sql.startsWith("WITH filled AS (UPDATE "))
    return `backfill ${/^WITH filled AS \(UPDATE (\S+)/.exec(sql)![1]!}`
  if (sql.startsWith("SELECT pg_catalog.count(*) AS n FROM "))
    return `nulls ${/ FROM (\S+(?: WHERE .*)?)$/.exec(sql)![1]!}`
  if (sql.startsWith("WITH violations AS (")) return "folders"
  if (sql.startsWith("WITH u AS (UPDATE "))
    return `write ${/^WITH u AS \(UPDATE (\S+)/.exec(sql)![1]!}`
  if (sql.includes("current_setting(s.name)")) return "get-settings"
  if (sql.includes("set_config(s.name, s.value, true)")) return "set-settings"
  if (sql.startsWith("DO $simetra$")) return "validators"
  if (sql.includes("simetra_revalidate")) return undefined
  if (sql.includes("pg_available_extension_versions")) return "plpgsql-facts"
  if (sql.includes("plpgsql_check_function_tb(p.oid")) return "plpgsql-check"
  if (sql.includes("regprocedure::text AS signature")) return "blind"
  if (sql === "SET CONSTRAINTS ALL IMMEDIATE") return "set-constraints"
  if (sql.includes("c.convalidated")) return "invalid"
  if (sql.includes("current_setting('server_version') AS version"))
    return "server-version"
  if (sql.includes("FROM pg_catalog.pg_database")) return "server"
  if (sql.includes("ORDER BY id DESC")) return "ledger-head"
  if (sql.includes("pg_try_advisory_xact_lock")) return "try-lock"
  if (sql.includes("pg_advisory_xact_lock")) return "lookup-lock"
  // Тайм-аут зі звіту (фаза 6c) — окремо від пошуку після обриву
  if (sql === "SELECT pg_catalog.set_config('statement_timeout', $1, true)")
    return "report-timeout"
  if (sql.includes("set_config('statement_timeout', $1"))
    return "lookup-timeouts"
  if (sql.includes("set_config('lock_timeout'")) return "timeouts"
  if (sql.includes("AS bypassrls")) return "owner-gate"
  if (sql.includes("current_user")) return "role"
  if (sql.includes("FROM pg_catalog.pg_locks")) return "held-locks"
  if (sql.includes("c.oid::text AS oid")) return "existing"
  if (sql.includes("k.contype = 'f'")) return "foreign-keys"
  if (sql.includes("x(schema text, name text)")) return "present"
  if (sql.includes("to_regclass") && sql.includes(" AS marker")) return "state"
  if (sql.startsWith("SAVEPOINT simetra_fingerprint")) return "fingerprint"
  if (sql.startsWith("INSERT INTO simetra.marker")) return "marker"
  if (sql.startsWith("INSERT INTO simetra.ledger")) return "ledger"
  if (sql.includes("WHERE apply_id")) return "lookup"
  if (sql.includes("current_setting('search_path')")) return "save-path"
  if (sql.includes("set_config('search_path'")) return "set-path"
  if (sql.includes("check_function_bodies")) return "function-bodies"
  // Заміри й проби рахують вирази в підзапиті: мітка — таблиця підзапиту
  // і вираз проби між переводами рядка
  if (sql.includes("hashtextextended"))
    return `measure ${/ FROM (\S+)\) AS s$/.exec(sql)![1]!}`
  if (sql.includes(" AS probe"))
    return `probe ${/\(SELECT \(\n([\s\S]*)\n\) AS x FROM /.exec(sql)![1]!}`
  // Решта операторів відбитка й стану — частини вже позначених кроків
  if (
    sql.includes("search_path") ||
    sql.includes("jit = off") ||
    sql.includes("simetra_fingerprint") ||
    sql.includes("encode(sha256") ||
    sql.includes("to_regclass")
  )
    return undefined
  return sql
}

/** Рядки операторів кроків даних фейкової бази; інше — `undefined`. */
function dataRows(
  label: string | undefined,
  script: Script
): Record<string, unknown>[] | undefined {
  const computed = script.computed ?? 3
  const answer = label === undefined ? undefined : script.answer?.(label)
  if (answer !== undefined) return answer
  if (label === "census") return (script.census ?? []).map((row) => ({ row }))
  if (label === "reissue-set") return script.reissue ?? REISSUED
  if (label === "replication-role")
    return [{ role: script.replicationRole ?? "origin" }]
  if (label === "temp-name") return [{ taken: script.tempTaken ?? false }]
  if (label === "triggers") return script.triggers ?? []
  if (label === "live-triggers") return script.liveTriggers ?? []
  if (label?.startsWith("backfill ") === true)
    return [{ n: String(script.filled ?? 2) }]
  if (label?.startsWith("nulls ") === true)
    return [{ n: String(script.nulls ?? 0) }]
  if (label === "folders") {
    const keys = script.folderKeys ?? []
    return [{ n: String(keys.length), keys }]
  }
  if (label?.startsWith("guard ") === true && script.noGuardRow === true)
    return []
  if (label?.startsWith("guard ") === true)
    return [{ lost: String(script.lost?.(label) ?? 0) }]
  if (label?.startsWith("count ") === true)
    return [{ computed: String(computed) }]
  if (label?.startsWith("write ") === true)
    return [{ written: String(script.written ?? computed) }]
  return undefined
}

function fakeDb(script: Script = {}) {
  const log: string[] = []
  const params: Record<string, readonly unknown[] | undefined> = {}
  /** Налаштування транзакції під кожним виконанням оператора з міткою. */
  const seen: Record<string, Record<string, string>[]> = {}
  let attempt = 0
  const db: ApplyDatabase = {
    statement: () => Promise.reject(new Error("no statement expected")),
    async transaction(_target, end, fn) {
      attempt++
      let stepsRan = false
      let validatorCalls = 0
      let plpgsqlCalls = 0
      let privilegeCalls = 0
      const settings: Record<string, string> = { ...SESSION }
      log.push("BEGIN")
      const tx = {
        query: async <R extends Record<string, unknown>>(
          sql: string,
          p?: readonly unknown[]
        ): Promise<R[]> => {
          const label = labelOf(sql)
          if (label !== undefined) {
            // Точка збереження каталожного шляху тут — частина перепису
            if (label === "census") log.pop()
            log.push(label)
            params[label] = p
          }
          if (label !== undefined)
            seen[label] = [...(seen[label] ?? []), { ...settings }]
          const error =
            label === undefined ? undefined : script.fail?.(label, attempt)
          if (error !== undefined) throw error
          if (plan.steps.some((s) => s.sql === sql)) stepsRan = true
          if (label === "set-settings") {
            const [names, values] = p as [string[], string[]]
            names.forEach((n, i) => (settings[n] = values[i]!))
          }
          if (label === "validators") {
            const result = script.validators?.(validatorCalls++) ?? {
              total: 0,
              errors: [],
            }
            if (result !== "none")
              throw new ApplyDbError(JSON.stringify(result), "SIMFE")
          }
          if (label === "number-assign") {
            const asked = JSON.parse(p![2] as string) as {
              schema: string
              name: string
            }[]
            // Як база: лише названі таблиці й лише ще не вимкнені тригери
            return (script.numberAssign ?? []).filter(
              (t) =>
                asked.some(
                  (a) => a.schema === t.schema && a.name === t.table
                ) &&
                !log.includes(
                  `ALTER TABLE ${t.schema}.${t.table} DISABLE TRIGGER ${t.name}`
                )
            ) as unknown as R[]
          }
          const data = dataRows(label, script)
          if (data !== undefined) return data as R[]
          const identity: Record<string, unknown>[] | undefined =
            label === "server-version"
              ? [script.serverVersion ?? { num: 170006, version: "17.6" }]
              : label === "owner-gate"
                ? script.owner === "none"
                  ? []
                  : [script.owner ?? { bypassrls: true, superuser: false }]
                : label === "server"
                  ? [{ ...SERVER, ...script.server }]
                  : label === "ledger-head"
                    ? script.ledgerHead === undefined
                      ? []
                      : [{ head: script.ledgerHead }]
                    : undefined
          if (identity !== undefined) return identity as R[]
          if (label === "foreign-keys")
            return (script.foreignKeys ?? []).map((fk) => ({
              schema: fk.schema,
              table: fk.table,
              columns: fk.columns,
              ref_schema: fk.references.schema,
              ref_table: fk.references.table,
              ref_columns: fk.references.columns,
            })) as unknown as R[]
          const rows: Record<string, unknown>[] =
            label?.startsWith("measure") === true
              ? [{ rows: script.measured ?? "1", c0: "5" }]
              : label === "get-settings"
                ? (p![0] as string[]).map((n) => ({ value: settings[n] }))
                : label === "blind"
                  ? [
                      ...(script.blind ?? []).map((signature) => ({
                        signature,
                      })),
                    ]
                  : label === "invalid"
                    ? (script.invalid ?? []).map((object) => ({ object }))
                    : label === "plpgsql-facts"
                      ? [{ ...PLPGSQL_FACTS, ...script.plpgsql }]
                      : label === "plpgsql-check"
                        ? (script.plpgsqlGroups?.(plpgsqlCalls++) ?? [])
                        : label === "present"
                          ? (script.present ?? [])
                          : label === "privileges"
                            ? (
                                script.defaultPrivileges?.(privilegeCalls++) ??
                                []
                              ).map((r) => ({ ...r, locked: true }))
                            : label === "existing"
                              ? (script.existing ?? [])
                              : label === "held-locks"
                                ? (script.held ?? [])
                                : label === "try-lock"
                                  ? [{ locked: script.locked ?? true }]
                                  : label === "role"
                                    ? [
                                        {
                                          role: script.role ?? "simetra_owner",
                                        },
                                      ]
                                    : sql.includes(" AS marker")
                                      ? [{ marker: false, ledger: false }]
                                      : sql.includes("to_regclass")
                                        ? [{ exists: true }]
                                        : label === "lookup"
                                          ? script.ledgerHasApply === true
                                            ? [
                                                {
                                                  format:
                                                    script.ledgerFormat ?? 1,
                                                },
                                              ]
                                            : []
                                          : sql.includes("encode(sha256")
                                            ? [
                                                {
                                                  ...(stepsRan
                                                    ? (script.resultSections ??
                                                      DESIRED.sections)
                                                    : (script.targetSections ??
                                                      TARGET.sections)),
                                                  prints: "{}",
                                                },
                                              ]
                                            : []
          return rows as R[]
        },
        extract: async (): Promise<Extracted> => {
          log.push("extract")
          return script.extract === undefined
            ? ({
                model: { tables: [], enumTypes: [], units: [] },
                catalog: {},
                diagnostics: [],
                unpopulated: [],
              } as unknown as Extracted)
            : script.extract()
        },
      }
      try {
        const value = await fn(tx)
        log.push(end === "commit" ? "COMMIT" : "ROLLBACK")
        return value
      } catch (error) {
        log.push("ROLLBACK")
        throw error
      }
    },
  }
  return { db, log, params, seen }
}

/**
 * Фейкова база з годинником, що йде лише всередині операторів: оператор
 * коштує `cost(sql)` мс, витяг — `extractCost`. Так тривалість кожного
 * запису доказів відома наперед, а не залежить від швидкості тесту.
 */
function clocked(
  script: Script = {},
  cost: (sql: string) => number = () => 5,
  extractCost = 0
) {
  let now = 0
  const fake = fakeDb(script)
  const db: ApplyDatabase = {
    statement: (target, sql) => fake.db.statement(target, sql),
    transaction: (t, end, fn) =>
      fake.db.transaction(t, end, (tx) =>
        fn({
          query: (sql, p) => {
            now += cost(sql)
            return tx.query(sql, p)
          },
          extract: (scope) => {
            now += extractCost
            return tx.extract(scope)
          },
        })
      ),
  }
  return { ...fake, db, clock: () => now }
}

const target = { url: "postgres://fake" }

/** Замок глобальних типових привілеїв ролі: оператор змісту не міняє. */
const LOCK_PRIVILEGES = [
  "FUNCTIONS",
  "SCHEMAS",
  "TABLES",
  "SEQUENCES",
  "TYPES",
].map(
  (on) =>
    `ALTER DEFAULT PRIVILEGES REVOKE GRANT OPTION FOR ALL ON ${on} FROM PUBLIC`
)

describe("executePlan", () => {
  it("runs one attempt in the order of decision 11", async () => {
    const { db, log, params } = fakeDb()
    const outcome = await executePlan(db, target, plan, options)
    expect(outcome).toMatchObject({ status: "committed", attempts: 1 })
    expect(log).toEqual([
      "BEGIN",
      "try-lock",
      // Версія сервера — одразу після замка застосування: жодна раніша фаза
      // не впаде сирою помилкою версійно залежного читання
      "server-version",
      // Власник без BYPASSRLS — відмова до будь-якого кроку
      "owner-gate",
      "role",
      // Функції поза текою — до замірів і кроків
      "census",
      "timeouts",
      "state",
      // 4e. Факти сервера, голова ledger
      "server",
      "ledger-head",
      'LOCK TABLE app.t, app."x.y" IN ACCESS EXCLUSIVE MODE',
      "fingerprint",
      // 7. Базова лінія тіл під налаштуваннями ревалідації
      "get-settings",
      "set-settings",
      "validators",
      "set-settings",
      // 7а. Замок типових привілеїв ролі, потім читання: рядків немає
      ...LOCK_PRIVILEGES,
      "privileges",
      // 11. Кроки двигуна під преамбулою
      "get-settings",
      "set-settings",
      "ALTER TABLE app.t ADD COLUMN d int",
      "CREATE INDEX i ON app.u (id)",
      'ALTER TABLE app."x.y" ADD COLUMN e int',
      "set-settings",
      // 12. Звірка типових привілеїв іде й без рядків
      "privileges",
      // 12a. Перевидання функцій межі
      "get-settings",
      "set-settings",
      "reissue-set",
      ...REISSUED.map((f) => f.definition),
      "set-settings",
      "set-constraints",
      // 15. Ревалідація й сліпі функції
      "get-settings",
      "set-settings",
      "validators",
      "blind",
      "set-settings",
      // 16. Валідність; далі відбиток результату
      "fingerprint",
      "invalid",
      "fingerprint",
      // 18а. Той самий перепис після змін, до стану
      "census",
      "marker",
      "ledger",
      "COMMIT",
    ])
    expect(params.timeouts).toEqual(["3000ms", "600000ms", "60000ms"])
  })

  /** Журнал операторів разом із параметрами кожного. */
  function spied(script: Script = {}) {
    const calls: { sql: string; params?: readonly unknown[] }[] = []
    const { db, log } = fakeDb(script)
    const spy: ApplyDatabase = {
      statement: (target, sql) => db.statement(target, sql),
      transaction: (t, end, fn) =>
        db.transaction(t, end, (tx) =>
          fn({
            ...tx,
            query: (sql, p) => {
              calls.push({ sql, params: p })
              return tx.query(sql, p)
            },
          })
        ),
    }
    return { db: spy, log, calls }
  }

  it("takes the locks from the strongest mode down, before the fingerprint", async () => {
    const { db, log } = fakeDb()
    const outcome = await executePlan(
      db,
      target,
      {
        ...plan,
        locks: [
          ...plan.locks,
          { schema: "app", name: "p", mode: "shareRowExclusive" },
          { schema: "ref", name: "q", mode: "shareRowExclusive" },
          { schema: "app", name: "s", mode: "share" },
          { schema: "app", name: "v", mode: "shareUpdateExclusive" },
        ],
      },
      options
    )
    expect(outcome).toMatchObject({ status: "committed" })
    const locks = log.filter((l) => l.startsWith("LOCK TABLE"))
    expect(locks).toEqual([
      'LOCK TABLE app.t, app."x.y" IN ACCESS EXCLUSIVE MODE',
      "LOCK TABLE app.p, ref.q IN SHARE ROW EXCLUSIVE MODE",
      "LOCK TABLE app.s IN SHARE MODE",
      "LOCK TABLE app.v IN SHARE UPDATE EXCLUSIVE MODE",
    ])
    expect(log.indexOf(locks.at(-1)!)).toBeLessThan(log.indexOf("fingerprint"))
  })

  it("refuses a lock privilege denial without a retry", async () => {
    const { db, log } = fakeDb({
      fail: (label) =>
        label.startsWith("LOCK TABLE")
          ? new ApplyDbError("permission denied for table t", "42501")
          : undefined,
    })
    const outcome = await executePlan(db, target, plan, options)
    expect(outcome).toMatchObject({
      status: "refused",
      attempts: 1,
      diagnostics: [
        {
          code: "apply.lock-privilege",
          params: {
            mode: "ACCESS EXCLUSIVE",
            tables: 'app.t, app."x.y"',
            error: "permission denied for table t",
          },
        },
      ],
    })
    expect(log.filter((l) => l === "BEGIN")).toHaveLength(1)
  })

  it.each([
    [
      "a role with neither BYPASSRLS nor superuser",
      { bypassrls: false, superuser: false },
    ],
    ["a missing role row (fail-closed)", "none" as const],
  ])(
    "refuses %s right after the version check, before any step",
    async (_n, owner) => {
      const { db, log } = fakeDb({ owner })
      const outcome = await executePlan(db, target, plan, options)
      expect(outcome).toMatchObject({
        status: "refused",
        diagnostics: [{ code: "plan.owner-not-bypassrls" }],
      })
      expect(log).toEqual([
        "BEGIN",
        "try-lock",
        "server-version",
        "owner-gate",
        "ROLLBACK",
      ])
    }
  )

  it("lets a superuser without BYPASSRLS through", async () => {
    const { db } = fakeDb({ owner: { bypassrls: false, superuser: true } })
    expect(await executePlan(db, target, plan, options)).toMatchObject({
      status: "committed",
    })
  })

  it("refuses a role other than the plan's right after the advisory lock", async () => {
    const { db, log } = fakeDb({ role: "someone_else" })
    const outcome = await executePlan(db, target, plan, {
      ...options,
      mode: "rehearse",
      rehearsal: stubRehearsal,
    })
    expect(outcome).toMatchObject({
      status: "refused",
      diagnostics: [
        {
          code: "apply.role-mismatch",
          params: { plan: "simetra_owner", current: "someone_else" },
        },
      ],
    })
    expect(log).toEqual([
      "BEGIN",
      "try-lock",
      "server-version",
      "owner-gate",
      "role",
      "ROLLBACK",
    ])
    // Копія доказу — інша база, можливо з іншою роллю адміністрування
    const proof = fakeDb({ role: "someone_else" })
    expect(
      await executePlan(proof.db, target, plan, { ...options, mode: "proof" })
    ).toMatchObject({ status: "committed" })
  })

  // Роль сесії сама є суб'єктом перепису: для чужої ролі його порада хибна
  it("names a wrong role before a function outside the folder, and then the function", async () => {
    const census: ForeignExecuteRow[] = [
      {
        kind: "function",
        function: "ops.f()",
        owner: "boss",
        definer: false,
        subject: "simetra_command",
        source: "public",
        via: null,
        grantor: "boss",
      },
    ]
    for (const [role, code, last] of [
      ["someone_else", "apply.role-mismatch", ["role"]],
      [undefined, "plan.foreign-function-executable", ["role", "census"]],
    ] as const) {
      const { db, log } = fakeDb({ census, role })
      expect(
        await executePlan(db, target, plan, {
          ...options,
          mode: "rehearse",
          rehearsal: stubRehearsal,
        })
      ).toMatchObject({ status: "refused", diagnostics: [{ code }] })
      expect(log).toEqual([
        "BEGIN",
        "try-lock",
        "server-version",
        "owner-gate",
        ...last,
        "ROLLBACK",
      ])
    }
  })

  it("refuses another server", async () => {
    // Копія на сервері з іншим упорядкуванням —
    // не копія цієї цілі, навіть коли схема й стан ті самі
    for (const mode of ["apply", "rehearse"] as const) {
      const { db, log } = fakeDb({ server: { collate: "C" } })
      expect(await executePlan(db, target, plan, withMode(mode))).toMatchObject(
        {
          status: "refused",
          attempts: 1,
          diagnostics: [
            {
              code: "apply.target-changed",
              params: { sections: "server" },
            },
          ],
        }
      )
      // До блокувань і без повтору
      expect(log.some((l) => l.startsWith("LOCK TABLE"))).toBe(false)
      expect(log).not.toContain("ledger-head")
    }
    // На цілі — «ціль змінилася» без причини копії і без мітки відбитка
    const applied = await executePlan(
      fakeDb({ server: { collate: "C" } }).db,
      target,
      plan,
      options
    )
    expect(applied.diagnostics[0]!.params).toEqual({ sections: "server" })
    expect(applied.diagnostics[0]!.message).toBe(
      "The database changed after the plan was built; identity check: server facts (version, encoding, collation)"
    )
    // На репетиції — «не копія цілі плану» з переліком різних фактів:
    // перепланування на цілі дало б ті самі факти, тож порада — нова копія
    const rehearsed = await executePlan(
      fakeDb({ server: { collate: "C", ctype: "C" } }).db,
      target,
      plan,
      withMode("rehearse")
    )
    expect(rehearsed.diagnostics[0]!.params).toEqual({
      sections: "server",
      cause: "copy",
      facts: "collate, ctype",
    })
    expect(rehearsed.diagnostics[0]!.message).toBe(
      "This database is not a copy of the plan's target; the server facts differ: collate, ctype"
    )
    const hint = renderMessage(rehearsed.diagnostics[0]!).hint
    expect(hint).toContain(
      "Make the copy from the target after the plan was built, on a server with the same major version, encoding and collation"
    )
    expect(hint).not.toContain("Plan again")
    expect(hint).not.toContain("separate applies")
    // Копія доказу — інша база: її факти план не записував
    const proof = fakeDb({ server: { collate: "C" } })
    expect(
      await executePlan(proof.db, target, plan, withMode("proof"))
    ).toMatchObject({ status: "committed" })
    expect(proof.log).not.toContain("server")
    expect(proof.log).not.toContain("ledger-head")
  })

  it("refuses a server older than Postgres 17 before reading its facts", async () => {
    // Платформна спека §1: Postgres 17 — мінімум; без цієї відмови читання
    // фактів упало б сирим `42703` на `datlocale`
    for (const mode of ["apply", "rehearse"] as const) {
      const { db, log } = fakeDb({
        serverVersion: { num: 160004, version: "16.4" },
      })
      const outcome = await executePlan(db, target, plan, withMode(mode))
      expect(outcome).toMatchObject({
        status: "refused",
        attempts: 1,
        diagnostics: [
          { code: "apply.server-unsupported", params: { version: "16.4" } },
        ],
      })
      expect(outcome.diagnostics[0]!.message).toBe(
        "Simetra requires PostgreSQL 17 or newer; this server is 16.4"
      )
      expect(log).not.toContain("server")
      // Одразу після замка застосування, до будь-якої іншої фази
      expect(log).toEqual(["BEGIN", "try-lock", "server-version", "ROLLBACK"])
    }
  })

  it("refuses another ledger head", async () => {
    // Той самий ланцюжок, але ціль отримала
    // застосування окремо — голова ledger інша
    const head = "00000000-0000-4000-8000-0000000000aa"
    for (const mode of ["apply", "rehearse"] as const) {
      for (const [planHead, liveHead] of [
        [null, head],
        [head, undefined],
        [head, "00000000-0000-4000-8000-0000000000bb"],
      ] as const) {
        const { db, log } = fakeDb({ ledgerHead: liveHead })
        expect(
          await executePlan(
            db,
            target,
            { ...plan, ledgerHead: planHead },
            withMode(mode)
          )
        ).toMatchObject({
          status: "refused",
          diagnostics: [
            {
              code: "apply.target-changed",
              params: { sections: "ledger" },
            },
          ],
        })
        expect(log.some((l) => l.startsWith("LOCK TABLE"))).toBe(false)
      }
    }
    // Репетиція: база з тими самими планами, застосованими окремо, — не копія
    const rehearsed = await executePlan(
      fakeDb({ ledgerHead: head }).db,
      target,
      plan,
      withMode("rehearse")
    )
    expect(rehearsed.diagnostics[0]!.params).toEqual({
      sections: "ledger",
      cause: "copy",
    })
    expect(rehearsed.diagnostics[0]!.message).toBe(
      "This database is not a copy of the plan's target; the ledger head differs"
    )
    expect(renderMessage(rehearsed.diagnostics[0]!).hint).toContain(
      "received the same plans by separate applies is not a copy"
    )
    const applied = await executePlan(
      fakeDb({ ledgerHead: head }).db,
      target,
      plan,
      options
    )
    expect(applied.diagnostics[0]!.params).toEqual({ sections: "ledger" })
    // Та сама голова — застосування йде далі
    expect(
      await executePlan(
        fakeDb({ ledgerHead: head }).db,
        target,
        { ...plan, ledgerHead: head },
        options
      )
    ).toMatchObject({ status: "committed" })
    expect(
      await executePlan(
        fakeDb({ ledgerHead: head }).db,
        target,
        plan,
        withMode("proof")
      )
    ).toMatchObject({ status: "committed" })
  })

  it("compares the target fingerprint without owners on a rehearsal", async () => {
    // Відновлена копія може мати інших
    // власників; з власником порівнює лише застосування
    const owners = { ...TARGET.sections, owner: "copy-owner" }
    const rehearsal = fakeDb({ targetSections: owners })
    expect(
      await executePlan(rehearsal.db, target, plan, withMode("rehearse"))
    ).toMatchObject({ status: "rolledBack", diagnostics: [] })
    expect(rehearsal.log).toContain("extract")
    const applied = fakeDb({ targetSections: owners })
    const outcome = await executePlan(applied.db, target, plan, options)
    expect(outcome).toMatchObject({
      status: "refused",
      diagnostics: [
        { code: "apply.target-changed", params: { sections: "owner" } },
      ],
    })
    expect(outcome.diagnostics[0]!.params).not.toHaveProperty("cause")
  })

  it("names the owners as the cause of a changed target on a rehearsal", async () => {
    // Копія з іншими власниками і явними грантами: ACL пишеться відносно
    // власника, тож різниться й він. Причину називає секція власника, яку
    // порівняння вже дає, — без нової звірки й без нормалізації ACL
    const both = { ...TARGET.sections, owner: "copy-owner", acl: "copy-acl" }
    const rehearsal = await executePlan(
      fakeDb({ targetSections: both }).db,
      target,
      plan,
      withMode("rehearse")
    )
    expect(rehearsal).toMatchObject({ status: "refused" })
    expect(rehearsal.diagnostics[0]!.params).toEqual({
      sections: "acl",
      cause: "owners",
    })
    expect(rehearsal.diagnostics[0]!.message).toContain(
      "the owners of the copy differ from the target"
    )
    // Без різниці власників — причини немає
    const acl = await executePlan(
      fakeDb({ targetSections: { ...TARGET.sections, acl: "copy-acl" } }).db,
      target,
      plan,
      withMode("rehearse")
    )
    expect(acl.diagnostics[0]!.params).toEqual({ sections: "acl" })
    // Другі власники плюс справжня зміна схеми — причина не «власники»:
    // порада про `--no-owner` сховала б зміну колонки
    const column = await executePlan(
      fakeDb({
        targetSections: {
          ...TARGET.sections,
          owner: "copy-owner",
          acl: "copy-acl",
          columns: "copy-columns",
        },
      }).db,
      target,
      plan,
      withMode("rehearse")
    )
    expect(column.diagnostics[0]!.params).toEqual({
      sections: "columns, acl",
    })
    expect(column.diagnostics[0]!.message).not.toContain("owners")
    // Застосування називає обидві секції, причина — не копія
    const applied = await executePlan(
      fakeDb({ targetSections: both }).db,
      target,
      plan,
      options
    )
    expect(applied.diagnostics[0]!.params).toEqual({ sections: "acl, owner" })
  })

  describe("global default privileges of the role", () => {
    const rows: DefaultPrivilege[] = [
      {
        kind: "f",
        grantee: "simetra_owner",
        privilege: "EXECUTE",
        grantable: false,
        grantor: "simetra_owner",
      },
    ]
    const intent = step("s1", "ALTER TABLE app.t RENAME TO t2", {
      origin: "intent",
    })
    const seed = step("s5", "INSERT INTO app.n (id) VALUES (1)", {
      origin: "seeds",
    })
    const bracketed: ExecutablePlan = {
      ...plan,
      steps: [
        intent,
        ...plan.steps.map((s, i) => ({ ...s, id: `s${i + 2}` })),
        seed,
      ],
    }

    it.each(["apply", "rehearse", "proof"] as const)(
      "are neutralized before the first step and restored after the last one in %s mode",
      async (mode) => {
        const { db, log } = fakeDb({
          defaultPrivileges: (call) => (call === 1 ? [] : rows),
        })
        const outcome = await executePlan(db, target, bracketed, withMode(mode))
        expect(outcome.status).toBe(
          mode === "rehearse" ? "rolledBack" : "committed"
        )
        const first = log.indexOf(intent.sql)
        const last = log.indexOf(seed.sql)
        const reissue = log.indexOf("reissue-set")
        expect(first).toBeGreaterThan(-1)
        expect(log.slice(first - 10, first)).toEqual([
          ...LOCK_PRIVILEGES,
          "privileges",
          "ALTER DEFAULT PRIVILEGES REVOKE ALL ON FUNCTIONS FROM PUBLIC, CURRENT_USER, simetra_owner",
          "ALTER DEFAULT PRIVILEGES GRANT ALL ON FUNCTIONS TO CURRENT_USER",
          "ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC",
          "privileges",
        ])
        // Після останнього кроку — налаштування транзакції, потім відновлення
        expect(log.slice(last + 1, reissue)).toEqual([
          "set-settings",
          "ALTER DEFAULT PRIVILEGES REVOKE ALL ON FUNCTIONS FROM PUBLIC, CURRENT_USER",
          "ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO simetra_owner",
          "privileges",
          "get-settings",
          "set-settings",
        ])
      }
    )

    it("refuse the apply with the stage and roll it back", async () => {
      // Після відновлення рядка бракує
      const { db, log } = fakeDb({
        defaultPrivileges: (call) => (call === 0 ? rows : []),
      })
      expect(await executePlan(db, target, bracketed, options)).toMatchObject({
        status: "refused",
        attempts: 1,
        diagnostics: [
          { code: "apply.default-privileges", params: { stage: "restore" } },
        ],
      })
      expect(log.at(-1)).toBe("ROLLBACK")
      expect(log).not.toContain("marker")
    })
  })

  it("refuses before the locks when a foreign key of the footprint appeared after the plan", async () => {
    // План прочитав FK таблиці сліду, коли FK поза
    // межею ще не було; на цілі він уже є
    const subjects = [{ schema: "app", name: "t" }]
    const r: LiveForeignKey = {
      schema: "other",
      table: "r",
      columns: ["t"],
      references: { schema: "app", table: "t", columns: ["id"] },
    }
    const watched = { ...plan, foreignKeys: { subjects, live: [] } }
    const { db, log, params } = fakeDb({ foreignKeys: [r] })
    expect(await executePlan(db, target, watched, options)).toMatchObject({
      status: "refused",
      attempts: 1,
      diagnostics: [
        {
          code: "apply.target-changed",
          params: { sections: "foreignKeys" },
        },
      ],
    })
    expect(params["foreign-keys"]).toEqual([JSON.stringify(subjects)])
    expect(log.filter((l) => l === "BEGIN")).toHaveLength(1)
    expect(log.some((l) => l.startsWith("LOCK TABLE"))).toBe(false)
    // Після ланцюжка
    expect(log.indexOf("foreign-keys")).toBeGreaterThan(log.indexOf("state"))
    // Ті самі FK, що й у плані, — застосування йде далі. Ключі FK плану — в
    // іншому порядку, ніж їх складає читач: план з артефакту розбирає Zod за
    // своєю схемою, тож звірка — канонічна, а не за порядком ключів
    const reordered = {
      references: {
        columns: r.references.columns,
        table: r.references.table,
        schema: r.references.schema,
      },
      columns: r.columns,
      table: r.table,
      schema: r.schema,
    } satisfies LiveForeignKey
    const same = fakeDb({ foreignKeys: [r] })
    expect(
      await executePlan(
        same.db,
        target,
        { ...plan, foreignKeys: { subjects, live: [reordered] } },
        options
      )
    ).toMatchObject({ status: "committed" })
    // Копія доказу несе лише межу: FK там не читаються
    const proof = fakeDb({ foreignKeys: [r] })
    expect(
      await executePlan(proof.db, target, watched, {
        ...options,
        mode: "proof",
      })
    ).toMatchObject({ status: "committed" })
    expect(proof.log).not.toContain("foreign-keys")
  })

  it("warns about a lock beyond the plan's footprint on existing tables only", async () => {
    const { db } = fakeDb({
      existing: [
        { oid: "1", schema: "app", name: "t", ancestors: [] },
        { oid: "2", schema: "app", name: "p", ancestors: [] },
        { oid: "3", schema: "app", name: "w", ancestors: [] },
        { oid: "4", schema: "app", name: "x", ancestors: [] },
      ],
      held: [
        { oid: "1", mode: "AccessExclusiveLock" },
        { oid: "2", mode: "ShareRowExclusiveLock" },
        // Кілька режимів однієї таблиці — одне попередження з сильнішим
        { oid: "2", mode: "ShareLock" },
        // Не сильніше за ROW EXCLUSIVE
        { oid: "3", mode: "RowExclusiveLock" },
        { oid: "4", mode: "ShareUpdateExclusiveLock" },
        // Таблиця, створена планом: її до кроків не було
        { oid: "9", mode: "AccessExclusiveLock" },
      ],
    })
    const outcome = await executePlan(
      db,
      target,
      {
        ...plan,
        implicitLocks: [
          { schema: "app", name: "p", mode: "share", step: "s2" },
        ],
      },
      { ...options, mode: "rehearse", rehearsal: stubRehearsal }
    )
    expect(outcome).toMatchObject({
      status: "rolledBack",
      diagnostics: [
        {
          code: "apply.lock-footprint-exceeded",
          severity: "warning",
          params: {
            table: "app.p",
            mode: "SHARE ROW EXCLUSIVE",
            planned: "SHARE",
          },
        },
        {
          code: "apply.lock-footprint-exceeded",
          severity: "warning",
          params: {
            table: "app.x",
            mode: "SHARE UPDATE EXCLUSIVE",
            planned: "none",
          },
        },
      ],
    })
  })

  it("plans a child in the mode of its ancestors, locked without ONLY", async () => {
    const { db } = fakeDb({
      existing: [
        { oid: "1", schema: "app", name: "t", ancestors: [] },
        // Партиція партиції app.t: замок предка займає і її
        { oid: "5", schema: "app", name: "t_2026", ancestors: ["6", "1"] },
        { oid: "6", schema: "app", name: "t_y", ancestors: ["1"] },
        { oid: "7", schema: "app", name: "p", ancestors: [] },
        { oid: "8", schema: "app", name: "p_1", ancestors: ["7"] },
      ],
      held: [
        { oid: "1", mode: "AccessExclusiveLock" },
        { oid: "5", mode: "AccessExclusiveLock" },
        { oid: "6", mode: "AccessExclusiveLock" },
        // Нащадок неявного замка SHARE узяв сильніший режим — прогалина
        { oid: "8", mode: "ExclusiveLock" },
      ],
    })
    const outcome = await executePlan(
      db,
      target,
      {
        ...plan,
        implicitLocks: [
          { schema: "app", name: "p", mode: "share", step: "s2" },
        ],
      },
      { ...options, mode: "rehearse", rehearsal: stubRehearsal }
    )
    expect(outcome).toMatchObject({
      status: "rolledBack",
      diagnostics: [
        {
          code: "apply.lock-footprint-exceeded",
          params: { table: "app.p_1", mode: "EXCLUSIVE", planned: "SHARE" },
        },
      ],
    })
  })

  it("locks on the proof copy only the tables it has", async () => {
    const { db, log } = fakeDb({ present: [{ schema: "app", name: "t" }] })
    const outcome = await executePlan(db, target, plan, {
      ...options,
      mode: "proof",
    })
    expect(outcome).toMatchObject({ status: "committed" })
    expect(log.filter((l) => l.startsWith("LOCK TABLE"))).toEqual([
      "LOCK TABLE app.t IN ACCESS EXCLUSIVE MODE",
    ])
    // Ціль: таблиця, якої немає, — відмова «ціль змінилась», а не пропуск
    const live = fakeDb()
    await executePlan(live.db, target, plan, options)
    expect(live.log).not.toContain("present")
  })

  it("checks the lock footprint on rehearsal and proof, not on apply", async () => {
    for (const mode of ["rehearse", "proof"] as const) {
      const { db, log } = fakeDb()
      await executePlan(db, target, plan, withMode(mode))
      expect(log.indexOf("existing")).toBeLessThan(
        log.indexOf("ALTER TABLE app.t ADD COLUMN d int")
      )
      expect(log.indexOf("held-locks")).toBe(log.indexOf("ledger") + 1)
    }
    const { db, log } = fakeDb()
    await executePlan(db, target, plan, options)
    expect(log).not.toContain("existing")
    expect(log).not.toContain("held-locks")
  })

  it("locks the artifact's tables, not the step tables", async () => {
    const { db, log } = fakeDb()
    await executePlan(db, target, { ...plan, locks: [] }, options)
    expect(log.some((l) => l.startsWith("LOCK TABLE"))).toBe(false)
  })

  it("reports a vanished share-row-exclusive table as a changed target", async () => {
    const { db } = fakeDb({
      fail: (label) =>
        label.includes("SHARE ROW EXCLUSIVE")
          ? new ApplyDbError("gone", "42P01")
          : undefined,
    })
    const outcome = await executePlan(
      db,
      target,
      {
        ...plan,
        locks: [{ schema: "app", name: "p", mode: "shareRowExclusive" }],
      },
      options
    )
    expect(outcome).toMatchObject({
      status: "refused",
      diagnostics: [
        { code: "apply.target-changed", params: { sections: "relations" } },
      ],
    })
  })

  // Преамбула — лише навколо
  // блоку кроків двигуна разом із їхніми сторожами
  it("runs engine steps and their guards under the preamble, the other steps under the transaction settings", async () => {
    const intent = step("s1", "ALTER TABLE app.t RENAME TO t2", {
      origin: "intent",
    })
    const guard =
      "SELECT count(*) AS lost FROM app.t WHERE c IS NOT NULL AND c::int::text IS DISTINCT FROM c"
    const engineSteps = plan.steps.map((s, i) => ({
      ...s,
      id: `s${i + 2}`,
      guards: i === 0 ? [guard] : [],
    }))
    const { db, seen } = fakeDb()
    const outcome = await executePlan(
      db,
      target,
      {
        ...plan,
        steps: [intent, ...engineSteps],
        preamble: [
          { name: "search_path", value: "pg_catalog" },
          { name: "check_function_bodies", value: "off" },
        ],
      },
      options
    )
    expect(outcome).toMatchObject({ status: "committed" })
    const preamble = { search_path: "pg_catalog", check_function_bodies: "off" }
    expect(seen[guard]).toEqual([preamble])
    for (const s of engineSteps) expect(seen[s.sql]).toEqual([preamble])
    // Після блоку двигуна — знову налаштування транзакції
    expect(seen[intent.sql]).toEqual([SESSION])
    expect(seen.marker).toEqual([SESSION])
    expect(seen.ledger).toEqual([SESSION])
  })

  describe("versions block", () => {
    const engineSteps = plan.steps.map((s, i) => ({ ...s, id: `s${i + 1}` }))
    const n = engineSteps.length + 1
    const seed = step(`s${n}`, "DO $seed$ SELECT 1 $seed$", {
      origin: "versions",
      class: "validationScan",
      lockClass: "share",
    })
    const seeds = step(`s${n + 1}`, "INSERT INTO app.n (id) VALUES (1)", {
      origin: "seeds",
    })
    const SYNC = RAISE_SYNCHRONOUS_COMMIT_SQL

    // Версії пишуться з вимкненими тригерами, тож `touch` синхронного
    // коміту не ставить: його ставить раннер, і лише за непорожнього блоку
    it("runs the block after the engine and before the seeds with synchronous commit on", async () => {
      const fake = clocked()
      const outcome = await executePlan(
        fake.db,
        target,
        { ...plan, steps: [...engineSteps, seed, seeds] },
        { ...withMode("rehearse"), clock: fake.clock }
      )
      if (outcome.status !== "rolledBack")
        throw new Error(
          `not rolled back: ${JSON.stringify(outcome).slice(0, 500)}`
        )
      const at = (sql: string) => fake.log.indexOf(sql)
      expect(at(SYNC)).toBeGreaterThan(at(engineSteps.at(-1)!.sql))
      expect(at(SYNC)).toBeLessThan(at(seed.sql))
      expect(at(seed.sql)).toBeLessThan(at(seeds.sql))
      expect(
        outcome.evidence.durations.steps.some((s) => s.id === seed.id)
      ).toBe(true)
    })

    describe("bump step triggers", () => {
      const bump = step(`s${n}`, "UPDATE app.n SET version = 1", {
        origin: "versions",
        class: "dataStep",
        lockClass: "shareRowExclusive",
        lockedTables: [{ schema: "app", name: "n" }],
        triggers: [{ name: "tg", enabled: "O" }],
      })
      const run = (script: Parameters<typeof clocked>[0]) => {
        const fake = clocked(script)
        return executePlan(
          fake.db,
          target,
          { ...plan, steps: [...engineSteps, bump, seeds] },
          { ...withMode("rehearse"), clock: fake.clock }
        ).then((outcome) => ({ outcome, log: fake.log }))
      }

      it("checks the live triggers, disables them for the step and enables them after the block", async () => {
        const { outcome, log } = await run({
          triggers: [{ name: "tg", enabled: "O" }],
        })
        expect(outcome.status).toBe("rolledBack")
        const at = (sql: string) => log.indexOf(sql)
        const off = at("ALTER TABLE app.n DISABLE TRIGGER tg")
        const on = at("ALTER TABLE app.n ENABLE TRIGGER tg")
        expect(off).toBeGreaterThan(at("triggers"))
        expect(at(bump.sql)).toBeGreaterThan(off)
        expect(on).toBeGreaterThan(at(bump.sql))
        expect(on).toBeLessThan(at(seeds.sql))
      })

      it("refuses a mismatch of the live triggers before disabling anything", async () => {
        const { outcome, log } = await run({ triggers: [] })
        expect(outcome).toMatchObject({ status: "refused" })
        expect(JSON.stringify(outcome)).toContain("apply.target-changed")
        expect(log).not.toContain("ALTER TABLE app.n DISABLE TRIGGER tg")
        expect(log).not.toContain(bump.sql)
      })
    })

    // Підвищення умовне (лише з off і local): текст оператора тримає це
    it("raises synchronous commit only from off and local", () => {
      expect(SYNC).toContain("IN ('off', 'local')")
      expect(SYNC).not.toContain("remote_apply")
    })

    it("does not touch synchronous commit without a versions block", async () => {
      const fake = clocked()
      await executePlan(
        fake.db,
        target,
        { ...plan, steps: [...engineSteps, seeds] },
        { ...withMode("rehearse"), clock: fake.clock }
      )
      expect(fake.log).not.toContain(SYNC)
    })
  })

  describe("backfill steps", () => {
    const T = { schema: "app", name: "t" }
    const facts = {
      table: T,
      column: "d",
      rowsAtPlan: 2,
      permission: false,
      default: "0",
      triggers: [{ name: "audit", enabled: "A" as const }],
    }
    const setDefault = step(
      "s1",
      "ALTER TABLE app.t ALTER COLUMN d SET DEFAULT 0",
      {
        lockedTables: [T],
      }
    )
    const fill = (over: Partial<typeof facts> = {}) =>
      step("s2", backfillAction({ ...facts, ...over }).sql, {
        origin: "backfill",
        class: "dataStep",
        lockedTables: [T],
        backfill: { ...facts, ...over },
      })
    const setNotNull = step(
      "s3",
      "ALTER TABLE app.t ALTER COLUMN d SET NOT NULL",
      {
        lockedTables: [T],
      }
    )
    // Фейк бачить кроки лише модульного `plan`, тож відбиток після кроків тут
    // — відбиток цілі
    const withFill = (over: Partial<typeof facts> = {}): ExecutablePlan => ({
      ...plan,
      desiredFingerprint: TARGET,
      steps: [setDefault, fill(over), setNotNull],
    })
    const AUDIT = {
      name: "audit",
      enabled: "A",
      definition:
        "CREATE TRIGGER audit AFTER UPDATE ON app.t FOR EACH ROW EXECUTE FUNCTION app.audit()",
    }
    const PREAMBLE = { search_path: "pg_catalog", check_function_bodies: "on" }
    const filled = (log: string[]) => log.find((l) => l.startsWith("backfill "))

    // Заповнення — між кроками двигуна в порядку плану, поза
    // преамбулою й лише з `row_security = off`; показаний тригер
    // користувача вимкнено на час `UPDATE`, а ввімкнено в прочитаному
    // режимі після `SET CONSTRAINTS` під налаштуваннями транзакції
    it("fills between the engine steps with row security off and restores the triggers after SET CONSTRAINTS", async () => {
      const { db, log, seen } = fakeDb({ liveTriggers: [AUDIT] })
      const outcome = await executePlan(db, target, withFill(), options)
      expect(outcome).toMatchObject({
        status: "committed",
        backfills: [
          {
            step: "s2",
            schema: "app",
            table: "t",
            column: "d",
            rowsAtPlan: 2,
            rows: 2,
          },
        ],
      })
      const update = filled(log)!
      const at = (entry: string) => {
        const i = log.indexOf(entry, log.indexOf(setDefault.sql))
        expect(i, entry).toBeGreaterThan(-1)
        return i
      }
      const order = [
        setDefault.sql,
        "replication-role",
        "live-triggers",
        "ALTER TABLE app.t DISABLE TRIGGER audit",
        update,
        "set-constraints",
        "ALTER TABLE app.t ENABLE ALWAYS TRIGGER audit",
        setNotNull.sql,
      ].map(at)
      expect(order).toEqual([...order].sort((a, b) => a - b))
      expect(seen[setDefault.sql]).toEqual([PREAMBLE])
      expect(seen[setNotNull.sql]).toEqual([PREAMBLE])
      expect(seen[update]).toEqual([{ ...SESSION, row_security: "off" }])
      // Визначення тригерів — під шляхом витягу двигуна, а відкладене —
      // під налаштуваннями транзакції, а не кроку заповнення
      expect(seen["live-triggers"]).toEqual([
        { ...SESSION, search_path: "pg_catalog" },
      ])
      expect(seen["set-constraints"]![0]).toEqual(SESSION)
    })

    // Спека промоції §7.2: заповнений рядок без номера його не дістає
    it("disables the number assignment for the fill and restores its mode after SET CONSTRAINTS", async () => {
      const { db, log } = fakeDb({
        liveTriggers: [AUDIT],
        numberAssign: [
          { schema: "app", table: "t", name: "num_t", enabled: "A" },
          { schema: "app", table: "other", name: "num_o", enabled: "O" },
        ],
      })
      const outcome = await executePlan(db, target, withFill(), options)
      expect(outcome).toMatchObject({ status: "committed" })
      const update = filled(log)!
      expect(
        log
          .slice(log.indexOf(setDefault.sql), log.indexOf(setNotNull.sql))
          .filter(
            (l) =>
              / TRIGGER /.test(l) || l === "set-constraints" || l === update
          )
      ).toEqual([
        "ALTER TABLE app.t DISABLE TRIGGER audit",
        "ALTER TABLE app.t DISABLE TRIGGER num_t",
        update,
        "set-constraints",
        "ALTER TABLE app.t ENABLE ALWAYS TRIGGER audit",
        "ALTER TABLE app.t ENABLE ALWAYS TRIGGER num_t",
      ])
    })

    it("refuses an enabled trigger the plan did not show and fills nothing", async () => {
      const { db, log } = fakeDb({
        liveTriggers: [AUDIT, { ...AUDIT, name: "extra", enabled: "O" }],
      })
      const outcome = await executePlan(db, target, withFill(), options)
      expect(outcome).toMatchObject({
        status: "refused",
        diagnostics: [
          {
            code: "apply.backfill-triggers-changed",
            params: {
              step: "s2",
              table: "app.t",
              reason: "unshown",
              triggers: "extra",
            },
          },
        ],
      })
      expect(filled(log)).toBeUndefined()
      expect(log.some((l) => /DISABLE TRIGGER/.test(l))).toBe(false)
      expect(log.at(-1)).toBe("ROLLBACK")
    })

    // Згода власника — на показаний обсяг
    it("refuses more rows than the plan showed on a step with permission", async () => {
      const allowed = { ...options, allow: ["s2"] }
      const more = fakeDb({ liveTriggers: [AUDIT], filled: 3 })
      expect(
        await executePlan(
          more.db,
          target,
          withFill({ permission: true }),
          allowed
        )
      ).toMatchObject({
        status: "refused",
        diagnostics: [
          {
            code: "apply.backfill-rows-changed",
            params: {
              step: "s2",
              table: "app.t",
              column: "d",
              planned: 2,
              rows: 3,
            },
          },
        ],
      })
      expect(more.log).not.toContain(setNotNull.sql)
      expect(more.log.at(-1)).toBe("ROLLBACK")
      // Без дозволу кількість не обмежена: таблиця виду, дані платформи
      const free = fakeDb({ liveTriggers: [AUDIT], filled: 3 })
      expect(
        await executePlan(free.db, target, withFill(), options)
      ).toMatchObject({ status: "committed" })
      // Менше рядків — не зміна згоди
      const fewer = fakeDb({ liveTriggers: [AUDIT], filled: 1 })
      expect(
        await executePlan(
          fewer.db,
          target,
          withFill({ permission: true }),
          allowed
        )
      ).toMatchObject({ status: "committed" })
    })

    it("names the backfill step when its UPDATE or the deferred check fails", async () => {
      const denied = fakeDb({
        liveTriggers: [AUDIT],
        fail: (label) =>
          label.startsWith("backfill ")
            ? new ApplyDbError("permission denied", "42501")
            : undefined,
      })
      expect(
        await executePlan(denied.db, target, withFill(), options)
      ).toMatchObject({
        status: "failed",
        diagnostics: [
          {
            code: "apply.step-failed",
            params: { step: "s2", sqlstate: "42501" },
          },
        ],
      })
      const deferred = fakeDb({
        liveTriggers: [AUDIT],
        fail: (label) =>
          label === "set-constraints"
            ? new ApplyDbError("violates", "23503")
            : undefined,
      })
      expect(
        await executePlan(deferred.db, target, withFill(), options)
      ).toMatchObject({
        status: "failed",
        diagnostics: [
          {
            code: "apply.deferred-constraint-failed",
            params: { after: "backfill", sqlstate: "23503" },
          },
        ],
      })
    })

    it("refuses the fill in replica mode", async () => {
      const { db, log } = fakeDb({ replicationRole: "replica" })
      expect(await executePlan(db, target, withFill(), options)).toMatchObject({
        status: "refused",
        diagnostics: [{ code: "apply.replication-role" }],
      })
      expect(filled(log)).toBeUndefined()
    })

    it("rejects a backfill step whose SQL is not the fill of its facts", async () => {
      const { db } = fakeDb()
      const tampered = {
        ...withFill(),
        steps: [
          setDefault,
          { ...fill(), sql: 'UPDATE app.t SET "d" = DEFAULT' },
          setNotNull,
        ],
      }
      await expect(executePlan(db, target, tampered, options)).rejects.toThrow(
        /backfill facts/
      )
      const unlabelled = {
        ...withFill(),
        steps: [
          setDefault,
          { ...fill(), origin: "engine" as const },
          setNotNull,
        ],
      }
      await expect(
        executePlan(db, target, unlabelled, options)
      ).rejects.toThrow(/backfill facts/)
    })

    it("reports the filled rows in the rehearsal evidence under the step id", async () => {
      const fake = clocked({ liveTriggers: [AUDIT] })
      const outcome = await executePlan(fake.db, target, withFill(), {
        ...withMode("rehearse"),
        clock: fake.clock,
      })
      if (outcome.status !== "rolledBack")
        throw new Error(`not rolled back: ${outcome.status}`)
      expect(outcome.evidence.backfills).toEqual([
        { step: "s2", schema: "app", table: "t", column: "d", rows: 2 },
      ])
      expect(
        outcome.evidence.durations.steps.find((s) => s.id === "s2")?.phase
      ).toBe("engine")
    })

    // Правило, яке тримає `CHECK`, судять до кроку; яке тримає тригер — після
    // нього: тригер наявних рядків не бачить
    describe("the check of a folder rule", () => {
      const withRule = (when: "before" | "after"): ExecutablePlan => ({
        ...plan,
        desiredFingerprint: TARGET,
        steps: [
          {
            ...setNotNull,
            id: "s1",
            folders: [
              {
                when,
                check: {
                  table: T,
                  column: "parent_id",
                  key: "id",
                  count: "itemParent",
                  owner: { table: T, key: "id", folder: "is_folder" },
                },
              },
            ],
          },
        ],
      })

      it.each([
        ["before", false],
        ["after", true],
      ] as const)(
        "%s the step refuses the rows that break it",
        async (when, ran) => {
          const { db, log, seen } = fakeDb({ folderKeys: ["k1", "k2"] })
          expect(
            await executePlan(db, target, withRule(when), options)
          ).toMatchObject({
            status: "failed",
            diagnostics: [
              {
                code: "apply.folder-violation",
                params: {
                  step: "s1",
                  table: "app.t",
                  column: "parent_id",
                  rows: 2,
                  keys: "k1, k2",
                  detail: "itemParent",
                },
              },
            ],
          })
          expect(log.includes(setNotNull.sql)).toBe(ran)
          expect(seen.folders).toEqual([{ ...PREAMBLE, row_security: "off" }])
        }
      )

      it.each(["before", "after"] as const)(
        "%s the step lets a clean table through",
        async (when) => {
          const { db, log } = fakeDb()
          expect(
            await executePlan(db, target, withRule(when), options)
          ).toMatchObject({ status: "committed" })
          expect(log.indexOf("folders") < log.indexOf(setNotNull.sql)).toBe(
            when === "before"
          )
        }
      )
    })

    // `NULL`, що з'явилися після плану, — керована відмова до кроку
    describe("the check before SET NOT NULL without a fill", () => {
      const checked: ExecutablePlan = {
        ...plan,
        desiredFingerprint: TARGET,
        steps: [
          {
            ...setNotNull,
            id: "s1",
            notNull: [{ table: T, column: "d", count: "nulls" }],
          },
        ],
      }

      it("refuses NULL values before the step, counted with row security off", async () => {
        const { db, log, seen } = fakeDb({ nulls: 2 })
        expect(await executePlan(db, target, checked, options)).toMatchObject({
          status: "failed",
          diagnostics: [
            {
              code: "apply.not-null-violation",
              params: { step: "s1", table: "app.t", column: "d", rows: 2 },
            },
          ],
        })
        expect(log).not.toContain(setNotNull.sql)
        const count = log.find((l) => l.startsWith("nulls "))!
        // Сам datum, а не поля: `ROW(NULL, NULL) IS NULL` для композитного
        // типу істинне, хоча `SET NOT NULL` такий рядок пропускає
        expect(count).toBe("nulls app.t WHERE d IS NOT DISTINCT FROM NULL")
        expect(seen[count]).toEqual([{ ...PREAMBLE, row_security: "off" }])
      })

      // #159: `ADD COLUMN … NOT NULL` без значення й генерована колонка —
      // рядки, що з'явилися після плану, ловить той самий сторож
      it.each([
        {
          check: { count: "rows" as const },
          label: "nulls app.t",
          detail: "rows",
        },
        {
          check: { count: "expression" as const, expression: "lower(c)" },
          label: "nulls app.t WHERE (lower(c)) IS NOT DISTINCT FROM NULL",
          detail: "expression",
        },
      ])(
        "refuses rows before ADD COLUMN … NOT NULL ($detail)",
        async ({ check, label, detail }) => {
          const { db, log } = fakeDb({ nulls: 3 })
          const added: ExecutablePlan = {
            ...checked,
            steps: [
              {
                ...setNotNull,
                id: "s1",
                notNull: [{ table: T, column: "d", ...check }],
              },
            ],
          }
          expect(await executePlan(db, target, added, options)).toMatchObject({
            status: "failed",
            diagnostics: [
              {
                code: "apply.not-null-violation",
                params: { step: "s1", column: "d", rows: 3, detail },
              },
            ],
          })
          expect(log).toContain(label)
          expect(log).not.toContain(setNotNull.sql)
        }
      )

      it("runs the step when the column has no NULL", async () => {
        const { db, log } = fakeDb()
        expect(await executePlan(db, target, checked, options)).toMatchObject({
          status: "committed",
        })
        const count = log.findIndex((l) => l.startsWith("nulls "))
        expect(count).toBeGreaterThan(-1)
        expect(log.indexOf(setNotNull.sql)).toBeGreaterThan(count)
      })

      it("names the step when the count fails", async () => {
        const { db } = fakeDb({
          fail: (label) =>
            label.startsWith("nulls ")
              ? new ApplyDbError("permission denied", "42501")
              : undefined,
        })
        expect(await executePlan(db, target, checked, options)).toMatchObject({
          status: "failed",
          diagnostics: [
            {
              code: "apply.step-failed",
              params: { step: "s1", sqlstate: "42501" },
            },
          ],
        })
      })
    })
  })

  describe("carrier steps", () => {
    const intent = step("s1", "ALTER TABLE app.t RENAME TO t2", {
      origin: "intent",
    })
    const engineSteps = plan.steps.map((s, i) => ({ ...s, id: `s${i + 2}` }))
    const n = engineSteps.length + 2
    const carriers = step(`s${n}`, "UPDATE app.c AS d SET x = NULL", {
      origin: "carriers",
      class: "dataStep",
      lockClass: "shareRowExclusive",
    })
    const withCarriers: ExecutablePlan = {
      ...plan,
      steps: [intent, ...engineSteps, carriers],
    }

    // Колонку-копію створює двигун, тож крок копій — після нього;
    // блоки вибираються за походженням, а не за позицією.
    // Налаштування — лише `row_security = off`: закріплений
    // `search_path` зламав би тіло тригера, що називає об'єкти без схеми
    it("runs carrier steps with row security off only, after the engine", async () => {
      const fake = clocked()
      const outcome = await executePlan(fake.db, target, withCarriers, {
        ...withMode("rehearse"),
        clock: fake.clock,
      })
      if (outcome.status !== "rolledBack")
        throw new Error(`not rolled back: ${outcome.status}`)
      const order = [intent, ...engineSteps, carriers].map((s) =>
        fake.log.indexOf(s.sql)
      )
      expect(order.every((i) => i >= 0)).toBe(true)
      expect(order).toEqual([...order].sort((a, b) => a - b))
      expect(fake.seen[carriers.sql]).toEqual([
        { ...SESSION, row_security: "off" },
      ])
      // Після фази — знову налаштування транзакції
      expect(fake.seen["set-constraints"]).toEqual([SESSION])
      // Перевірка режиму реплікації й налаштування — час фази `carriers`
      expect(
        outcome.evidence.durations.steps
          .filter((s) => s.phase === "carriers")
          .map((s) => s.id)
      ).toEqual([
        "carriers-1",
        "carriers-2",
        "carriers-3",
        carriers.id,
        "carriers-4",
      ])
      expect(fake.log.lastIndexOf("replication-role")).toBeGreaterThan(
        fake.log.indexOf(engineSteps.at(-1)!.sql)
      )
    })

    it("refuses carrier steps in replica mode", async () => {
      const { db, log } = fakeDb({ replicationRole: "replica" })
      const outcome = await executePlan(db, target, withCarriers, options)
      expect(outcome).toMatchObject({
        status: "refused",
        attempts: 1,
        diagnostics: [
          { code: "apply.replication-role", params: { value: "replica" } },
        ],
      })
      expect(log).not.toContain(carriers.sql)
    })

    // Спека промоції §7.2: на час блоку вимкнено лише призначення номера — на
    // кожній таблиці кроків, один раз; режим повертається той, що був, і лише
    // після `SET CONSTRAINTS`
    it("disables the number assignment for the block and restores its mode after SET CONSTRAINTS", async () => {
      const table = (name: string) => ({ schema: "app", name })
      const steps = [
        { ...carriers, lockedTables: [table("c"), table("src")] },
        step(`s${n + 1}`, "UPDATE app.d AS d SET y = NULL", {
          origin: "carriers",
          class: "dataStep",
          lockClass: "shareRowExclusive",
          lockedTables: [table("d"), table("c")],
        }),
      ]
      const { db, log, params } = fakeDb({
        numberAssign: [
          { schema: "app", table: "c", name: "num_c", enabled: "A" },
          { schema: "app", table: "d", name: "num_d", enabled: "O" },
          { schema: "app", table: "other", name: "num_o", enabled: "O" },
        ],
      })
      const outcome = await executePlan(
        db,
        target,
        { ...withCarriers, steps: [intent, ...engineSteps, ...steps] },
        options
      )
      expect(outcome).toMatchObject({ status: "committed" })
      const from = log.indexOf(engineSteps.at(-1)!.sql) + 1
      expect(
        log
          .slice(from)
          .filter(
            (l) =>
              / TRIGGER /.test(l) ||
              l === "set-constraints" ||
              steps.some((s) => s.sql === l)
          )
      ).toEqual([
        "ALTER TABLE app.c DISABLE TRIGGER num_c",
        "ALTER TABLE app.d DISABLE TRIGGER num_d",
        ...steps.map((s) => s.sql),
        "set-constraints",
        "ALTER TABLE app.c ENABLE ALWAYS TRIGGER num_c",
        "ALTER TABLE app.d ENABLE TRIGGER num_d",
        // Відкладене всього плану (фаза 13)
        "set-constraints",
      ])
      expect(params["number-assign"]!.slice(0, 2)).toEqual([
        "simetra",
        "number_assign",
      ])
    })

    // Тригер носіїв перевиводить ту саму копію, а `contentChangeCondition`
    // придушує механіку й підписки: без нумерації вимикати нічого не треба
    it("disables no triggers for carrier steps without a numbered table", async () => {
      const { db, log } = fakeDb()
      const outcome = await executePlan(db, target, withCarriers, options)
      expect(outcome).toMatchObject({ status: "committed" })
      expect(log.some((l) => /DISABLE TRIGGER/i.test(l))).toBe(false)
    })
  })

  describe("group steps", () => {
    const group = (sql: string, over: Partial<PlanStep> = {}) =>
      step("", sql, { origin: "group", ...over })
    const steps = [
      group("CREATE TEMP TABLE fill_1 AS SELECT 1", {
        data: "compute",
        class: "dataStep",
      }),
      group("ALTER TABLE app.old RENAME TO new"),
      group("UPDATE app.new AS t SET a = d.v1", {
        data: "write",
        class: "dataStep",
      }),
      ...plan.steps,
    ].map((s, i) => ({ ...s, id: `s${i + 1}` }))
    /** Журнал називає обчислення міткою, решту — її SQL. */
    const labels = ["compute fill_1", ...steps.slice(1).map((s) => s.sql)]
    const withGroup: ExecutablePlan = {
      ...plan,
      steps,
      group: { tables: [] },
      groupRows: { checks: [], info: [], byRow: [] },
      plpgsqlCheck: "transient",
    }

    // Обчислення — під закріпленими налаштуваннями, запис — лише з обходом
    // політик, решта — під налаштуваннями транзакції (спека промоції §7.2)
    it("runs the group before the engine, each step under its own settings, in its own phase", async () => {
      const fake = clocked()
      const outcome = await executePlan(fake.db, target, withGroup, {
        ...withMode("rehearse"),
        clock: fake.clock,
      })
      if (outcome.status !== "rolledBack")
        throw new Error(`not rolled back: ${outcome.status}`)
      const order = labels.map((s) => fake.log.indexOf(s))
      expect(order).not.toContain(-1)
      expect(order).toEqual([...order].sort((a, b) => a - b))
      expect(fake.seen[labels[0]!]).toEqual([
        {
          ...SESSION,
          ...Object.fromEntries(DATA_SETTINGS.map((s) => [s.name, s.value])),
        },
      ])
      expect(fake.seen[labels[1]!]).toEqual([SESSION])
      expect(fake.seen[labels[2]!]).toEqual([
        { ...SESSION, row_security: "off" },
      ])
      expect(
        outcome.evidence.durations.steps
          .filter((s) => s.phase === "group")
          .map((s) => s.id)
      ).toEqual(expect.arrayContaining(["s1", "s2", "s3"]))
    })

    it("refuses to write in replica mode", async () => {
      const { db, log } = fakeDb({ replicationRole: "replica" })
      expect(
        await executePlan(db, target, withGroup, {
          ...options,
          mode: "apply",
          report: groupReport(),
        })
      ).toMatchObject({
        status: "refused",
        diagnostics: [{ code: "apply.replication-role" }],
      })
      expect(log).not.toContain(labels[0])
    })

    it("is a broken pipeline without plpgsql_check", async () => {
      const { db, log } = fakeDb()
      await expect(
        executePlan(
          db,
          target,
          { ...withGroup, plpgsqlCheck: "unavailable" },
          { ...options, mode: "apply", report: groupReport() }
        )
      ).rejects.toThrow(/plpgsql_check/)
      expect(log).toEqual([])
    })

    describe("row checks", () => {
      const MARK = "value-of-a-row"
      const check = (
        over: Pick<RowCheck, "kind" | "columns" | "sql"> & Partial<RowCheck>
      ): RowCheck => ({
        table: { schema: "app", name: "old" },
        data: "compute",
        rest: null,
        ...over,
      })
      const LOSS = check({ kind: "loss", columns: ["a"], sql: "LOSS" })
      const EMPTY = check({
        kind: "empty",
        columns: ["a"],
        sql: "EMPTY",
        data: "write",
      })
      const INFO: InfoCheck = {
        kind: "changed",
        table: { schema: "app", name: "old" },
        columns: ["a"],
        sql: "INFO",
        rest: "INFO",
      }
      const move: GroupMove = {
        tables: [
          {
            id: RECORD.objectId,
            schema: "app",
            from: "old",
            to: "new",
            primaryKey: { from: "old_pkey", to: "new_pkey" },
            key: ["id"],
            kept: [{ from: "id", to: "ref" }],
            deferred: [],
            computed: [{ column: "a", type: "integer", expression: "x" }],
            joins: [],
          },
        ],
      }
      const judged: ExecutablePlan = {
        ...withGroup,
        group: move,
        groupRows: { checks: [LOSS, EMPTY], info: [INFO], byRow: ["BY ROW"] },
      }
      const counted = (rows: number): RehearsalReport =>
        groupReport({ rows: [{ schema: "app", table: "old", rows }] })
      const LOST: RowCount = {
        kind: "loss",
        schema: "app",
        table: "old",
        columns: ["a"],
        rows: 2,
      }
      const applying = (
        report: RehearsalReport | undefined,
        allow: string[] = []
      ): ExecuteOptions => ({
        ...options,
        mode: "apply",
        allow,
        ...(report === undefined ? {} : { report }),
      })
      /** Рядки, які назвала кожна перевірка; решта відповідей — «усе гаразд». */
      const answers =
        (
          found: {
            loss?: number
            empty?: number
            info?: number
            keys?: object
          } = {}
        ) =>
        (sql: string): Record<string, unknown>[] | undefined => {
          const total = sql.includes("(LOSS)")
            ? (found.loss ?? 0)
            : sql.includes("(EMPTY)")
              ? (found.empty ?? 0)
              : sql.includes("(INFO)")
                ? (found.info ?? 0)
                : undefined
          if (total !== undefined)
            return sql.includes(" ORDER BY s.key LIMIT ")
              ? total === 0
                ? []
                : [{ key: { id: MARK }, was: { a: MARK }, total }]
              : [{ total }]
          if (sql.includes(" AS lost, "))
            return [{ was: 3, now: 3, lost: 0, added: 0, ...found.keys }]
          if (sql.includes("IS DISTINCT FROM k.o1")) return [{ c0: 0 }]
          if (sql.startsWith("SELECT pg_catalog.count(*) AS rows FROM"))
            return [{ rows: "3" }]
          return undefined
        }
      const fellOn =
        (at: string, error: ApplyDbError): Script["fail"] =>
        (label) =>
          label === at ? error : undefined
      const unfit = new ApplyDbError(
        `invalid input syntax for type integer: "${MARK}"`,
        "22P02"
      )

      it("applies only with a valid report, and the report names the consent", async () => {
        const lost = { ...counted(3), losses: [LOST] }
        const refusal = async (o: ExecuteOptions) => {
          const { db, log } = fakeDb({ answer: answers() })
          const outcome = await executePlan(db, target, judged, o)
          expect(log).toEqual([])
          return outcome.diagnostics.map((d) => [d.code, d.params])
        }
        const stale = (reason: string) => [
          ["apply.rehearsal-stale", { reason }],
        ]
        expect(await refusal(applying(undefined, ["loss:app.old.a"]))).toEqual([
          ["apply.rehearsal-required", {}],
        ])
        expect(
          await refusal(
            applying({ ...counted(3), planHash: "f".repeat(64) }, [
              "loss:app.old.a",
            ])
          )
        ).toEqual(stale("plan"))
        expect(await refusal(applying(groupReport()))).toEqual(stale("tables"))
        expect(await refusal(applying(lost))).toEqual([
          ["apply.permission-required", { items: "loss:app.old.a" }],
        ])
        expect(await refusal(applying(counted(3), ["loss:app.old.a"]))).toEqual(
          [["apply.permission-unknown", { items: "loss:app.old.a" }]]
        )
      })

      it("is a broken pipeline without the checks", async () => {
        const { db, log } = fakeDb()
        await expect(
          executePlan(
            db,
            target,
            { ...judged, groupRows: null },
            applying(counted(3))
          )
        ).rejects.toThrow(/row checks/)
        expect(log).toEqual([])
      })

      it("applies an accepted loss whatever its count, reading counts only", async () => {
        const { db, log } = fakeDb({ answer: answers({ loss: 9 }) })
        const outcome = await executePlan(
          db,
          target,
          judged,
          applying({ ...counted(3), losses: [LOST] }, ["loss:app.old.a"])
        )
        expect(outcome).toMatchObject({
          status: "committed",
          diagnostics: [],
          losses: [{ ...LOST, rows: 9 }],
        })
        expect(log.filter((l) => /(LOSS|EMPTY|INFO)/.test(l))).toEqual([
          "SELECT pg_catalog.count(*) AS total FROM (LOSS) AS s",
          "SELECT pg_catalog.count(*) AS total FROM (EMPTY) AS s",
        ])
        // Після обчислення, до першої зміни таблиць групи
        const at = (l: string) => log.findIndex((x) => x.includes(l))
        expect(at("(LOSS)")).toBeGreaterThan(at(labels[0]!))
        expect(at("(EMPTY)")).toBeLessThan(at(labels[1]!))
      })

      it.each([
        ["a loss nobody accepted", { loss: 1 }, "loss app.old (a): 1"],
        ["a new defect", { empty: 1 }, "empty app.old (a): 1"],
      ])("stops the apply on %s", async (_, found, items) => {
        const { db, log } = fakeDb({ answer: answers(found) })
        const outcome = await executePlan(
          db,
          target,
          judged,
          applying(counted(3))
        )
        expect(outcome).toMatchObject({
          status: "refused",
          diagnostics: [{ code: "apply.promotion-rows", params: { items } }],
        })
        expect(outcome).not.toHaveProperty("rows")
        expect(log).not.toContain(labels[1])
        expect(log.at(-1)).toBe("ROLLBACK")
      })

      // Таблиця лишила назву, а реквізити голі: кроків групи план не має
      describe("without a single step of the group", () => {
        const still: ExecutablePlan = {
          ...judged,
          steps: plan.steps,
          group: {
            tables: [{ ...move.tables[0]!, to: "old", computed: [] }],
          },
        }

        it.each([
          ["rehearse", withMode("rehearse")],
          ["apply", applying(counted(3))],
        ] as const)("refuses a defect on %s", async (_, o) => {
          const { db, log } = fakeDb({ answer: answers({ empty: 1 }) })
          const outcome = await executePlan(db, target, still, o)
          expect(outcome).toMatchObject({
            status: "refused",
            diagnostics: [
              {
                code: "apply.promotion-rows",
                params: { items: "empty app.old (a): 1" },
              },
            ],
          })
          expect(log).not.toContain(plan.steps[0]!.sql)
        })

        it("names an empty table as not checked and returns the losses of an apply", async () => {
          const empty = fakeDb({
            answer: (sql) =>
              sql.startsWith("SELECT pg_catalog.count(*) AS rows FROM")
                ? [{ rows: "0" }]
                : answers()(sql),
          })
          expect(
            await executePlan(empty.db, target, still, withMode("rehearse"))
          ).toMatchObject({
            status: "rolledBack",
            rows: {
              notChecked: [{ schema: "app", table: "old" }],
              findings: [],
            },
            evidence: {
              rows: [{ schema: "app", table: "old", rows: 0 }],
              preservation: [{ schema: "app", table: "old" }],
            },
          })
          const { db } = fakeDb({ answer: answers() })
          expect(
            await executePlan(db, target, still, applying(counted(3)))
          ).toMatchObject({ status: "committed", losses: [] })
          expect(
            await executePlan(db, target, still, applying(undefined))
          ).toMatchObject({
            attempts: 0,
            diagnostics: [{ code: "apply.rehearsal-required" }],
          })
        })
      })

      it("names the table and the code when the values fail on apply, never the value", async () => {
        const { db, log } = fakeDb({
          answer: answers(),
          fail: fellOn(labels[0]!, unfit),
        })
        const outcome = await executePlan(
          db,
          target,
          judged,
          applying(counted(3))
        )
        expect(outcome.diagnostics).toMatchObject([
          {
            code: "apply.promotion-rows",
            params: { items: "unfit app.old (SQLSTATE 22P02)" },
          },
        ])
        expect(log).not.toContain("BY ROW")
        expect(JSON.stringify(outcome)).not.toContain(MARK)
      })

      it("rehearses row by row when the values fail, and never goes on", async () => {
        for (const empty of [1, 0]) {
          const { db, log } = fakeDb({
            answer: answers({ empty }),
            fail: fellOn(labels[0]!, unfit),
          })
          const outcome = await executePlan(
            db,
            target,
            judged,
            withMode("rehearse")
          )
          expect(log).toContain("BY ROW")
          expect(log).not.toContain(labels[1])
          expect(outcome.diagnostics.map((d) => d.code)).toEqual([
            empty === 1 ? "apply.promotion-rows" : "apply.step-failed",
          ])
          expect(JSON.stringify(outcome.diagnostics)).not.toContain(MARK)
          if (empty === 1)
            expect(outcome).toMatchObject({
              rows: {
                notChecked: [],
                findings: [
                  {
                    kind: "empty",
                    rows: 1,
                    examples: [{ key: { id: MARK }, was: { a: MARK } }],
                  },
                ],
              },
            })
        }
      })

      it("does not take a failure of the database for a defect of a row", async () => {
        const { db, log } = fakeDb({
          answer: answers(),
          fail: fellOn(labels[0]!, new ApplyDbError("timeout", "57014")),
        })
        const outcome = await executePlan(
          db,
          target,
          judged,
          withMode("rehearse")
        )
        expect(outcome.diagnostics).toMatchObject([
          {
            code: "apply.step-failed",
            params: { step: "s1", sqlstate: "57014" },
          },
        ])
        expect(log).not.toContain("BY ROW")
      })

      it("names the step when the row-by-row values fail too", async () => {
        const { db } = fakeDb({
          answer: answers(),
          fail: (label) =>
            label === labels[0]
              ? unfit
              : label === "BY ROW"
                ? new ApplyDbError(MARK, "XX000")
                : undefined,
        })
        const outcome = await executePlan(
          db,
          target,
          judged,
          withMode("rehearse")
        )
        expect(outcome.diagnostics).toMatchObject([
          {
            code: "apply.step-failed",
            params: { step: "s1", sqlstate: "XX000" },
          },
        ])
        expect(JSON.stringify(outcome)).not.toContain(MARK)
      })

      // Вид, якого немає серед втрат, спинив би репетицію, а його час —
      // завищив би зупинку й тайм-аут застосування
      it("rehearses on with the information rows, outside the consent, the evidence and the time", async () => {
        const steps = async (info: number) => {
          const fake = clocked({ answer: answers({ info }) })
          const outcome = await executePlan(fake.db, target, judged, {
            ...withMode("rehearse"),
            clock: fake.clock,
          })
          if (outcome.status !== "rolledBack") throw new Error(outcome.status)
          expect(outcome.diagnostics).toEqual([])
          expect(outcome.evidence.losses).toEqual([])
          expect(outcome.rows).toMatchObject({
            findings: [],
            info:
              info === 0
                ? []
                : [
                    {
                      kind: "changed",
                      schema: "app",
                      table: "old",
                      columns: ["a"],
                      rows: info,
                      examples: [{ key: { id: MARK }, was: { a: MARK } }],
                    },
                  ],
          })
          expect(fake.log.some((l) => l.includes("(INFO)"))).toBe(true)
          return outcome.evidence.durations.steps.filter(
            (s) => s.phase === "rows"
          ).length
        }
        const bare = clocked({ answer: answers() })
        const without = await executePlan(
          bare.db,
          target,
          { ...judged, groupRows: { ...judged.groupRows!, info: [] } },
          { ...withMode("rehearse"), clock: bare.clock }
        )
        if (without.status !== "rolledBack") throw new Error(without.status)
        const measured = without.evidence.durations.steps.filter(
          (s) => s.phase === "rows"
        ).length
        expect(await steps(0)).toBe(measured)
        expect(await steps(4)).toBe(measured)
      })

      it("says an information query failed and rehearses on, and shows the rest next to a defect", async () => {
        const failing = fakeDb({
          answer: answers(),
          fail: (label) =>
            label.includes("(INFO)")
              ? new ApplyDbError(MARK, "42883")
              : undefined,
        })
        const outcome = await executePlan(
          failing.db,
          target,
          judged,
          withMode("rehearse")
        )
        expect(outcome).toMatchObject({
          status: "rolledBack",
          rows: { info: [{ rows: { failed: "42883" }, examples: [] }] },
        })
        const back = failing.log.indexOf("ROLLBACK TO SAVEPOINT simetra_info")
        expect(back).toBeGreaterThan(-1)
        expect(failing.log[back + 1]).toBe("RELEASE SAVEPOINT simetra_info")
        expect(JSON.stringify(outcome)).not.toContain(MARK)

        const defect = fakeDb({ answer: answers({ empty: 1, info: 2 }) })
        expect(
          await executePlan(defect.db, target, judged, withMode("rehearse"))
        ).toMatchObject({
          status: "refused",
          diagnostics: [{ params: { items: "empty app.old (a): 1" } }],
          rows: { findings: [{ kind: "empty" }], info: [{ rows: 2 }] },
        })
      })

      it("keeps the rows of a rehearsal out of its evidence", async () => {
        const { db } = fakeDb({ answer: answers({ loss: 1 }) })
        const outcome = await executePlan(
          db,
          target,
          judged,
          withMode("rehearse")
        )
        if (outcome.status !== "rolledBack")
          throw new Error(JSON.stringify(outcome))
        expect(JSON.stringify(outcome.rows)).toContain(MARK)
        const report = rehearsalReport(PLAN_HASH, outcome.evidence)
        expect(JSON.stringify(report)).not.toContain(MARK)
        expect(report).toMatchObject({
          losses: [{ ...LOST, rows: 1 }],
          rows: [{ schema: "app", table: "old", rows: 3 }],
          preservation: [{ schema: "app", table: "old", rows: 3 }],
        })
      })

      it("names a check that fails on the rows without the text of the database", async () => {
        const { db } = fakeDb({
          answer: answers(),
          fail: (label) => (label.includes("(LOSS)") ? unfit : undefined),
        })
        const outcome = await executePlan(
          db,
          target,
          judged,
          withMode("rehearse")
        )
        expect(outcome.diagnostics).toMatchObject([
          {
            code: "apply.promotion-check-failed",
            params: {
              kind: "loss",
              table: "app.old",
              columns: "a",
              sqlstate: "22P02",
            },
          },
        ])
        expect(JSON.stringify(outcome)).not.toContain(MARK)
      })

      // Тригер застосунку цитує рядок у власному `RAISE`; назва таблиці з
      // `42P01` людині потрібна
      it.each([
        ["P0001", false],
        ["23514", false],
        ["42P01", true],
      ])(
        "shows the text of SQLSTATE %s in a group plan: %s",
        async (sqlstate, shown) => {
          const { db } = fakeDb({
            answer: answers(),
            fail: fellOn(plan.steps[0]!.sql, new ApplyDbError(MARK, sqlstate)),
          })
          const outcome = await executePlan(
            db,
            target,
            judged,
            withMode("rehearse")
          )
          expect(outcome.diagnostics[0]).toMatchObject({
            code: "apply.step-failed",
            params: { sqlstate },
          })
          expect(JSON.stringify(outcome).includes(MARK)).toBe(shown)
        }
      )

      // Кожен бік окремо: рівна кількість не бачить рядка, підміненого іншим
      it.each([{ lost: 1 }, { added: 1 }, { now: 4 }])(
        "stops when the keys differ after the steps: %o",
        async (keys) => {
          const { db, log } = fakeDb({ answer: answers({ keys }) })
          const outcome = await executePlan(
            db,
            target,
            judged,
            applying(counted(3))
          )
          expect(outcome.diagnostics).toMatchObject([
            { code: "apply.preservation-failed", params: { table: "app.new" } },
          ])
          expect(log).not.toContain("ledger")
        }
      )
    })
  })

  describe("numbering steps", () => {
    const engineSteps = plan.steps
    const n = engineSteps.length + 1
    const registry = step(
      `s${n}`,
      "INSERT INTO simetra.numbers (object) SELECT t.id FROM app.d AS t",
      { origin: "numbering", class: "dataStep", lockClass: "shareRowExclusive" }
    )
    const carriers = step(`s${n + 1}`, "UPDATE app.c AS d SET x = NULL", {
      origin: "carriers",
    })
    const withNumbering: ExecutablePlan = {
      ...plan,
      steps: [...engineSteps, registry, carriers],
    }

    // Реєстр наповнюється після DDL і до копій: вибірка під `FORCE ROW LEVEL
    // SECURITY` без `row_security = off` мовчки пропустила б рядки, яких не
    // пропускають політики, — той самий раннер, що й у кроків копій і засіву
    it("runs numbering steps with row security off after the engine and before the carriers, in their own phase", async () => {
      const fake = clocked()
      const outcome = await executePlan(fake.db, target, withNumbering, {
        ...withMode("rehearse"),
        clock: fake.clock,
      })
      if (outcome.status !== "rolledBack")
        throw new Error(`not rolled back: ${outcome.status}`)
      const order = [...engineSteps, registry, carriers].map((s) =>
        fake.log.indexOf(s.sql)
      )
      expect(order.every((i) => i >= 0)).toBe(true)
      expect(order).toEqual([...order].sort((a, b) => a - b))
      expect(fake.seen[registry.sql]).toEqual([
        { ...SESSION, row_security: "off" },
      ])
      expect(
        outcome.evidence.durations.steps
          .filter((s) => s.phase === "numbering")
          .map((s) => s.id)
      ).toContain(registry.id)
    })

    it("refuses numbering steps in replica mode", async () => {
      const { db, log } = fakeDb({ replicationRole: "replica" })
      const outcome = await executePlan(db, target, withNumbering, options)
      expect(outcome).toMatchObject({
        status: "refused",
        diagnostics: [
          { code: "apply.replication-role", params: { value: "replica" } },
        ],
      })
      expect(log).not.toContain(registry.sql)
    })
  })

  describe("seed steps", () => {
    const engineSteps = plan.steps
    const n = engineSteps.length + 1
    const seed = step(
      `s${n}`,
      "INSERT INTO app.languages (id) VALUES (pg_catalog.gen_random_uuid()) ON CONFLICT (predefined_name) WHERE predefined_name IS NOT NULL DO NOTHING",
      { origin: "seeds", class: "dataStep", lockClass: "shareRowExclusive" }
    )
    const withSeeds: ExecutablePlan = {
      ...plan,
      steps: [...engineSteps, seed],
    }

    // Засів (Р-B2-7) — після DDL, з тригерами рядка й без мовчазного
    // пропуску рядка політиками: той самий раннер, що й у кроків копій
    it("runs seed steps with row security off after the engine, in their own phase", async () => {
      const fake = clocked()
      const outcome = await executePlan(fake.db, target, withSeeds, {
        ...withMode("rehearse"),
        clock: fake.clock,
      })
      if (outcome.status !== "rolledBack")
        throw new Error(`not rolled back: ${outcome.status}`)
      const order = [...engineSteps, seed].map((s) => fake.log.indexOf(s.sql))
      expect(order.every((i) => i >= 0)).toBe(true)
      expect(order).toEqual([...order].sort((a, b) => a - b))
      expect(fake.seen[seed.sql]).toEqual([{ ...SESSION, row_security: "off" }])
      expect(fake.seen["set-constraints"]).toEqual([SESSION])
      expect(
        outcome.evidence.durations.steps
          .filter((s) => s.phase === "seeds")
          .map((s) => s.id)
      ).toContain(seed.id)
    })

    it("refuses seed steps in replica mode", async () => {
      const { db, log } = fakeDb({ replicationRole: "replica" })
      const outcome = await executePlan(db, target, withSeeds, options)
      expect(outcome).toMatchObject({
        status: "refused",
        diagnostics: [
          { code: "apply.replication-role", params: { value: "replica" } },
        ],
      })
      expect(log).not.toContain(seed.sql)
    })
  })

  // Фаза 12a (спека промоції §7.2, «Перевидання функцій»): умова
  // кроків, та сама транзакція після кроків і до стану (unit),
  // відмова з іменем функції
  describe("function re-issue (phase 12a)", () => {
    const definitions = REISSUED.map((f) => f.definition)

    it("re-issues every function of the set after the steps, in the same transaction, before the state", async () => {
      const { db, log, params } = fakeDb()
      expect(await executePlan(db, target, plan, options)).toMatchObject({
        status: "committed",
      })
      const set = log.indexOf("reissue-set")
      expect(set).toBeGreaterThan(-1)
      // Під власними налаштуваннями фази, одразу після звірки типових привілеїв
      expect(log.slice(set - 3, set + 5)).toEqual([
        "privileges",
        "get-settings",
        "set-settings",
        "reissue-set",
        ...definitions,
        "set-settings",
        "set-constraints",
      ])
      expect(params["reissue-set"]).toEqual([plan.scope.schemas])
      for (const s of plan.steps) expect(log.indexOf(s.sql)).toBeLessThan(set)
      expect(log.indexOf("marker")).toBeGreaterThan(set + 3)
      expect(log.filter((l) => l === "BEGIN")).toHaveLength(1)
      expect(log.at(-1)).toBe("COMMIT")
    })

    it("reads and re-issues under the allowed preamble pairs, not the plan's preamble", async () => {
      const { db, seen } = fakeDb()
      expect(await executePlan(db, target, plan, options)).toMatchObject({
        status: "committed",
      })
      // Преамбула плану — лише `search_path`: без власних пар фази валідатор
      // мови перевірив би тіла
      expect(plan.preamble).toEqual([
        { name: "search_path", value: "pg_catalog" },
      ])
      const pinned = {
        search_path: "pg_catalog",
        check_function_bodies: "off",
      }
      for (const label of ["reissue-set", ...definitions])
        expect(seen[label], label).toEqual([pinned])
    })

    it("re-issues nothing for a plan without steps", async () => {
      const { db, log } = fakeDb()
      // План без кроків відбитка не змінює: результат — той самий стан
      const outcome = await executePlan(
        db,
        target,
        { ...plan, steps: [], desiredFingerprint: TARGET },
        options
      )
      expect(outcome).toMatchObject({ status: "committed" })
      expect(log).not.toContain("reissue-set")
      for (const d of definitions) expect(log).not.toContain(d)
    })

    it("stops with the function's name when it cannot be re-issued", async () => {
      const { db, log } = fakeDb({
        fail: (label) =>
          label === REISSUED[1]!.definition
            ? new ApplyDbError("must be owner of function g", "42501")
            : undefined,
      })
      expect(await executePlan(db, target, plan, options)).toMatchObject({
        status: "failed",
        diagnostics: [
          {
            code: "apply.function-reissue-failed",
            params: {
              function: "simetra.g(integer)",
              sqlstate: "42501",
              error: "must be owner of function g",
            },
          },
        ],
      })
      expect(log).not.toContain("marker")
      expect(log.at(-1)).toBe("ROLLBACK")
    })

    // Функції, яких роль не може замінити: Postgres відповів би на їхній
    // текст 42501, тож фейк так і відповідає
    const SKIPPED: ReissueRow[] = [
      {
        name: "app.h()",
        definition:
          "CREATE OR REPLACE FUNCTION app.h()\n RETURNS integer\n LANGUAGE sql\nAS $function$select 2$function$\n",
        skip: "owner",
      },
      {
        name: "simetra.k()",
        definition:
          "CREATE OR REPLACE FUNCTION simetra.k()\n RETURNS integer\n LANGUAGE sql\nAS $function$select 3$function$\n",
        skip: "schema-create",
      },
    ]
    const withSkipped = () =>
      fakeDb({
        reissue: [REISSUED[0]!, SKIPPED[0]!, REISSUED[1]!, SKIPPED[1]!],
        fail: (label) =>
          SKIPPED.some((f) => f.definition === label)
            ? new ApplyDbError("must be owner of function", "42501")
            : undefined,
      })
    const skippedWarnings = (outcome: ExecuteOutcome) =>
      outcome.diagnostics.filter(
        (d) => d.code === "apply.function-reissue-skipped"
      )

    it.each([
      ["apply", "committed"],
      ["rehearse", "rolledBack"],
    ] as const)(
      "re-issues the rest and warns with the name and reason of each function the role cannot re-issue (%s)",
      async (mode, status) => {
        const { db, log } = withSkipped()
        const outcome = await executePlan(db, target, plan, withMode(mode))
        expect(outcome).toMatchObject({ status })
        expect(skippedWarnings(outcome)).toEqual([
          expect.objectContaining({
            code: "apply.function-reissue-skipped",
            severity: "warning",
            params: {
              count: 2,
              functions: "app.h() (owner), simetra.k() (schema-create)",
            },
          }),
        ])
        for (const d of definitions) expect(log).toContain(d)
        for (const f of SKIPPED) expect(log).not.toContain(f.definition)
      }
    )

    it("does not warn about skipped functions in a proof run", async () => {
      const { db, log } = withSkipped()
      const outcome = await executePlan(db, target, plan, withMode("proof"))
      expect(outcome).toMatchObject({ status: "committed" })
      expect(skippedWarnings(outcome)).toEqual([])
      for (const d of definitions) expect(log).toContain(d)
      for (const f of SKIPPED) expect(log).not.toContain(f.definition)
    })

    it("re-issues in a proof run as well", async () => {
      const { db, log } = fakeDb()
      await executePlan(db, target, plan, withMode("proof"))
      expect(log).toContain("reissue-set")
      for (const d of definitions) expect(log).toContain(d)
    })

    it("retries the whole attempt on a lock conflict while re-issuing and commits", async () => {
      const { db, log } = fakeDb({
        fail: (label, attempt) =>
          label === definitions[0] && attempt === 1
            ? new ApplyDbError(
                "canceling statement due to lock timeout",
                "55P03"
              )
            : undefined,
      })
      expect(await executePlan(db, target, plan, options)).toMatchObject({
        status: "committed",
      })
      expect(log.filter((l) => l === "BEGIN")).toHaveLength(2)
      expect(log.at(-1)).toBe("COMMIT")
    })

    it("records the phase in the rehearsal evidence and the report", async () => {
      const fake = clocked()
      const outcome = await executePlan(fake.db, target, plan, {
        ...withMode("rehearse"),
        clock: fake.clock,
      })
      if (outcome.status !== "rolledBack")
        throw new Error(`not rolled back: ${outcome.status}`)
      const report = rehearsalReport(PLAN_HASH, outcome.evidence)
      const phases = report.durations.phases.map((p) => p.phase)
      expect(
        phases.slice(
          phases.indexOf("privilegesRestore"),
          phases.indexOf("privilegesRestore") + 3
        )
      ).toEqual(["privilegesRestore", "reissue", "deferred"])
      expect(
        outcome.evidence.durations.steps
          .filter((s) => s.phase === "reissue")
          .map((s) => s.id)
      ).toEqual([
        "reissue-1",
        "reissue-2",
        "reissue-3",
        "reissue-4",
        "reissue-5",
        "reissue-6",
      ])
      expect(rehearsalReportSchema.safeParse(report).success).toBe(true)
    })
  })

  it("runs a preamble of the search path alone as it is", async () => {
    const { db, seen } = fakeDb()
    const outcome = await executePlan(db, target, plan, options)
    expect(outcome).toMatchObject({ status: "committed" })
    expect(seen["CREATE INDEX i ON app.u (id)"]).toEqual([
      { search_path: "pg_catalog", check_function_bodies: "on" },
    ])
  })

  it("validates the bodies under the revalidation settings before and after the steps", async () => {
    const { db, seen } = fakeDb()
    const outcome = await executePlan(
      db,
      target,
      {
        ...plan,
        preamble: [
          { name: "search_path", value: "pg_catalog" },
          { name: "check_function_bodies", value: "off" },
        ],
      },
      options
    )
    expect(outcome).toMatchObject({ status: "committed" })
    const revalidation = {
      search_path: plan.revalidationSearchPath,
      check_function_bodies: "on",
    }
    expect(seen.validators).toEqual([revalidation, revalidation])
    expect(seen.blind).toEqual([revalidation])
    expect(seen.fingerprint!.at(-1)).toEqual(SESSION)
  })

  it("refuses a function error the steps brought in, naming the function", async () => {
    const before = {
      oid: "100",
      signature: "app.old()",
      sqlstate: "42P01",
      message: 'relation "gone" does not exist',
    }
    const broken = {
      oid: "200",
      signature: "app.fa()",
      sqlstate: "42703",
      message: 'column "a" does not exist',
    }
    const { db, log } = fakeDb({
      validators: (call) =>
        call === 0
          ? { total: 1, errors: [before] }
          : { total: 2, errors: [{ ...before, oid: "101" }, broken] },
    })
    const outcome = await executePlan(db, target, plan, options)
    expect(outcome).toMatchObject({
      status: "failed",
      attempts: 1,
      diagnostics: [
        {
          code: "apply.function-check-failed",
          severity: "error",
          params: {
            count: 1,
            functions: 'app.fa(): 42703 column "a" does not exist',
          },
        },
      ],
    })
    expect(log).not.toContain("marker")
    expect(log.at(-1)).toBe("ROLLBACK")
  })

  it("names at most ten new function errors and counts them all", async () => {
    const errors = Array.from({ length: 12 }, (_, i) => ({
      oid: String(i),
      signature: `app.f${i}()`,
      sqlstate: "42703",
      message: "x",
    }))
    const { db } = fakeDb({
      validators: (call) =>
        call === 0 ? { total: 0, errors: [] } : { total: 12, errors },
    })
    const outcome = await executePlan(db, target, plan, options)
    expect(outcome.diagnostics[0]!.params.count).toBe(12)
    expect(
      String(outcome.diagnostics[0]!.params.functions).split("; ")
    ).toHaveLength(10)
  })

  it.each([
    ["the baseline", 0, "baseline"],
    ["the check after the steps", 1, "after"],
  ])(
    "refuses to compare when the function error list was cut in %s, naming that side",
    async (_, cut, side) => {
      // Обрізаний бік несе 1001, інший — нуль: кількість мусить бути саме
      // обрізаного боку, а не «нових» помилок після кроків
      const { db } = fakeDb({
        validators: (call) =>
          call === cut ? { total: 1001, errors: [] } : { total: 0, errors: [] },
      })
      const outcome = await executePlan(db, target, plan, options)
      expect(outcome).toMatchObject({
        status: "failed",
        diagnostics: [
          {
            code: "apply.function-check-failed",
            params: { cut: side, count: 1001, limit: 1000 },
          },
        ],
      })
      expect(outcome.diagnostics[0]!.message).toContain(
        `${side === "baseline" ? "before" : "after"} the plan's steps: there are at least 1001`
      )
    }
  )

  it("checks plpgsql bodies with a transient extension in a savepoint, before and after the steps", async () => {
    const { db, log, seen } = fakeDb()
    const outcome = await executePlan(
      db,
      target,
      { ...plan, plpgsqlCheck: "transient" },
      options
    )
    expect(outcome).toMatchObject({ status: "committed", diagnostics: [] })
    const plpgsql = [
      "SAVEPOINT simetra_plpgsql_check",
      "plpgsql-facts",
      "CREATE SCHEMA simetra_plpgsql_check",
      "CREATE EXTENSION plpgsql_check SCHEMA simetra_plpgsql_check",
      "plpgsql-check",
      "ROLLBACK TO SAVEPOINT simetra_plpgsql_check",
      "RELEASE SAVEPOINT simetra_plpgsql_check",
    ]
    const at = log.indexOf("fingerprint")
    expect(log.slice(at + 1, at + 5 + plpgsql.length)).toEqual([
      "get-settings",
      "set-settings",
      "validators",
      ...plpgsql,
      "set-settings",
    ])
    expect(log.filter((l) => l === "plpgsql-check")).toHaveLength(2)
    const revalidation = {
      search_path: plan.revalidationSearchPath,
      check_function_bodies: "on",
    }
    expect(seen["plpgsql-check"]).toEqual([revalidation, revalidation])
    // Наявність розширення звіряється й для тимчасового — у фазі 4, до
    // блокувань і відбитка
    expect(log.indexOf("plpgsql-facts")).toBeLessThan(at)
  })

  // Пакета розширення на сервері немає: відмова до блокувань, що називає
  // розширення, а не сирий `CREATE EXTENSION` чи «ціль змінилася»
  it.each(["transient", "installed"] as const)(
    "refuses the plan mode %s when the server does not offer the extension, before the locks",
    async (mode) => {
      const { db, log } = fakeDb({
        plpgsql: { installed: false, available: false },
      })
      expect(
        await executePlan(db, target, { ...plan, plpgsqlCheck: mode }, options)
      ).toMatchObject({
        status: "refused",
        diagnostics: [
          {
            code: "apply.extension-unavailable",
            params: { extension: "plpgsql_check" },
          },
        ],
      })
      expect(log.some((l) => l.startsWith("LOCK TABLE"))).toBe(false)
      expect(log.some((l) => l.startsWith("CREATE EXTENSION"))).toBe(false)
    }
  )

  it("does not refuse when the extension is installed, though the server no longer offers it", async () => {
    const { db } = fakeDb({
      plpgsql: {
        installed: true,
        available: false,
        schema: "ext",
        schemaUsage: true,
        functionExecute: true,
      },
    })
    expect(
      await executePlan(
        db,
        target,
        { ...plan, plpgsqlCheck: "installed" },
        options
      )
    ).toMatchObject({ status: "committed" })
  })

  // Копія доказу без пакета — не відмова фази 4: план без промоції
  // попереджає й пропускає перевірку
  it("leaves a proof copy without the extension to the warning path", async () => {
    const copy = fakeDb({
      plpgsql: { installed: false, available: false },
      fail: (label) =>
        label.startsWith("CREATE EXTENSION")
          ? new ApplyDbError("could not open extension control file", "58P01")
          : undefined,
    })
    expect(
      await executePlan(
        copy.db,
        target,
        { ...plan, plpgsqlCheck: "transient" },
        { ...options, mode: "proof" }
      )
    ).toMatchObject({
      status: "committed",
      diagnostics: [
        { code: "plan.plpgsql-check-unavailable", severity: "warning" },
      ],
    })
  })

  it("refuses a plpgsql error the steps brought in, with the trigger table", async () => {
    const kept = {
      oid: "100",
      signature: "app.old()",
      relationOid: null,
      relation: null,
      sqlstate: "42P01",
      message: "x",
      n: 2,
    }
    const { db } = fakeDb({
      plpgsqlGroups: (call) =>
        call === 0
          ? [kept]
          : [
              { ...kept, oid: "101" },
              {
                oid: "200",
                signature: "app.tf()",
                relationOid: "7",
                relation: "app.t",
                sqlstate: "42703",
                message: 'record "new" has no field "a"',
                n: 1,
              },
            ],
    })
    const outcome = await executePlan(
      db,
      target,
      { ...plan, plpgsqlCheck: "transient" },
      options
    )
    expect(outcome).toMatchObject({
      status: "failed",
      diagnostics: [
        {
          code: "apply.function-check-failed",
          params: {
            count: 1,
            functions: 'app.tf() on app.t: 42703 record "new" has no field "a"',
          },
        },
      ],
    })
  })

  it("fails when the extension cannot be taken", async () => {
    const { db, log } = fakeDb({
      fail: (label) =>
        label.startsWith("CREATE EXTENSION")
          ? new ApplyDbError("extension is not allowed", "0A000")
          : undefined,
    })
    const outcome = await executePlan(
      db,
      target,
      { ...plan, plpgsqlCheck: "transient" },
      options
    )
    expect(outcome).toMatchObject({
      status: "failed",
      attempts: 1,
      diagnostics: [
        {
          code: "apply.plpgsql-check-unavailable",
          severity: "error",
          params: { sqlstate: "0A000", error: "extension is not allowed" },
        },
      ],
    })
    expect(log).not.toContain("ALTER TABLE app.t ADD COLUMN d int")
  })

  it("refuses when the installed extension is gone", async () => {
    const installed: ExecutablePlan = { ...plan, plpgsqlCheck: "installed" }
    const live = fakeDb()
    expect(
      await executePlan(live.db, target, installed, options)
    ).toMatchObject({
      status: "refused",
      diagnostics: [
        {
          code: "apply.target-changed",
          params: { sections: "plpgsqlCheck" },
        },
      ],
    })
    // До блокувань, як інші звірки фази 4
    expect(live.log).toContain("plpgsql-facts")
    expect(live.log).not.toContain(
      'LOCK TABLE app.t, app."x.y" IN ACCESS EXCLUSIVE MODE'
    )
    // Копія доказу розширення цілі може не мати: раннер ставить його сам
    const copy = fakeDb()
    expect(
      await executePlan(copy.db, target, installed, {
        ...options,
        mode: "proof",
      })
    ).toMatchObject({ status: "committed", diagnostics: [] })
    expect(copy.log).toContain(
      "CREATE EXTENSION plpgsql_check SCHEMA simetra_plpgsql_check"
    )
  })

  it("fails, not refuses, when the role lost its rights on the installed extension", async () => {
    // Розширення на місці — ціль та сама, а взяти його
    // перевірка не може
    const { db, log } = fakeDb({
      plpgsql: {
        installed: true,
        schema: "ext",
        schemaUsage: false,
        functionExecute: true,
      },
    })
    expect(
      await executePlan(
        db,
        target,
        { ...plan, plpgsqlCheck: "installed" },
        options
      )
    ).toMatchObject({
      status: "failed",
      diagnostics: [
        {
          code: "apply.plpgsql-check-unavailable",
          params: { sqlstate: "42501" },
        },
      ],
    })
    // Звірка фази 4 пройшла: блокування взято
    expect(log).toContain(
      'LOCK TABLE app.t, app."x.y" IN ACCESS EXCLUSIVE MODE'
    )
    expect(log).not.toContain("ALTER TABLE app.t ADD COLUMN d int")
  })

  it("applies an installed plan with the extension in place", async () => {
    const { db, log } = fakeDb({
      plpgsql: {
        installed: true,
        schema: "ext",
        schemaUsage: true,
        functionExecute: true,
      },
    })
    expect(
      await executePlan(
        db,
        target,
        { ...plan, plpgsqlCheck: "installed" },
        options
      )
    ).toMatchObject({ status: "committed" })
    expect(log).not.toContain("CREATE SCHEMA simetra_plpgsql_check")
    expect(log.filter((l) => l === "plpgsql-check")).toHaveLength(2)
  })

  it("warns on a copy without the extension", async () => {
    const fail = (label: string) =>
      label.startsWith("CREATE EXTENSION")
        ? new ApplyDbError("could not open extension control file", "58P01")
        : undefined
    const copy = fakeDb({ fail })
    const proof = { ...options, mode: "proof" as const }
    const outcome = await executePlan(
      copy.db,
      target,
      { ...plan, plpgsqlCheck: "transient" },
      proof
    )
    expect(outcome).toMatchObject({
      status: "committed",
      diagnostics: [
        {
          code: "plan.plpgsql-check-unavailable",
          severity: "warning",
          params: { on: "copy", sqlstate: "58P01" },
        },
      ],
    })
    // Пропущена до кроків перевірка не повторюється після них
    expect(
      copy.log.filter((l) => l === "SAVEPOINT simetra_plpgsql_check")
    ).toHaveLength(1)
    // Промоція вимагає перевірки: та сама відмова
    const promotion = fakeDb({ fail })
    expect(
      await executePlan(
        promotion.db,
        target,
        { ...promoted, plpgsqlCheck: "transient" },
        { ...proof, allow: ["access:app.party"] }
      )
    ).toMatchObject({
      status: "failed",
      diagnostics: [
        {
          code: "plan.plpgsql-check-unavailable",
          severity: "error",
          params: { on: "copy" },
        },
      ],
    })
  })

  it("refuses a taken check schema", async () => {
    const { db } = fakeDb({ plpgsql: { checkSchemaTaken: true } })
    expect(
      await executePlan(
        db,
        target,
        { ...plan, plpgsqlCheck: "transient" },
        options
      )
    ).toMatchObject({
      status: "refused",
      diagnostics: [
        {
          code: "apply.temp-name-taken",
          params: { name: "simetra_plpgsql_check" },
        },
      ],
    })
  })

  it("refuses to compare a cut plpgsql_check list", async () => {
    const { db } = fakeDb({
      plpgsqlGroups: (call) =>
        call === 1
          ? Array.from({ length: 1001 }, (_, i) => ({
              oid: String(i),
              signature: `app.f${i}()`,
              relationOid: null,
              relation: null,
              sqlstate: "42703",
              message: "x",
              n: 1,
            }))
          : [],
    })
    expect(
      await executePlan(
        db,
        target,
        { ...plan, plpgsqlCheck: "transient" },
        options
      )
    ).toMatchObject({
      status: "failed",
      diagnostics: [
        {
          code: "apply.function-check-failed",
          params: { cut: "after", count: 1001, limit: 1000 },
        },
      ],
    })
  })

  it("throws when the validator block ends without its result", async () => {
    const { db, log } = fakeDb({ validators: () => "none" })
    await expect(executePlan(db, target, plan, options)).rejects.toThrow(
      /without its result/
    )
    expect(log.at(-1)).toBe("ROLLBACK")
  })

  it("retries the attempt when a validator waits on a lock past the timeout", async () => {
    const { db, log } = fakeDb({
      fail: (label, attempt) =>
        label === "validators" && attempt === 1
          ? new ApplyDbError("canceling statement due to lock timeout", "55P03")
          : undefined,
    })
    const outcome = await executePlan(db, target, plan, options)
    expect(outcome).toMatchObject({ status: "committed", attempts: 2 })
    expect(log.filter((l) => l === "COMMIT")).toHaveLength(1)
  })

  it("stops with the sqlstate when a deferred constraint fails before the end", async () => {
    const { db, log } = fakeDb({
      fail: (label) =>
        label === "set-constraints"
          ? new ApplyDbError("insert or update violates", "23503")
          : undefined,
    })
    const outcome = await executePlan(db, target, plan, options)
    expect(outcome).toMatchObject({
      status: "failed",
      diagnostics: [
        {
          code: "apply.deferred-constraint-failed",
          params: { after: "steps", sqlstate: "23503" },
        },
      ],
    })
    expect(log).not.toContain("COMMIT")
  })

  it("retries the attempt when SET CONSTRAINTS waits on a lock", async () => {
    const { db } = fakeDb({
      fail: (label, attempt) =>
        label === "set-constraints" && attempt === 1
          ? new ApplyDbError("canceling statement due to lock timeout", "55P03")
          : undefined,
    })
    expect(await executePlan(db, target, plan, options)).toMatchObject({
      status: "committed",
      attempts: 2,
    })
  })

  it("refuses an invalid object the desired state does not have, before the result fingerprint", async () => {
    const { db, log } = fakeDb({
      invalid: ["constraint app.t t_a", "index app.i"],
    })
    const outcome = await executePlan(
      db,
      target,
      { ...plan, desiredInvalid: ["index app.i"] },
      options
    )
    expect(outcome).toMatchObject({
      status: "failed",
      diagnostics: [
        {
          code: "apply.constraint-invalid",
          params: { objects: "constraint app.t t_a" },
        },
      ],
    })
    expect(log).not.toContain("COMMIT")
    expect(log.filter((l) => l === "fingerprint")).toHaveLength(2)
  })

  it("names the differing catalog paths before it rolls back", async () => {
    const enums = Array.from({ length: 21 }, (_, i) => ({
      schema: "app",
      name: `e${String(i).padStart(2, "0")}`,
      values: [],
    }))
    const extracted = (enumTypes: typeof enums): Extracted =>
      ({
        model: { tables: [], enumTypes, units: [] },
        catalog: {},
        diagnostics: [],
        unpopulated: [],
      }) as unknown as Extracted
    const diverging = { ...DESIRED.sections, relations: "other" }
    for (const mode of ["apply", "rehearse"] as const) {
      const { db, log } = fakeDb({
        resultSections: diverging,
        extract: async () => extracted(enums.slice(0, 2)),
      })
      expect(await executePlan(db, target, plan, withMode(mode))).toMatchObject(
        {
          status: "failed",
          diagnostics: [
            {
              code: "apply.verify-failed",
              params: {
                sections: "relations",
                paths: "enumTypes.app.e00, enumTypes.app.e01",
              },
            },
          ],
        }
      )
      expect(log.slice(-2)).toEqual(["extract", "ROLLBACK"])
    }
    const many = await executePlan(
      fakeDb({
        resultSections: diverging,
        extract: async () => extracted(enums),
      }).db,
      target,
      plan,
      options
    )
    const paths = String(many.diagnostics[0]!.params.paths).split(", ")
    expect(paths).toHaveLength(21)
    expect(paths.at(-2)).toBe("enumTypes.app.e19")
    expect(paths.at(-1)).toBe("…")
    const same = await executePlan(
      fakeDb({ resultSections: diverging, extract: async () => extracted([]) })
        .db,
      target,
      plan,
      options
    )
    expect(same.diagnostics[0]!.params.paths).toBe(
      "(the catalog model shows no difference)"
    )
  })

  it("keeps verify-failed when the diagnostic extract fails", async () => {
    const outcome = await executePlan(
      fakeDb({
        resultSections: { ...DESIRED.sections, relations: "other" },
        extract: () => Promise.reject(new Error("engine broke")),
      }).db,
      target,
      plan,
      options
    )
    expect(outcome).toMatchObject({
      status: "failed",
      diagnostics: [
        {
          code: "apply.verify-failed",
          params: {
            sections: "relations",
            paths: "(the diagnostic extract failed: engine broke)",
          },
        },
      ],
    })
  })

  describe("the engine proof of a rehearsal (phase 18)", () => {
    const refusing = (
      actions: { sql: string }[],
      diagnostics: { severity: string; message: string }[] = []
    ): ExecuteOptions => ({
      ...options,
      mode: "rehearse",
      rehearsal: {
        engine: {
          plan: () =>
            ({
              actions,
              empty: actions.length === 0,
              preamble: [],
              diagnostics,
            }) as unknown as ReturnType<RehearsalProof["engine"]["plan"]>,
        },
        desired: {} as EngineCatalog,
      },
    })

    it("fails when the engine still plans actions, naming the first", async () => {
      const { db, log } = fakeDb()
      const outcome = await executePlan(
        db,
        target,
        plan,
        refusing([{ sql: "ALTER TABLE app.t ADD COLUMN z int" }, { sql: "x" }])
      )
      expect(outcome).toMatchObject({
        status: "failed",
        diagnostics: [
          {
            code: "apply.rehearsal-proof-failed",
            params: { count: 2, first: "ALTER TABLE app.t ADD COLUMN z int" },
          },
        ],
      })
      expect(log.slice(-2)).toEqual(["extract", "ROLLBACK"])
      expect(log).not.toContain("ledger")
    })

    it("names the owners as the cause of a failed proof", async () => {
      // Двигун на копії з іншим власником (привілеї несуть власника; спека
      // промоції §8) бачить дії ACL, а не `OWNER TO`, тож причину називає
      // різниця секції власника відбитка (фаза 6), а не розбір SQL
      const revoke = 'REVOKE ALL ON TABLE "app"."t" FROM "copy_owner"'
      const owners = await executePlan(
        fakeDb({ targetSections: { ...TARGET.sections, owner: "copy" } }).db,
        target,
        plan,
        refusing([{ sql: revoke }])
      )
      expect(owners).toMatchObject({ status: "failed" })
      expect(owners.diagnostics).toHaveLength(1)
      expect(owners.diagnostics[0]).toMatchObject({
        code: "apply.rehearsal-proof-failed",
        params: { cause: "owners", count: 1, first: revoke },
      })
      expect(owners.diagnostics[0]!.message).toContain(
        "the owners of the copy differ from the target"
      )
      // Та сама дія при рівних власниках — без причини
      const same = await executePlan(
        fakeDb().db,
        target,
        plan,
        refusing([{ sql: revoke }])
      )
      expect(same.diagnostics[0]!.params).toEqual({ count: 1, first: revoke })
      expect(same.diagnostics[0]!.message).not.toContain("owners")
      const otherOwner = () =>
        fakeDb({ targetSections: { ...TARGET.sections, owner: "copy" } }).db
      // Зміна власника й гранти — теж лише доступ
      const access = await executePlan(
        otherOwner(),
        target,
        plan,
        refusing([
          { sql: 'ALTER TABLE "app"."t" OWNER TO "copy_owner"' },
          { sql: 'GRANT SELECT ON TABLE "app"."t" TO "simetra_owner"' },
          { sql: 'ALTER FUNCTION "app"."f"() OWNER TO "simetra_owner"' },
        ])
      )
      expect(access.diagnostics[0]!.params).toMatchObject({ cause: "owners" })
      // Інші власники плюс дія над схемою — причини немає, навіть коли та
      // сама команда змішує `OWNER TO` зі зміною колонки
      for (const actions of [
        [{ sql: revoke }, { sql: "ALTER TABLE app.t ADD COLUMN z int" }],
        [{ sql: "ALTER TABLE app.t OWNER TO x, ADD COLUMN z int" }],
      ]) {
        const mixed = await executePlan(
          otherOwner(),
          target,
          plan,
          refusing(actions)
        )
        expect(mixed).toMatchObject({ status: "failed" })
        expect(mixed.diagnostics[0]!.params).not.toHaveProperty("cause")
      }
      // Помилка двигуна — теж не доступ
      const failed = await executePlan(
        otherOwner(),
        target,
        plan,
        refusing([{ sql: revoke }], [{ severity: "error", message: "broken" }])
      )
      expect(failed.diagnostics[0]!.params).not.toHaveProperty("cause")
    })

    it("fails on an error diagnostic of the engine plan, ignores warnings", async () => {
      const outcome = await executePlan(
        fakeDb().db,
        target,
        plan,
        refusing([], [{ severity: "error", message: "unplannable" }])
      )
      expect(outcome).toMatchObject({
        status: "failed",
        diagnostics: [
          {
            code: "apply.rehearsal-proof-failed",
            params: { count: 1, first: "unplannable" },
          },
        ],
      })
      expect(
        await executePlan(
          fakeDb().db,
          target,
          plan,
          refusing([], [{ severity: "warning", message: "meh" }])
        )
      ).toMatchObject({ status: "rolledBack" })
    })

    it("turns a failing extract into the same refusal", async () => {
      const outcome = await executePlan(
        fakeDb({ extract: () => Promise.reject(new Error("engine broke")) }).db,
        target,
        plan,
        { ...options, mode: "rehearse", rehearsal: stubRehearsal }
      )
      expect(outcome).toMatchObject({
        status: "failed",
        diagnostics: [
          {
            code: "apply.rehearsal-proof-failed",
            params: { first: "(the extract failed: engine broke)" },
          },
        ],
      })
    })

    it("lets a lost connection of the extract propagate to the lookup", async () => {
      const { db } = fakeDb({
        extract: () => Promise.reject(new ApplyConnectionLost("gone")),
      })
      const outcome = await executePlan(db, target, plan, {
        ...options,
        mode: "rehearse",
        rehearsal: stubRehearsal,
      })
      // Обрив — не провал доказу: його розбирає пошук за id застосування, а
      // пустушка ledger запису не має, тож «не застосовано»
      expect(outcome).toMatchObject({
        status: "failed",
        diagnostics: [
          {
            code: "apply.connection-lost",
            params: { outcome: "not-applied" },
          },
        ],
      })
    })

    it("does not run for apply and proof", async () => {
      for (const mode of ["apply", "proof"] as const) {
        const { db, log } = fakeDb()
        await executePlan(db, target, plan, { ...options, mode })
        expect(log).not.toContain("extract")
      }
    })
  })

  it("does not extract on the proof copy", async () => {
    const { db, log } = fakeDb({
      resultSections: { ...DESIRED.sections, relations: "other" },
    })
    const outcome = await executePlan(db, target, plan, {
      ...options,
      mode: "proof",
      planHash: "proof",
    })
    expect(outcome.diagnostics).toEqual([
      expect.objectContaining({
        code: "apply.verify-failed",
        params: { sections: "relations" },
      }),
    ])
    expect(log).not.toContain("extract")
  })

  it("accepts an invalid object the desired state has", async () => {
    const { db } = fakeDb({ invalid: ["index app.i"] })
    const outcome = await executePlan(
      db,
      target,
      { ...plan, desiredInvalid: ["index app.i"] },
      options
    )
    expect(outcome).toMatchObject({ status: "committed" })
  })

  it.each(["apply", "rehearse"] as const)(
    "warns in %s mode about functions the check cannot see",
    async (mode) => {
      const blind = Array.from(
        { length: 11 },
        (_, i) => `app.b${String(i).padStart(2, "0")}()`
      )
      const { db } = fakeDb({ blind })
      const outcome = await executePlan(db, target, plan, withMode(mode))
      expect(outcome.diagnostics).toEqual([
        expect.objectContaining({
          code: "apply.function-check-blind",
          severity: "warning",
          params: {
            count: 11,
            functions: blind.slice(0, 10).join(", "),
          },
        }),
      ])
    }
  )

  it("does not warn about blind functions on the proof copy", async () => {
    const { db, log } = fakeDb({ blind: ["app.b()"] })
    const outcome = await executePlan(db, target, plan, {
      ...options,
      mode: "proof",
    })
    expect(outcome).toMatchObject({ status: "committed", diagnostics: [] })
    expect(log).not.toContain("blind")
  })

  it.each([
    ["whose intent step follows an engine step", ["engine", "intent"] as const],
    [
      "whose carrier copy step precedes an engine step",
      ["carriers", "engine"] as const,
    ],
    [
      "whose versions step precedes a carrier copy step",
      ["versions", "carriers"] as const,
    ],
    [
      "whose numbering step precedes an engine step",
      ["numbering", "engine"] as const,
    ],
    [
      "whose carrier copy step precedes a numbering step",
      ["carriers", "numbering"] as const,
    ],
    ["whose seed step precedes an engine step", ["seeds", "engine"] as const],
    [
      "whose seed step precedes a versions step",
      ["seeds", "versions"] as const,
    ],
  ])("refuses a plan %s before BEGIN", async (_, origins) => {
    const { db, log } = fakeDb()
    const run = executePlan(
      db,
      target,
      {
        ...plan,
        steps: origins.map((origin, i) =>
          step(`s${i + 1}`, `CREATE TABLE app.t${i} (id int)`, { origin })
        ),
      },
      options
    )
    await expect(run).rejects.toThrow(
      "plan steps are out of origin order: intent, group, engine, numbering, carriers, versions, seeds"
    )
    expect(log).toEqual([])
  })

  it("refuses a preamble setting off the allowed list before BEGIN", async () => {
    const { db, log } = fakeDb()
    const outcome = await executePlan(
      db,
      target,
      { ...plan, preamble: [{ name: "role", value: "simetra_owner" }] },
      options
    )
    expect(outcome).toMatchObject({
      status: "refused",
      attempts: 0,
      diagnostics: [
        {
          code: "engine.preamble-unknown",
          params: { name: "role", value: "simetra_owner" },
        },
      ],
    })
    expect(log).toEqual([])
  })

  it("checks the promotion items of the section, not the display field", async () => {
    const { db, log } = fakeDb()
    const outcome = await executePlan(db, target, promoted, {
      ...options,
      mode: "rehearse",
      rehearsal: stubRehearsal,
    })
    expect(outcome).toMatchObject({
      status: "refused",
      attempts: 0,
      diagnostics: [
        {
          code: "apply.permission-required",
          params: { items: "access:app.party" },
        },
      ],
    })
    expect(log).toEqual([])
  })

  describe("the rehearsal report of a promotion apply", () => {
    /**
     * Промоція з однією таблицею `app.t → app.u` і її заміром; перевірку
     * `plpgsql_check` бере тимчасово (розширення немає, але роль може).
     */
    const reported: ExecutablePlan = {
      ...promoted,
      plpgsqlCheck: "transient",
      permissionItems: [],
      promotion: {
        ...promoted.promotion!,
        ...tabled,
        preservation: [
          {
            before: { schema: "app", table: "t" },
            after: { schema: "app", table: "u" },
            key: { before: "id", after: "id" },
            columns: [{ before: "c", after: "d" }],
          },
        ],
      },
    }
    /** Чинний звіт репетиції цього плану на копії з одним рядком `app.t`. */
    const REPORT: RehearsalReport = {
      format: REHEARSAL_FORMAT,
      planHash: options.planHash,
      server: SERVER,
      ledgerHead: null,
      rows: [{ schema: "app", table: "t", rows: 1 }],
      durations: {
        phases: [],
        steps: [],
        longestStatementMs: 100,
        stopMs: 0,
      },
      losses: [],
      data: [],
      backfills: [],
      preservation: [{ schema: "app", table: "t", rows: 1 }],
      plpgsqlCheck: "skipped",
      triggers: [],
      lockFootprint: [],
    }
    const withReport = (
      report: RehearsalReport,
      over: Partial<ExecuteOptions> = {}
    ): ExecuteOptions => ({ ...options, report, ...over }) as ExecuteOptions

    /** Відмова до BEGIN з одною діагностикою `code` і параметрами. */
    const refusedBefore = async (
      p: ExecutablePlan,
      o: ExecuteOptions,
      code: string,
      params?: Record<string, unknown>
    ) => {
      const { db, log } = fakeDb()
      const outcome = await executePlan(db, target, p, o)
      expect(outcome).toMatchObject({ status: "refused", attempts: 0 })
      expect(outcome.diagnostics).toHaveLength(1)
      expect(outcome.diagnostics[0]).toMatchObject({
        code,
        severity: "error",
        ...(params === undefined ? {} : { params }),
      })
      expect(log).toEqual([])
    }

    it("refuses a promotion without a report", async () => {
      await refusedBefore(reported, options, "apply.rehearsal-required")
    })

    it("refuses a report of another plan", async () => {
      // Той самий перехід, але план перебудовано
      await refusedBefore(
        reported,
        withReport({ ...REPORT, planHash: "f".repeat(64) }),
        "apply.rehearsal-stale",
        { reason: "plan" }
      )
    })

    it("refuses a report of another server", async () => {
      await refusedBefore(
        reported,
        withReport({
          ...REPORT,
          server: { ...SERVER, collate: "en_US.UTF-8" },
        }),
        "apply.rehearsal-stale",
        { reason: "server" }
      )
    })

    it("refuses a report of another ledger head", async () => {
      await refusedBefore(
        reported,
        withReport({
          ...REPORT,
          ledgerHead: "6f1c1e8e-3d7a-4c3e-9f55-0b7f0a2d9c11",
        }),
        "apply.rehearsal-stale",
        { reason: "ledger" }
      )
    })

    it("refuses a report without a row count for every unit table", async () => {
      const row = REPORT.rows[0]!
      for (const rows of [
        [],
        [row, { schema: "app", table: "x", rows: 1 }],
        [row, row],
        // Нове ім'я замість старого — не та таблиця, яку бачила копія
        [{ ...row, table: "u" }],
      ])
        await refusedBefore(
          reported,
          withReport({ ...REPORT, rows }),
          "apply.rehearsal-stale",
          { reason: "tables" }
        )
    })

    it("does not need a report without a promotion", async () => {
      const { db } = fakeDb()
      expect(await executePlan(db, target, plan, options)).toMatchObject({
        status: "committed",
        diagnostics: [],
      })
    })

    it("is a broken pipeline for a promotion without plpgsql_check", async () => {
      // План таку промоцію відхиляє, тож це підмінений файл: інакше фаза 7
      // мовчки пропустила б перевірку тіл, якої вимагає спека промоції
      const { db, log } = fakeDb()
      await expect(
        executePlan(
          db,
          target,
          { ...reported, plpgsqlCheck: "unavailable" },
          withReport(REPORT)
        )
      ).rejects.toThrow(/plpgsql_check/)
      expect(log).toEqual([])
    })

    it("refuses a table empty on the copy", async () => {
      // Відмова в транзакції до першого кроку
      const { db, log } = fakeDb({ measured: "5" })
      const outcome = await executePlan(
        db,
        target,
        reported,
        withReport({ ...REPORT, rows: [{ ...REPORT.rows[0]!, rows: 0 }] })
      )
      expect(outcome).toMatchObject({
        status: "refused",
        diagnostics: [
          { code: "apply.rehearsal-copy-empty", params: { table: "app.t" } },
        ],
      })
      expect(outcome.diagnostics).toHaveLength(1)
      expect(log).toContain("measure app.t")
      expect(log).not.toContain("ALTER TABLE app.t ADD COLUMN d int")
      expect(log).not.toContain("ledger")
      expect(log.at(-1)).toBe("ROLLBACK")
    })

    it("does not refuse a table empty on the copy and on the target", async () => {
      const { db } = fakeDb({ measured: "0" })
      const outcome = await executePlan(
        db,
        target,
        reported,
        withReport({ ...REPORT, rows: [{ ...REPORT.rows[0]!, rows: 0 }] })
      )
      expect(outcome).toMatchObject({ status: "committed", diagnostics: [] })
    })

    it("warns about fewer rows on the copy", async () => {
      const { db } = fakeDb({ measured: "5" })
      const outcome = await executePlan(
        db,
        target,
        reported,
        withReport({ ...REPORT, rows: [{ ...REPORT.rows[0]!, rows: 2 }] })
      )
      expect(outcome).toMatchObject({
        status: "committed",
        diagnostics: [
          {
            code: "apply.rehearsal-fewer-rows",
            severity: "warning",
            params: { table: "app.t", copy: 2, target: 5 },
          },
        ],
      })
    })

    it("sets the statement timeout after the measures", async () => {
      const { db, log, params } = fakeDb({ measured: "5" })
      const outcome = await executePlan(
        db,
        target,
        reported,
        withReport({
          ...REPORT,
          durations: { ...REPORT.durations, longestStatementMs: 10_000 },
        })
      )
      expect(outcome).toMatchObject({ status: "committed" })
      expect(outcome.diagnostics.map((d) => d.code)).toEqual([
        "apply.rehearsal-fewer-rows",
      ])
      // 6a під налаштуваннями даних, потім 6c, потім базова лінія (фаза 7)
      const i = log.indexOf("report-timeout")
      expect(log.slice(i - 3, i + 1)).toEqual([
        "set-settings",
        "measure app.t",
        "set-settings",
        "report-timeout",
      ])
      expect(log.indexOf("validators")).toBeGreaterThan(i)
      // max(60 000, ⌈3 × 10 000 × 5 / 1⌉)
      expect(params["report-timeout"]).toEqual(["150000ms"])
      // Типовий тайм-аут раннера діє до 6c
      expect(params.timeouts).toEqual(["3000ms", "600000ms", "60000ms"])
    })

    describe("at the Postgres limit of the statement timeout", () => {
      // Копія в 3 рядки й L = 1: формула дає рівно рядки цілі
      const atLimit = (
        measured: string,
        over: Partial<ExecuteOptions> = {}
      ) => {
        const { db, params } = fakeDb({ measured })
        return {
          params,
          outcome: executePlan(
            db,
            target,
            reported,
            withReport(
              {
                ...REPORT,
                rows: [{ ...REPORT.rows[0]!, rows: 3 }],
                durations: { ...REPORT.durations, longestStatementMs: 1 },
              },
              over
            )
          ),
        }
      }

      it("keeps a timeout exactly at the limit without a warning", async () => {
        const { outcome, params } = atLimit("2147483647")
        const done = await outcome
        expect(done).toMatchObject({ status: "committed" })
        expect(done.diagnostics.map((d) => d.code)).toEqual([
          "apply.rehearsal-fewer-rows",
        ])
        expect(params["report-timeout"]).toEqual(["2147483647ms"])
      })

      it("caps a larger timeout and warns that it is lifted", async () => {
        const { outcome, params } = atLimit("2147483648")
        const done = await outcome
        expect(done).toMatchObject({ status: "committed" })
        expect(done.diagnostics).toMatchObject([
          { code: "apply.rehearsal-fewer-rows" },
          {
            code: "apply.rehearsal-timeout-unbounded",
            severity: "warning",
            params: { computed: 2_147_483_648, limit: 2_147_483_647 },
          },
        ])
        expect(params["report-timeout"]).toEqual(["2147483647ms"])
      })

      it("does not warn under an explicit statement timeout", async () => {
        const { outcome, params } = atLimit("2147483648", {
          timeouts: { statementTimeoutMs: 1234 },
        })
        const done = await outcome
        expect(done.diagnostics.map((d) => d.code)).toEqual([
          "apply.rehearsal-fewer-rows",
        ])
        expect(params["report-timeout"]).toBeUndefined()
      })
    })

    it("keeps an explicit statement timeout", async () => {
      const { db, log, params } = fakeDb({ measured: "5" })
      const outcome = await executePlan(
        db,
        target,
        reported,
        withReport(REPORT, { timeouts: { statementTimeoutMs: 1234 } })
      )
      expect(outcome).toMatchObject({ status: "committed" })
      expect(log).not.toContain("report-timeout")
      expect(params.timeouts).toEqual(["3000ms", "1234ms", "60000ms"])
    })

    it("records the hash of the report in the ledger", async () => {
      const { db, calls } = spied()
      const outcome = await executePlan(
        db,
        target,
        reported,
        withReport(REPORT)
      )
      expect(outcome).toMatchObject({ status: "committed" })
      const ledger = calls.find((c) =>
        c.sql.startsWith("INSERT INTO simetra.ledger")
      )!
      expect(ledger.params).toContain(await rehearsalHash(REPORT))
    })
  })

  it.each(["rehearse", "proof"] as const)(
    "runs a promotion in %s mode and records it with its hash",
    async (mode) => {
      const { db, log, calls } = spied()
      const outcome = await executePlan(db, target, promoted, {
        ...withMode(mode),
        allow: ["access:app.party"],
      })
      expect(outcome.status).toBe(
        mode === "rehearse" ? "rolledBack" : "committed"
      )
      expect(log).toContain("ledger")
      const ledger = calls.find((c) =>
        c.sql.startsWith("INSERT INTO simetra.ledger")
      )!
      expect(ledger.params).toContain(
        JSON.stringify({ hash: RECORD_HASH, record: RECORD })
      )
    }
  )

  it("refuses before BEGIN a promotion whose hash is not its record's", async () => {
    const { db, log } = fakeDb()
    const run = executePlan(
      db,
      target,
      {
        ...promoted,
        promotion: { ...promoted.promotion!, recordHash: "d".repeat(64) },
      },
      {
        ...options,
        mode: "rehearse",
        rehearsal: stubRehearsal,
        allow: ["access:app.party"],
      }
    )
    // Ledger виводить із хешу «запис застосовано»: розбіжність із записом —
    // зламаний конвеєр плану, а не стан цілі, тож це виняток, а не відмова
    await expect(run).rejects.toThrow(/recordHash/)
    expect(log).toEqual([])
  })

  const brokenPreservation: [
    string,
    PreservedTable[],
    PromotionRecord["columns"]?,
  ][] = [
    ["no measurement", []],
    [
      "a measurement of another table",
      [
        {
          before: { schema: "app", table: "t" },
          after: { schema: "app", table: "v" },
          key: { before: "id", after: "id" },
          columns: [],
        },
      ],
    ],
    [
      "a measurement under another old name",
      [
        {
          before: { schema: "app", table: "x" },
          after: { schema: "app", table: "u" },
          key: { before: "id", after: "id" },
          columns: [],
        },
      ],
    ],
    [
      "a measurement without a mapped column",
      [
        {
          before: { schema: "app", table: "t" },
          after: { schema: "app", table: "u" },
          key: { before: "id", after: "id" },
          columns: [],
        },
      ],
      [
        {
          id: "00000000-0000-4000-8000-000000000011",
          sourceId: "00000000-0000-4000-8000-000000000012",
          schema: "app",
          table: "u",
          from: "c",
          to: "d",
        },
      ],
    ],
  ]
  it.each(brokenPreservation)(
    "refuses before BEGIN a promotion with %s for its table",
    async (_, preservation, columns = []) => {
      const record = { ...TABLED, columns }
      const { db, log } = fakeDb()
      const run = executePlan(
        db,
        target,
        {
          ...promoted,
          permissionItems: [],
          promotion: {
            ...promoted.promotion!,
            record,
            recordHash: await promotionRecordHash(record),
            preservation,
          },
        },
        { ...options, mode: "rehearse", rehearsal: stubRehearsal }
      )
      // Без заміру доказ збереження тихо пропустився б: це зламаний
      // конвеєр плану, а не стан цілі
      await expect(run).rejects.toThrow(/preserve exactly the tables/)
      expect(log).toEqual([])
    }
  )

  it("measures preservation before the steps and after them", async () => {
    const { db, log } = fakeDb()
    const outcome = await executePlan(
      db,
      target,
      {
        ...promoted,
        permissionItems: [],
        promotion: {
          ...promoted.promotion!,
          ...tabled,
          preservation: [
            {
              before: { schema: "app", table: "t" },
              after: { schema: "app", table: "u" },
              key: { before: "id", after: "id" },
              columns: [{ before: "c", after: "d" }],
            },
          ],
        },
      },
      { ...options, mode: "rehearse", rehearsal: stubRehearsal }
    )
    expect(outcome).toMatchObject({ status: "rolledBack", diagnostics: [] })
    expect(
      log.slice(
        log.indexOf('LOCK TABLE app.t, app."x.y" IN ACCESS EXCLUSIVE MODE') + 1
      )
    ).toEqual([
      "fingerprint",
      "get-settings",
      "set-settings",
      "measure app.t",
      "set-settings",
      "existing",
      "get-settings",
      "set-settings",
      "validators",
      "set-settings",
      ...LOCK_PRIVILEGES,
      "privileges",
      "get-settings",
      "set-settings",
      "ALTER TABLE app.t ADD COLUMN d int",
      "CREATE INDEX i ON app.u (id)",
      'ALTER TABLE app."x.y" ADD COLUMN e int',
      "set-settings",
      // 12. Звірка типових привілеїв іде й без рядків
      "privileges",
      // 12a. Перевидання функцій межі
      "get-settings",
      "set-settings",
      "reissue-set",
      ...REISSUED.map((f) => f.definition),
      "set-settings",
      "set-constraints",
      // Заміри «після» — до ревалідації
      "get-settings",
      "set-settings",
      "measure app.u",
      "set-settings",
      "get-settings",
      "set-settings",
      "validators",
      "blind",
      "set-settings",
      "fingerprint",
      "invalid",
      "fingerprint",
      // Фаза 18: повний доказ двигуна — лише репетиція, після відбитка
      "extract",
      "census",
      "marker",
      "ledger",
      "held-locks",
      "ROLLBACK",
    ])
  })

  it("measures preservation under the pinned data settings", async () => {
    const { db, log, seen } = fakeDb()
    const outcome = await executePlan(
      db,
      target,
      {
        ...promoted,
        permissionItems: [],
        promotion: {
          ...promoted.promotion!,
          ...tabled,
          preservation: [
            {
              before: { schema: "app", table: "t" },
              after: { schema: "app", table: "u" },
              key: { before: "id", after: "id" },
              columns: [{ before: "c", after: "d" }],
            },
          ],
        },
      },
      { ...options, mode: "rehearse", rehearsal: stubRehearsal }
    )
    expect(outcome).toMatchObject({ status: "rolledBack", diagnostics: [] })
    const pinned = {
      ...SESSION,
      ...Object.fromEntries(DATA_SETTINGS.map((s) => [s.name, s.value])),
    }
    // Обидва заміри — під усіма парами, і після кожного налаштування
    // транзакції повертаються
    expect(seen["measure app.t"]).toEqual([pinned])
    expect(seen["measure app.u"]).toEqual([pinned])
    expect(seen.existing).toEqual([SESSION])
    expect(seen["set-constraints"]).toEqual([SESSION])
    for (const label of ["measure app.t", "measure app.u"]) {
      const i = log.indexOf(label)
      expect(log.slice(i - 2, i + 2), label).toEqual([
        "get-settings",
        "set-settings",
        label,
        "set-settings",
      ])
    }
  })

  it("blames a failing key cast on the key, not on another cast column", async () => {
    // Ключ `id` і колонка `x` обидві міняють тип; падає лише приведення
    // ключа. Проба з ключем у виразі впала б і для `x`
    const overflow = new ApplyDbError("integer out of range", "22003")
    const { db, log } = fakeDb({
      fail: (label) =>
        label === "measure app.t" || label === "probe (id::integer)"
          ? overflow
          : undefined,
    })
    const outcome = await executePlan(
      db,
      target,
      {
        ...promoted,
        permissionItems: [],
        promotion: {
          ...promoted.promotion!,
          ...tabled,
          preservation: [
            {
              before: { schema: "app", table: "t" },
              after: { schema: "app", table: "u" },
              key: { before: "(id::integer)", after: "id" },
              columns: [
                { before: "(x::integer)", after: "x", typeChangeStep: "s7" },
                { before: "(id::integer)", after: "id", typeChangeStep: "s9" },
              ],
            },
          ],
        },
      },
      { ...options, mode: "rehearse", rehearsal: stubRehearsal }
    )
    expect(outcome).toMatchObject({
      status: "failed",
      diagnostics: [
        {
          code: "apply.type-narrowing",
          params: { step: "s9", table: "app.u", column: "id" },
        },
      ],
    })
    expect(log).toContain("probe (x::integer)")
    expect(log).not.toContain("ALTER TABLE app.t ADD COLUMN d int")
  })

  describe("a measurement error that is not a cast failure", () => {
    /** План із одним заміром `app.t → app.u`; `columns` — пари заміру. */
    const measured = (
      columns: PreservedTable["columns"] = [{ before: "c", after: "d" }]
    ): ExecutablePlan => ({
      ...promoted,
      permissionItems: [],
      promotion: {
        ...promoted.promotion!,
        ...tabled,
        preservation: [
          {
            before: { schema: "app", table: "t" },
            after: { schema: "app", table: "u" },
            key: { before: "id", after: "id" },
            columns,
          },
        ],
      },
    })
    const rehearse = { ...options, mode: "rehearse" as const }
    const run = (script: Script, p: ExecutablePlan = measured()) =>
      executePlan(fakeDb(script).db, target, p, {
        ...rehearse,
        rehearsal: stubRehearsal,
      })

    it("names a failed before measurement with its table and side", async () => {
      const missing = new ApplyDbError(
        'relation "app.t" does not exist',
        "42P01"
      )
      expect(
        await run({
          fail: (label) => (label === "measure app.t" ? missing : undefined),
        })
      ).toMatchObject({
        status: "failed",
        attempts: 1,
        diagnostics: [
          {
            code: "apply.preservation-measure-failed",
            params: {
              table: "app.t",
              side: "before",
              sqlstate: "42P01",
              error: 'relation "app.t" does not exist',
            },
          },
        ],
      })
    })

    it.each([
      ["42P01", 'relation "app.u" does not exist'],
      // Після кроків змін типу вже немає: звуження назвати нічим
      ["22003", "integer out of range"],
    ])(
      "names a failed after measurement with SQLSTATE %s",
      async (sqlstate, message) => {
        const error = new ApplyDbError(message, sqlstate)
        expect(
          await run({
            fail: (label) => (label === "measure app.u" ? error : undefined),
          })
        ).toMatchObject({
          status: "failed",
          diagnostics: [
            {
              code: "apply.preservation-measure-failed",
              params: { table: "app.u", side: "after", sqlstate },
            },
          ],
        })
      }
    )

    it("names a before failure that no single cast explains", async () => {
      const overflow = new ApplyDbError("integer out of range", "22003")
      expect(
        await run(
          {
            fail: (label) => (label === "measure app.t" ? overflow : undefined),
          },
          measured([
            { before: "(x::integer)", after: "x", typeChangeStep: "s7" },
          ])
        )
      ).toMatchObject({
        status: "failed",
        diagnostics: [
          {
            code: "apply.preservation-measure-failed",
            params: { table: "app.t", side: "before", sqlstate: "22003" },
          },
        ],
      })
    })

    it("names a probe that fails with something other than a cast failure", async () => {
      const overflow = new ApplyDbError("integer out of range", "22003")
      const denied = new ApplyDbError("permission denied for table t", "42501")
      expect(
        await run(
          {
            fail: (label) =>
              label === "measure app.t"
                ? overflow
                : label === "probe (x::integer)"
                  ? denied
                  : undefined,
          },
          measured([
            { before: "(x::integer)", after: "x", typeChangeStep: "s7" },
          ])
        )
      ).toMatchObject({
        status: "failed",
        diagnostics: [
          {
            code: "apply.preservation-measure-failed",
            params: { table: "app.t", side: "before", sqlstate: "42501" },
          },
        ],
      })
    })

    it("lets a lock conflict through to the retry", async () => {
      const conflict = new ApplyDbError("lock timeout", "55P03")
      const { db, log } = fakeDb({
        fail: (label, attempt) =>
          label === "measure app.t" && attempt === 1 ? conflict : undefined,
      })
      expect(
        await executePlan(db, target, measured(), {
          ...rehearse,
          rehearsal: stubRehearsal,
        })
      ).toMatchObject({ status: "rolledBack", attempts: 2 })
      expect(log.filter((l) => l === "BEGIN")).toHaveLength(2)
    })
  })

  describe("data steps", () => {
    /** Крок `d1`: нова колонка `d` таблиці `app.t → app.u` з виразу. */
    const STEP: PromotionRecord["dataSteps"][number] = {
      names: "beforeRenames",
      schema: "app",
      table: "t",
      key: "id",
      column: "d",
      expression: "upper(c)",
      kind: "conversion",
    }
    const COLUMN: DataTable["columns"][number] = {
      step: "d1",
      column: "d",
      type: "text",
      expression: "upper(c)",
      kind: "conversion",
      guard: dataGuardSql(
        { schema: "app", table: "t" },
        { expression: "upper(c)", type: "text" },
        "compare"
      ),
    }
    const TABLE: DataTable = {
      temp: "simetra_fill_1",
      before: { schema: "app", table: "t", key: "id" },
      after: { schema: "app", table: "u", key: "id" },
      columns: [COLUMN],
      triggers: [{ name: "tg", enabled: "O" }],
    }
    /** Замір цілі за виразом — рендер замірів промоції. */
    const MEASURE = {
      before: "((\nupper(c)\n)::text)",
      after: "d",
      dataStep: "d1",
    }
    const LIVE = [{ name: "tg", enabled: "O" }]
    const INTENT = [
      step("s0", "ALTER TABLE app.t RENAME TO u", { origin: "intent" }),
      step("s0a", "ALTER TABLE app.u ADD COLUMN d text", { origin: "intent" }),
    ]

    /** План репетиції з кроками даних; поля заміняють типові частини. */
    async function withData(
      over: {
        record?: PromotionRecord
        data?: DataTable[]
        preservation?: PreservedTable[]
      } = {}
    ): Promise<ExecutablePlan> {
      const record = over.record ?? { ...TABLED, dataSteps: [STEP] }
      return {
        ...promoted,
        steps: [...INTENT, ...plan.steps],
        permissionItems: [],
        promotion: {
          ...promoted.promotion!,
          record,
          recordHash: await promotionRecordHash(record),
          preservation: over.preservation ?? [
            {
              before: { schema: "app", table: "t" },
              after: { schema: "app", table: "u" },
              key: { before: "id", after: "id" },
              columns: [MEASURE],
            },
          ],
          data: over.data ?? [TABLE],
        },
      }
    }
    const rehearse = { ...options, mode: "rehearse" as const }
    const run = async (script: Script, p?: ExecutablePlan) => {
      const fake = fakeDb(script)
      const outcome = await executePlan(
        fake.db,
        target,
        p ?? (await withData()),
        {
          ...rehearse,
          rehearsal: stubRehearsal,
        }
      )
      return { ...fake, outcome }
    }

    it("computes before the intent steps and writes before the engine steps", async () => {
      const { log, outcome } = await run({ triggers: LIVE })
      expect(outcome).toMatchObject({ status: "rolledBack", diagnostics: [] })
      const from = log.indexOf(LOCK_PRIVILEGES[0]!)
      expect(log.slice(from, log.indexOf(plan.steps[0]!.sql))).toEqual([
        // 7а. Типові привілеї ролі — до тимчасової таблиці обчислення
        ...LOCK_PRIVILEGES,
        "privileges",
        "replication-role",
        // 8. Обчислення — під закріпленими налаштуваннями даних
        "get-settings",
        "set-settings",
        "temp-name",
        `guard ${COLUMN.expression}`,
        "compute simetra_fill_1",
        "count simetra_fill_1",
        "set-settings",
        // 9. Кроки наміру
        "ALTER TABLE app.t RENAME TO u",
        "ALTER TABLE app.u ADD COLUMN d text",
        // 10. Запис — під тими самими налаштуваннями, тригери поштучно
        "get-settings",
        "set-settings",
        "triggers",
        "ALTER TABLE app.u DISABLE TRIGGER tg",
        "write app.u",
        "set-settings",
        // Відкладене — вже під налаштуваннями транзакції, як у фазі 13, і
        // до ввімкнення тригерів: інакше `55006` (спека промоції §7.2)
        "set-constraints",
        "ALTER TABLE app.u ENABLE TRIGGER tg",
        // 11. Кроки двигуна під преамбулою
        "get-settings",
        "set-settings",
      ])
      // Обчислення йде після базової лінії тіл функцій (фаза 7)
      expect(log.lastIndexOf("validators", from)).toBeGreaterThan(0)
      // Фаза 13 лишається для всього плану
      expect(log.filter((l) => l === "set-constraints")).toHaveLength(2)
    })

    it("computes and writes under the pinned data settings", async () => {
      const { seen } = await run({ triggers: LIVE })
      const pinned = {
        ...SESSION,
        ...Object.fromEntries(DATA_SETTINGS.map((s) => [s.name, s.value])),
      }
      for (const label of [
        `guard ${COLUMN.expression}`,
        "compute simetra_fill_1",
        "write app.u",
      ])
        expect(seen[label], label).toEqual([pinned])
      expect(seen["ALTER TABLE app.u ADD COLUMN d text"]).toEqual([SESSION])
      // Відкладені тригери користувача фаз 10 і 13 — під налаштуваннями
      // транзакції: закріплений `search_path` зламав би тіла без схеми
      expect(seen["set-constraints"]).toEqual([SESSION, SESSION])
      expect(seen["ALTER TABLE app.u ENABLE TRIGGER tg"]).toEqual([SESSION])
    })

    it("collects rehearsal evidence", async () => {
      // Кожен оператор — окремий запис, і
      // кожен коштує 5 мс фейкового годинника
      const fake = clocked({
        triggers: LIVE,
        existing: [{ oid: "9", schema: "app", name: "w", ancestors: [] }],
        held: [{ oid: "9", mode: "ShareLock" }],
      })
      const outcome = await executePlan(fake.db, target, await withData(), {
        ...rehearse,
        rehearsal: stubRehearsal,
        clock: fake.clock,
      })
      if (outcome.status !== "rolledBack")
        throw new Error(`not rolled back: ${outcome.status}`)
      const { durations: timings, ...rest } = outcome.evidence
      // Звіт рахує фази й найдовший оператор із сирих вимірів раннера
      const { durations } = rehearsalReport(PLAN_HASH, outcome.evidence)
      expect(rest).toEqual({
        server: SERVER,
        ledgerHead: null,
        // Лічильники — числа, хоч порт віддає їх рядками; таблиці — у
        // старих іменах
        rows: [{ schema: "app", table: "t", rows: 1 }],
        data: [{ schema: "app", table: "t", computed: 3, written: 3 }],
        backfills: [],
        losses: [],
        preservation: [{ schema: "app", table: "t", rows: 1 }],
        plpgsqlCheck: "skipped",
        triggers: [{ schema: "app", table: "t", name: "tg", enabled: "O" }],
        lockFootprint: [{ table: "app.w", mode: "SHARE", planned: "none" }],
      })
      const ids = durations.steps.map((s) => s.id)
      // Крок плану — своїм id; оператор таблиці даних — фазою й номером
      // таблиці; два `SET CONSTRAINTS` — окремими записами
      for (const id of [
        "s0",
        "s0a",
        "compute-table-1",
        "write-table-1",
        "constraints-data",
        "s1",
        "s2",
        "s3",
        "constraints-deferred",
        "advisory-1",
        "fingerprint-1",
        "measureBefore-1",
      ])
        expect(ids, id).toContain(id)
      expect(ids.some((id) => /^d\d+$/.test(id))).toBe(false)
      expect(new Set(ids).size).toBe(ids.length)
      expect(durations.steps.every((s) => s.ms === 5)).toBe(true)
      // Кожен сирий запис несе свою фазу: з `s<N>` її не видно
      expect(
        timings.steps
          .filter((s) => /^s\d/.test(s.id))
          .map((s) => `${s.id} ${s.phase}`)
      ).toEqual([
        "s0 intent",
        "s0a intent",
        "s1 engine",
        "s2 engine",
        "s3 engine",
      ])
      expect(durations.phases.map((p) => p.phase)).toEqual([
        "advisory",
        "targetChecks",
        "role",
        "timeouts",
        "chain",
        "lock",
        "fingerprint",
        "measureBefore",
        "existing",
        "baseline",
        "privilegesNeutralize",
        "compute",
        "intent",
        "write",
        "engine",
        "privilegesRestore",
        "reissue",
        "deferred",
        "measureAfter",
        "revalidation",
        "validity",
        "verify",
        "proof",
        "state",
        "footprint",
      ])
      // Фаза — сума своїх операторів
      const sum = (phase: string) =>
        durations.phases.find((p) => p.phase === phase)!.ms
      expect(sum("write")).toBe(
        5 * ids.filter((id) => /^write-|^constraints-data$/.test(id)).length
      )
      // Найдовший оператор — максимум записів, а не сума фази з кількома
      // операторами
      expect(durations.longestStatementMs).toBe(
        Math.max(...durations.steps.map((s) => s.ms))
      )
      expect(durations.longestStatementMs).toBe(5)
      expect(sum("engine")).toBeGreaterThan(durations.longestStatementMs)
      expect(
        durations.phases.filter((p) => p.ms === durations.longestStatementMs)
          .length
      ).toBeLessThan(durations.phases.length)
    })

    it("writes every table of the unit before the deferred check and enables after it", async () => {
      const second: DataTable = {
        temp: "simetra_fill_2",
        before: { schema: "app", table: "s", key: "id" },
        after: { schema: "app", table: "v", key: "id" },
        columns: [{ ...COLUMN, step: "d2" }],
        triggers: [{ name: "tg", enabled: "O" }],
      }
      const record: PromotionRecord = {
        ...TABLED,
        tables: [
          ...TABLED.tables,
          {
            id: "00000000-0000-4000-8000-000000000002",
            schema: "app",
            from: "s",
            to: "v",
          },
        ],
        dataSteps: [STEP, { ...STEP, table: "s" }],
      }
      const measured = (from: string, to: string, dataStep: string) => ({
        before: { schema: "app", table: from },
        after: { schema: "app", table: to },
        key: { before: "id", after: "id" },
        columns: [{ ...MEASURE, dataStep }],
      })
      const { log, outcome } = await run(
        { triggers: LIVE },
        await withData({
          record,
          data: [TABLE, second],
          preservation: [measured("t", "u", "d1"), measured("s", "v", "d2")],
        })
      )
      expect(outcome).toMatchObject({ status: "rolledBack", diagnostics: [] })
      const from = log.indexOf("ALTER TABLE app.u DISABLE TRIGGER tg")
      expect(log.slice(from, log.indexOf("set-constraints") + 3)).toEqual([
        "ALTER TABLE app.u DISABLE TRIGGER tg",
        "write app.u",
        "triggers",
        "ALTER TABLE app.v DISABLE TRIGGER tg",
        "write app.v",
        "set-settings",
        "set-constraints",
        "ALTER TABLE app.u ENABLE TRIGGER tg",
        "ALTER TABLE app.v ENABLE TRIGGER tg",
      ])
    })

    it("throws when the cast guard returns no row", async () => {
      const { log } = fakeDb()
      await expect(
        executePlan(
          fakeDb({ triggers: LIVE, noGuardRow: true }).db,
          target,
          await withData(),
          { ...rehearse, rehearsal: stubRehearsal }
        )
      ).rejects.toThrow(/cast guard returned no row/)
      expect(log).toEqual([])
    })

    it("keeps the phase order of a plan without data steps", async () => {
      const { log, outcome } = await run(
        {},
        await withData({
          record: TABLED,
          data: [],
          preservation: [
            {
              before: { schema: "app", table: "t" },
              after: { schema: "app", table: "u" },
              key: { before: "id", after: "id" },
              columns: [{ before: "c", after: "c" }],
            },
          ],
        })
      )
      expect(outcome).toMatchObject({ status: "rolledBack" })
      // Без секції `data` — жодного оператора фаз 8 і 10, і лише один
      // `SET CONSTRAINTS` (фаза 13)
      expect(log.filter((l) => l === "set-constraints")).toHaveLength(1)
      expect(log).not.toContain("replication-role")
      expect(log).not.toContain("temp-name")
      expect(log).not.toContain("triggers")
      expect(log.indexOf("set-constraints")).toBeGreaterThan(
        log.indexOf(plan.steps[2]!.sql)
      )
    })

    it("refuses a replication role other than origin", async () => {
      const { log, outcome } = await run({
        triggers: LIVE,
        replicationRole: "replica",
      })
      expect(outcome).toMatchObject({
        status: "refused",
        attempts: 1,
        diagnostics: [
          { code: "apply.replication-role", params: { value: "replica" } },
        ],
      })
      expect(log).not.toContain("temp-name")
      expect(log.filter((l) => l === "BEGIN")).toHaveLength(1)
    })

    it("refuses a taken temp table name", async () => {
      const { log, outcome } = await run({ triggers: LIVE, tempTaken: true })
      expect(outcome).toMatchObject({
        status: "refused",
        diagnostics: [
          {
            code: "apply.temp-name-taken",
            params: { name: "pg_temp.simetra_fill_1" },
          },
        ],
      })
      expect(log).not.toContain("compute simetra_fill_1")
    })

    it("stops a cast that changes a value", async () => {
      const { log, seen, outcome } = await run({
        triggers: LIVE,
        lost: () => 2,
      })
      expect(outcome).toMatchObject({
        status: "failed",
        diagnostics: [
          {
            code: "apply.data-step-narrowing",
            params: { step: "d1", lost: 2, table: "app.u", column: "d" },
          },
        ],
      })
      expect(log).not.toContain("compute simetra_fill_1")
      // Сторож — між `set_config` пар `DATA_SETTINGS` і їх поверненням
      const i = log.indexOf(`guard ${COLUMN.expression}`)
      expect(log.slice(i - 3, i)).toEqual([
        "get-settings",
        "set-settings",
        "temp-name",
      ])
      expect(seen[`guard ${COLUMN.expression}`]).toEqual([
        {
          ...SESSION,
          ...Object.fromEntries(DATA_SETTINGS.map((s) => [s.name, s.value])),
        },
      ])
    })

    it("names the step whose cast overflows", async () => {
      const { log, outcome } = await run({
        triggers: LIVE,
        fail: (label) =>
          label.startsWith("guard ")
            ? new ApplyDbError("numeric field overflow", "22003")
            : undefined,
      })
      expect(outcome).toMatchObject({
        status: "failed",
        attempts: 1,
        diagnostics: [
          {
            code: "apply.data-step-failed",
            params: {
              phase: "cast-guard",
              step: "d1",
              table: "app.u",
              column: "d",
              sqlstate: "22003",
            },
          },
        ],
      })
      expect(log).not.toContain("compute simetra_fill_1")
    })

    it("names the table whose compute fails", async () => {
      const { outcome } = await run({
        triggers: LIVE,
        fail: (label) =>
          label === "compute simetra_fill_1"
            ? new ApplyDbError(
                "permission denied to create temporary tables",
                "42501"
              )
            : undefined,
      })
      expect(outcome).toMatchObject({
        status: "failed",
        diagnostics: [
          {
            code: "apply.data-step-failed",
            params: {
              phase: "compute",
              table: "app.u",
              steps: "d1",
              sqlstate: "42501",
            },
          },
        ],
      })
    })

    it("refuses changed triggers before disabling them", async () => {
      const { log, outcome } = await run({
        triggers: [{ name: "tg", enabled: "A" }],
      })
      expect(outcome).toMatchObject({
        status: "refused",
        diagnostics: [
          { code: "apply.target-changed", params: { sections: "triggers" } },
        ],
      })
      expect(log).toContain("triggers")
      expect(log).not.toContain("ALTER TABLE app.u DISABLE TRIGGER tg")
    })

    it("restores an always trigger with ENABLE ALWAYS", async () => {
      const always = [{ name: "tg", enabled: "A" as const }]
      const { log, outcome } = await run(
        { triggers: always },
        await withData({ data: [{ ...TABLE, triggers: always }] })
      )
      expect(outcome).toMatchObject({ status: "rolledBack" })
      expect(log).toContain("ALTER TABLE app.u ENABLE ALWAYS TRIGGER tg")
    })

    it("fails when fewer rows are written than computed", async () => {
      const { log, outcome } = await run({
        triggers: LIVE,
        computed: 3,
        written: 2,
      })
      expect(outcome).toMatchObject({
        status: "failed",
        diagnostics: [
          {
            code: "apply.data-write-mismatch",
            params: { table: "app.u", computed: 3, written: 2 },
          },
        ],
      })
      expect(log).not.toContain("ALTER TABLE app.u ENABLE TRIGGER tg")
    })

    it("names the table whose write fails", async () => {
      const { outcome } = await run({
        triggers: LIVE,
        fail: (label) =>
          label === "write app.u"
            ? new ApplyDbError("violates check constraint", "23514")
            : undefined,
      })
      expect(outcome).toMatchObject({
        status: "failed",
        attempts: 1,
        diagnostics: [
          {
            code: "apply.data-step-failed",
            params: {
              phase: "write",
              statement: "update",
              table: "app.u",
              steps: "d1",
              sqlstate: "23514",
              error: "violates check constraint",
            },
          },
        ],
      })
    })

    it.each([
      ["trigger-disable", "ALTER TABLE app.u DISABLE TRIGGER tg"],
      ["trigger-enable", "ALTER TABLE app.u ENABLE TRIGGER tg"],
    ])("names the %s statement whose ALTER fails", async (statement, sql) => {
      const { outcome } = await run({
        triggers: LIVE,
        fail: (label) =>
          label === sql
            ? new ApplyDbError("pending trigger events", "55006")
            : undefined,
      })
      expect(outcome).toMatchObject({
        status: "failed",
        attempts: 1,
        diagnostics: [
          {
            code: "apply.data-step-failed",
            params: {
              phase: "write",
              statement,
              table: "app.u",
              steps: "d1",
              sqlstate: "55006",
            },
          },
        ],
      })
    })

    it("lets a lock conflict of the write through to the retry", async () => {
      const { log, outcome } = await run({
        triggers: LIVE,
        fail: (label, attempt) =>
          label === "ALTER TABLE app.u DISABLE TRIGGER tg" && attempt === 1
            ? new ApplyDbError("lock timeout", "55P03")
            : undefined,
      })
      expect(outcome).toMatchObject({ status: "rolledBack", attempts: 2 })
      expect(log.filter((l) => l === "BEGIN")).toHaveLength(2)
    })

    it("names the data phase of a deferred failure right after the write", async () => {
      const { log, outcome } = await run({
        triggers: LIVE,
        fail: (label) =>
          label === "set-constraints"
            ? new ApplyDbError("violates foreign key constraint", "23503")
            : undefined,
      })
      expect(outcome).toMatchObject({
        status: "failed",
        diagnostics: [
          {
            code: "apply.deferred-constraint-failed",
            params: { after: "data", sqlstate: "23503" },
          },
        ],
      })
      expect(log).not.toContain(plan.steps[0]!.sql)
      // Тригери вмикаються лише після відкладеної перевірки
      expect(log).not.toContain("ALTER TABLE app.u ENABLE TRIGGER tg")
    })

    it("names the data step whose expression fails in the before measure", async () => {
      const invalid = new ApplyDbError("invalid input syntax", "22P02")
      const { log, outcome } = await run({
        triggers: LIVE,
        fail: (label) =>
          label === "measure app.t" || label === `probe ${MEASURE.before}`
            ? invalid
            : undefined,
      })
      expect(outcome).toMatchObject({
        status: "failed",
        diagnostics: [
          {
            code: "apply.data-step-failed",
            params: {
              phase: "measure-before",
              step: "d1",
              table: "app.u",
              column: "d",
              sqlstate: "22P02",
            },
          },
        ],
      })
      expect(log).not.toContain("temp-name")
    })

    it("names the data step of a narrowing beside a windowed column", async () => {
      // `n` — віконний вираз, `code` — змаплена ціль зі зміною типу `s7`:
      // проба вираз-у-типі-запису проходить, повна — ні
      const steps: PromotionRecord["dataSteps"] = [
        {
          ...STEP,
          column: "n",
          expression: "(row_number() over (order by id))::text",
        },
        {
          ...STEP,
          column: "code",
          expression: "coalesce(code, 'x')",
          kind: "backfill",
        },
      ]
      const record: PromotionRecord = {
        ...TABLED,
        columns: ["n", "code"].map((name, i) => ({
          id: `00000000-0000-4000-8000-00000000011${i}`,
          sourceId: `00000000-0000-4000-8000-00000000012${i}`,
          schema: "app",
          table: "u",
          from: name,
          to: name,
        })),
        typeChanges: [
          {
            schema: "app",
            table: "u",
            column: "code",
            from: "text",
            to: "varchar(20)",
          },
        ],
        dataSteps: steps,
      }
      const columns = steps.map((s, i) => ({
        ...COLUMN,
        step: `d${i + 1}`,
        column: s.column,
        expression: s.expression,
        kind: s.kind,
      }))
      const narrowing = "(((\ncoalesce(code, 'x')\n)::text)::varchar(20))"
      const failure = new ApplyDbError("value too long", "22001")
      const { log, outcome } = await run(
        {
          triggers: LIVE,
          fail: (label) =>
            label === "measure app.t" || label === `probe ${narrowing}`
              ? failure
              : undefined,
        },
        await withData({
          record,
          data: [{ ...TABLE, columns }],
          preservation: [
            {
              before: { schema: "app", table: "t" },
              after: { schema: "app", table: "u" },
              key: { before: "id", after: "id" },
              columns: [
                {
                  before:
                    "((\n(row_number() over (order by id))::text\n)::text)",
                  after: "n",
                  dataStep: "d1",
                },
                {
                  before: narrowing,
                  after: "code",
                  dataStep: "d2",
                  typeChangeStep: "s7",
                },
              ],
            },
          ],
        })
      )
      expect(outcome).toMatchObject({
        status: "failed",
        diagnostics: [
          {
            code: "apply.type-narrowing",
            params: {
              step: "s7",
              table: "app.u",
              column: "code",
              sqlstate: "22001",
            },
          },
        ],
      })
      // Віконна колонка й вираз змапленої цілі в типі запису пробувались і
      // пройшли
      expect(log).toContain(
        "probe ((\n(row_number() over (order by id))::text\n)::text)"
      )
      expect(log).toContain("probe ((\ncoalesce(code, 'x')\n)::text)")
    })

    describe("a broken pipeline before BEGIN", () => {
      const broken = async (p: ExecutablePlan, message: RegExp) => {
        const { db, log } = fakeDb()
        await expect(
          executePlan(db, target, p, { ...rehearse, rehearsal: stubRehearsal })
        ).rejects.toThrow(message)
        expect(log).toEqual([])
      }

      it("is a broken pipeline when the data section disagrees with the record", async () => {
        await broken(await withData({ data: [] }), /data steps/)
        await broken(
          await withData({
            data: [{ ...TABLE, columns: [{ ...COLUMN, kind: "repair" }] }],
          }),
          /data steps/
        )
        await broken(
          await withData({
            data: [
              { ...TABLE, columns: [{ ...COLUMN, expression: "lower(c)" }] },
            ],
          }),
          /data steps/
        )
        await broken(
          await withData({
            data: [{ ...TABLE, after: { ...TABLE.after, table: "v" } }],
          }),
          /data steps/
        )
        // Ключ і старе ім'я таблиці — не ті, що в записі
        await broken(
          await withData({
            data: [{ ...TABLE, before: { ...TABLE.before, key: "c" } }],
          }),
          /data steps/
        )
        await broken(
          await withData({
            data: [{ ...TABLE, before: { ...TABLE.before, table: "x" } }],
          }),
          /data steps/
        )
      })

      it("is a broken pipeline when a measure names a step the section does not have", async () => {
        await broken(
          await withData({
            preservation: [
              {
                before: { schema: "app", table: "t" },
                after: { schema: "app", table: "u" },
                key: { before: "id", after: "id" },
                columns: [
                  MEASURE,
                  {
                    before: "((\nlower(c)\n)::text)",
                    after: "e",
                    dataStep: "d9",
                  },
                ],
              },
            ],
          }),
          /data steps/
        )
      })

      it("is a broken pipeline when the measure of a data step reads another column after", async () => {
        await broken(
          await withData({
            preservation: [
              {
                before: { schema: "app", table: "t" },
                after: { schema: "app", table: "u" },
                key: { before: "id", after: "id" },
                columns: [{ ...MEASURE, after: "e" }],
              },
            ],
          }),
          /data steps/
        )
      })

      it("is a broken pipeline when a data step is not measured", async () => {
        await broken(
          await withData({
            preservation: [
              {
                before: { schema: "app", table: "t" },
                after: { schema: "app", table: "u" },
                key: { before: "id", after: "id" },
                columns: [{ before: "c", after: "d" }],
              },
            ],
          }),
          /preserve exactly the tables/
        )
      })

      it("is a broken pipeline when the measure of a data step is not its expression", async () => {
        await broken(
          await withData({
            preservation: [
              {
                before: { schema: "app", table: "t" },
                after: { schema: "app", table: "u" },
                key: { before: "id", after: "id" },
                columns: [{ ...MEASURE, before: "((\nlower(c)\n)::text)" }],
              },
            ],
          }),
          /data steps/
        )
      })
    })
  })

  it("records no promotion for a plan without one", async () => {
    const { db, calls } = spied()
    await executePlan(db, target, plan, options)
    const ledger = calls.find((c) =>
      c.sql.startsWith("INSERT INTO simetra.ledger")
    )!
    const columns = /\(([^)]*)\)/
      .exec(ledger.sql)![1]!
      .split(",")
      .map((c) => c.trim())
    expect(ledger.params![columns.indexOf("promotion")]).toBeNull()
  })

  it("takes the advisory lock with the platform key", async () => {
    const sqls: string[] = []
    const { db } = fakeDb()
    const spy: ApplyDatabase = {
      statement: (target, sql) => db.statement(target, sql),
      transaction: (t, end, fn) =>
        db.transaction(t, end, (tx) =>
          fn({
            ...tx,
            query: (sql, p) => {
              sqls.push(sql)
              return tx.query(sql, p)
            },
          })
        ),
    }
    await executePlan(spy, target, plan, options)
    expect(sqls[0]).toContain("pg_try_advisory_xact_lock(1397312837, 1)")
  })

  it("skips the chain in proof mode and ends rehearse with ROLLBACK", async () => {
    const proof = fakeDb()
    expect(
      await executePlan(proof.db, target, plan, {
        ...options,
        mode: "proof",
        planHash: "proof",
      })
    ).toMatchObject({ status: "committed" })
    expect(proof.log).not.toContain("state")

    const rehearse = fakeDb()
    expect(
      await executePlan(rehearse.db, target, plan, {
        ...options,
        mode: "rehearse",
        rehearsal: stubRehearsal,
      })
    ).toMatchObject({ status: "rolledBack", attempts: 1 })
    expect(rehearse.log.slice(-3)).toEqual(["ledger", "held-locks", "ROLLBACK"])
  })

  it("backs off 500, 1000, 2000, 4000 ms ±20% between attempts", async () => {
    for (let run = 0; run < 20; run++) {
      const pauses: number[] = []
      const { db, log } = fakeDb({
        fail: (label) =>
          label.startsWith("LOCK TABLE")
            ? new ApplyDbError("lock timeout", "55P03")
            : undefined,
      })
      const outcome = await executePlan(db, target, plan, {
        ...options,
        sleep: async (ms) => {
          pauses.push(ms)
        },
      })
      expect(outcome).toMatchObject({
        status: "failed",
        attempts: 5,
        diagnostics: [{ code: "apply.lock-timeout", params: { attempts: 5 } }],
      })
      expect(log.filter((l) => l === "BEGIN")).toHaveLength(5)
      expect(pauses).toHaveLength(4)
      ;[500, 1000, 2000, 4000].forEach((base, i) => {
        expect(pauses[i]).toBeGreaterThanOrEqual(base * 0.8)
        expect(pauses[i]).toBeLessThanOrEqual(base * 1.2)
      })
    }
  })

  it("never pauses longer than the maximum", async () => {
    const pauses: number[] = []
    const { db } = fakeDb({
      fail: (label) =>
        label === "ALTER TABLE app.t ADD COLUMN d int"
          ? new ApplyDbError("deadlock detected", "40P01")
          : undefined,
    })
    await executePlan(db, target, plan, {
      ...options,
      timeouts: { attempts: 9 },
      sleep: async (ms) => {
        pauses.push(ms)
      },
    })
    expect(pauses).toHaveLength(8)
    expect(Math.max(...pauses)).toBeLessThanOrEqual(8000)
    expect(pauses.slice(4).every((ms) => ms >= 8000 * 0.8)).toBe(true)
  })

  it("commits on a later attempt after a lock conflict", async () => {
    const { db, log } = fakeDb({
      fail: (label, attempt) =>
        label === "fingerprint" && attempt === 1
          ? new ApplyDbError("lock timeout", "55P03")
          : undefined,
    })
    const outcome = await executePlan(db, target, plan, options)
    expect(outcome).toMatchObject({ status: "committed", attempts: 2 })
    expect(log.filter((l) => l === "COMMIT")).toHaveLength(1)
  })

  it("does not retry a failed step", async () => {
    const { db, log } = fakeDb({
      fail: (label) =>
        label === "ALTER TABLE app.t ADD COLUMN d int"
          ? new ApplyDbError('relation "app.t" does not exist', "42P01")
          : undefined,
    })
    const outcome = await executePlan(db, target, plan, options)
    expect(outcome).toEqual({
      status: "failed",
      attempts: 1,
      diagnostics: [
        expect.objectContaining({
          code: "apply.step-failed",
          severity: "error",
          params: {
            step: "s1",
            sqlstate: "42P01",
            error: 'relation "app.t" does not exist',
          },
        }),
      ],
    })
    expect(log.filter((l) => l === "BEGIN")).toHaveLength(1)
    expect(log.at(-1)).toBe("ROLLBACK")
  })

  it.each(["42P01", "42809"])(
    "reports a locked table that vanished or changed kind (%s) as a changed target",
    async (sqlstate) => {
      const { db, log } = fakeDb({
        fail: (label) =>
          label.startsWith("LOCK TABLE")
            ? new ApplyDbError("gone", sqlstate)
            : undefined,
      })
      const outcome = await executePlan(db, target, plan, options)
      expect(outcome).toEqual({
        status: "refused",
        attempts: 1,
        diagnostics: [
          expect.objectContaining({
            code: "apply.target-changed",
            params: { sections: "relations" },
          }),
        ],
      })
      expect(log.filter((l) => l === "BEGIN")).toHaveLength(1)
      expect(log).not.toContain("fingerprint")
    }
  )

  it("refuses at once when the advisory lock is taken", async () => {
    const pauses: number[] = []
    const { db, log } = fakeDb({ locked: false })
    const outcome = await executePlan(db, target, plan, {
      ...options,
      sleep: async (ms) => {
        pauses.push(ms)
      },
    })
    expect(outcome).toMatchObject({
      status: "refused",
      attempts: 1,
      diagnostics: [{ code: "apply.busy" }],
    })
    expect(pauses).toEqual([])
    expect(log).toEqual(["BEGIN", "try-lock", "ROLLBACK"])
  })

  it("refuses an API role", async () => {
    // План, побудований тією самою роллю API: збіг ролі не рятує
    const { db } = fakeDb({ role: "simetra_user" })
    expect(
      await executePlan(db, target, { ...plan, role: "simetra_user" }, options)
    ).toMatchObject({
      status: "refused",
      diagnostics: [
        { code: "apply.api-role", params: { role: "simetra_user" } },
      ],
    })
  })

  it("refuses a plan off the chain", async () => {
    const { db } = fakeDb()
    expect(
      await executePlan(
        db,
        target,
        { ...plan, fromHash: "a".repeat(64) },
        options
      )
    ).toMatchObject({
      status: "refused",
      diagnostics: [
        {
          code: "apply.chain",
          params: { expected: "a".repeat(64), found: "initial" },
        },
      ],
    })
  })

  it("refuses a fingerprint of another version before BEGIN", async () => {
    const { db, log } = fakeDb()
    const outcome = await executePlan(
      db,
      target,
      { ...plan, targetFingerprint: { ...TARGET, version: 99 } },
      options
    )
    expect(outcome).toMatchObject({
      status: "refused",
      attempts: 0,
      diagnostics: [
        {
          code: "apply.plan-versions",
          params: {
            field: "fingerprintVersion",
            plan: 99,
            current: FINGERPRINT_VERSION,
          },
        },
      ],
    })
    expect(log).toEqual([])
  })

  it("lints and checks permissions before BEGIN", async () => {
    const { db, log } = fakeDb()
    const outcome = await executePlan(
      db,
      target,
      {
        ...plan,
        steps: [
          step("s1", "DROP TABLE app.t CASCADE", { class: "destructive" }),
        ],
        drift: { reason: "drift", sections: ["owner"], paths: [] },
      },
      options
    )
    expect(outcome).toMatchObject({ status: "refused", attempts: 0 })
    expect(
      outcome.diagnostics.map((d) => [d.code, d.params.items ?? d.params.verb])
    ).toEqual([
      ["apply.cascade", "DROP TABLE"],
      ["apply.permission-required", "drift, s1"],
    ])
    expect(log).toEqual([])
  })

  it("does not retry a lost connection and reads the ledger", async () => {
    const applied = fakeDb({
      ledgerHasApply: true,
      fail: (label, attempt) =>
        label === "ledger" && attempt === 1
          ? new ApplyConnectionLost("Connection terminated")
          : undefined,
    })
    const outcome = await executePlan(applied.db, target, plan, options)
    expect(outcome).toMatchObject({
      status: "committed",
      attempts: 1,
      diagnostics: [
        {
          code: "apply.connection-lost",
          severity: "warning",
          params: { outcome: "applied" },
        },
      ],
    })
    expect(applied.log.filter((l) => l === "BEGIN")).toHaveLength(2)
    // Пошук — окремим оператором після блокуючого advisory lock: знімок
    // береться вже після того, як `COMMIT` у дорозі став видимим
    expect(applied.log.slice(-5)).toEqual([
      "BEGIN",
      "lookup-timeouts",
      "lookup-lock",
      "lookup",
      "ROLLBACK",
    ])
    // Межа очікування — `idleInTransactionMs` плюс 30 с
    expect(applied.params["lookup-timeouts"]).toEqual(["90000ms"])
    if (outcome.status !== "committed") throw new Error("committed expected")
    expect(outcome.diagnostics[0]!.params.applyId).toBe(outcome.applyId)
  })

  it("reports not applied when the ledger has no row of this apply", async () => {
    const { db } = fakeDb({
      fail: (label, attempt) =>
        label === "fingerprint" && attempt === 1
          ? new ApplyConnectionLost("Connection terminated")
          : undefined,
    })
    expect(await executePlan(db, target, plan, options)).toMatchObject({
      status: "failed",
      attempts: 1,
      diagnostics: [
        {
          code: "apply.connection-lost",
          severity: "error",
          params: { outcome: "not-applied" },
        },
      ],
    })
  })

  it("reports an unknown outcome when the ledger cannot be read", async () => {
    const { db } = fakeDb({
      fail: (label) =>
        label === "ledger" || label === "lookup"
          ? new ApplyConnectionLost("Connection terminated")
          : undefined,
    })
    expect(await executePlan(db, target, plan, options)).toMatchObject({
      status: "failed",
      diagnostics: [
        { code: "apply.connection-lost", params: { outcome: "unknown" } },
      ],
    })
  })

  it("bounds the lookup wait by the idle-in-transaction timeout", async () => {
    const { db, params } = fakeDb({
      fail: (label, attempt) =>
        label === "ledger" && attempt === 1
          ? new ApplyConnectionLost("Connection terminated")
          : undefined,
    })
    await executePlan(db, target, plan, {
      ...options,
      timeouts: { idleInTransactionMs: 5000 },
    })
    expect(params["lookup-timeouts"]).toEqual(["35000ms"])
  })

  it("reports an unknown outcome with the apply id when the lookup times out", async () => {
    const { db } = fakeDb({
      ledgerHasApply: true,
      fail: (label) =>
        label === "ledger"
          ? new ApplyConnectionLost("Connection terminated")
          : label === "lookup-lock"
            ? new ApplyDbError(
                "canceling statement due to lock timeout",
                "55P03"
              )
            : undefined,
    })
    const outcome = await executePlan(db, target, plan, options)
    expect(outcome).toMatchObject({
      status: "failed",
      attempts: 1,
      diagnostics: [
        { code: "apply.connection-lost", params: { outcome: "unknown" } },
      ],
    })
    const [diagnostic] = outcome.diagnostics
    const applyId = String(diagnostic!.params.applyId)
    expect(applyId).toMatch(/^[0-9a-f-]{36}$/)
    expect(diagnostic!.message).toContain(applyId)
  })

  it("reports an unknown outcome for a ledger row of another format", async () => {
    const { db } = fakeDb({
      ledgerHasApply: true,
      ledgerFormat: 2,
      fail: (label, attempt) =>
        label === "ledger" && attempt === 1
          ? new ApplyConnectionLost("Connection terminated")
          : undefined,
    })
    expect(await executePlan(db, target, plan, options)).toMatchObject({
      status: "failed",
      diagnostics: [
        { code: "apply.connection-lost", params: { outcome: "unknown" } },
      ],
    })
  })

  it("compares the target without owner only in proof mode", async () => {
    const script = {
      targetSections: { ...TARGET.sections, owner: "another-owner" },
    }
    expect(
      await executePlan(fakeDb(script).db, target, plan, {
        ...options,
        mode: "proof",
        planHash: "proof",
      })
    ).toMatchObject({ status: "committed" })
    expect(
      await executePlan(fakeDb(script).db, target, plan, options)
    ).toMatchObject({
      status: "refused",
      diagnostics: [
        { code: "apply.target-changed", params: { sections: "owner" } },
      ],
    })
  })

  it("ignores timeouts given as undefined", async () => {
    const { db, params, log } = fakeDb({
      fail: (label) =>
        label.startsWith("LOCK TABLE")
          ? new ApplyDbError("lock timeout", "55P03")
          : undefined,
    })
    const outcome = await executePlan(db, target, plan, {
      ...options,
      timeouts: {
        lockTimeoutMs: undefined,
        statementTimeoutMs: undefined,
        idleInTransactionMs: undefined,
        attempts: undefined,
        backoffMs: undefined,
      },
    })
    expect(params.timeouts).toEqual(["3000ms", "600000ms", "60000ms"])
    expect(outcome).toMatchObject({ status: "failed", attempts: 5 })
    expect(log.filter((l) => l === "BEGIN")).toHaveLength(5)
  })

  it("does not look in the ledger after a lost rehearsal", async () => {
    const { db, log } = fakeDb({
      ledgerHasApply: true,
      fail: (label) =>
        label === "ledger"
          ? new ApplyConnectionLost("Connection terminated")
          : undefined,
    })
    expect(
      await executePlan(db, target, plan, {
        ...options,
        mode: "rehearse",
        rehearsal: stubRehearsal,
      })
    ).toMatchObject({
      status: "failed",
      diagnostics: [
        { code: "apply.connection-lost", params: { outcome: "not-applied" } },
      ],
    })
    expect(log).not.toContain("lookup")
    expect(log).not.toContain("lookup-lock")
  })

  describe("rehearsal evidence", () => {
    const rehearse = withMode("rehearse")
    /** Звіт із доказів: фази й найдовший оператор рахує `rehearsalReport`. */
    const evidenceOf = (outcome: Awaited<ReturnType<typeof executePlan>>) => {
      if (outcome.status !== "rolledBack")
        throw new Error(`not rolled back: ${outcome.status}`)
      return rehearsalReport(PLAN_HASH, outcome.evidence)
    }

    it("times the statements of the helpers", async () => {
      // Оператори йдуть і з помічників (відбиток, валідатори): їх міряє
      // обгортка транзакції, а не виклики в раннері
      const fake = clocked({}, (sql) =>
        sql.includes("encode(sha256")
          ? 100
          : sql.startsWith("DO $simetra$")
            ? 7
            : 1
      )
      const { durations } = evidenceOf(
        await executePlan(fake.db, target, plan, {
          ...rehearse,
          clock: fake.clock,
        })
      )
      const of = (ms: number) =>
        durations.steps.filter((s) => s.ms === ms).map((s) => s.id)
      // Відбиток цілі — фаза 6, відбиток результату — фаза 17
      expect(of(100)).toEqual([
        expect.stringMatching(/^fingerprint-\d+$/),
        expect.stringMatching(/^verify-\d+$/),
      ])
      expect(of(7)).toEqual([
        expect.stringMatching(/^baseline-\d+$/),
        expect.stringMatching(/^revalidation-\d+$/),
      ])
      const phase = (name: string) =>
        durations.phases.find((p) => p.phase === name)!.ms
      expect(phase("fingerprint")).toBeGreaterThanOrEqual(100)
      expect(phase("baseline")).toBeGreaterThanOrEqual(7)
    })

    it("leaves the extract out of the longest statement", async () => {
      // Витяг двигуна є лише в репетиції: на застосуванні його немає, тож
      // він роздув би тайм-аут застосування; його час — лише у фазі доказу
      const fake = clocked({}, () => 1, 1000)
      const { durations } = evidenceOf(
        await executePlan(fake.db, target, plan, {
          ...rehearse,
          clock: fake.clock,
        })
      )
      expect(durations.longestStatementMs).toBe(1)
      expect(durations.steps.some((s) => s.ms >= 1000)).toBe(false)
      expect(durations.phases.find((p) => p.phase === "proof")).toEqual({
        phase: "proof",
        ms: 1000,
      })
    })

    it("keeps the evidence of the last attempt", async () => {
      // Перша спроба впирається в замок і відкочується: її оператори
      // доказами не стають, і нумерація фаз починається знову
      let attempt = 0
      const fake = clocked(
        {
          fail: (label, n) =>
            n === 1 && label.startsWith("LOCK TABLE")
              ? new ApplyDbError("lock timeout", "55P03")
              : undefined,
        },
        (sql) => {
          if (sql.includes("pg_try_advisory_xact_lock")) attempt++
          return attempt === 1 ? 50 : 5
        }
      )
      const outcome = await executePlan(fake.db, target, plan, {
        ...rehearse,
        clock: fake.clock,
      })
      expect(outcome).toMatchObject({ status: "rolledBack", attempts: 2 })
      const { durations } = evidenceOf(outcome)
      const ids = durations.steps.map((s) => s.id)
      expect(new Set(ids).size).toBe(ids.length)
      expect(durations.steps.every((s) => s.ms === 5)).toBe(true)
      expect(durations.steps.filter((s) => s.id === "advisory-1")).toEqual([
        { id: "advisory-1", ms: 5 },
      ])
    })

    it("has no evidence outside a rehearsal", async () => {
      for (const mode of ["apply", "proof"] as const) {
        const fake = clocked()
        const outcome = await executePlan(fake.db, target, plan, {
          ...withMode(mode),
          clock: fake.clock,
        })
        expect(outcome.status).toBe("committed")
        expect(outcome).not.toHaveProperty("evidence")
      }
    })

    it("never extracts on a successful apply", async () => {
      // Витяг є лише у фазі 18 репетиції й на шляху відмови фази 17, тож
      // тайм-аут оператора не може обірвати успішне застосування на ньому
      const { db, log } = fakeDb()
      const outcome = await executePlan(db, target, plan, options)
      expect(outcome).toMatchObject({ status: "committed", diagnostics: [] })
      expect(log).not.toContain("extract")
    })
  })

  it("passes an unexpected database error through", async () => {
    const { db } = fakeDb({
      fail: (label) =>
        label === "marker"
          ? new ApplyDbError("permission denied for table marker", "42501")
          : undefined,
    })
    await expect(executePlan(db, target, plan, options)).rejects.toThrow(
      ApplyDbError
    )
  })
})
