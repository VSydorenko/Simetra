import { readdir, readFile } from "node:fs/promises"
import { join, resolve, sep } from "node:path"
import {
  buildRuntimeCatalog,
  canonicalSnapshot,
  compile,
  diagnostic,
  loadSqlParser,
  promotionFileName,
  promotionRecordSchema,
  type CompiledModel,
  type ConversionClass,
  type Diagnostic,
  type PromotionRecord,
} from "simetra/compiler"
import { PLATFORM_VERSION } from "simetra/model"
import {
  buildPlan,
  checkPermissions,
  DATA_SETTINGS,
  DRIFT_PERMISSION,
  PERMISSION_KINDS,
  checkOwnerAttributes,
  checkRoles,
  deferredColumns,
  desiredForApply,
  executePlan,
  FINGERPRINT_VERSION,
  LOSS_KINDS,
  lossItems,
  parsePlan,
  parseRehearsal,
  planFileName,
  rehearsalFileName,
  rehearsalRefusals,
  rehearsalReport,
  serializePlan,
  serializeRehearsal,
  verifyPlanHash,
  type ApplyTimeouts,
  type BackfillResult,
  type DeferredTableColumn,
  type DriftReport,
  type EngineDiagnostic,
  type EngineIdentity,
  type EngineSetting,
  type ExecuteOutcome,
  type GroupRules,
  type ImplicitLock,
  type PermissionItem,
  type PermissionKind,
  type PlanArtifact,
  type PlanStep,
  type PromotionInput,
  type PromotionSection,
  type RehearsalReport,
  type RightsOrphans,
  type RowCheck,
  type RowCount,
  type RowAccess,
  type RowFindings,
  type RowInfo,
  type TableLock,
  readApplyState,
  readShadowEnvironment,
} from "simetra/schema"
import { z } from "zod"
import { failureDiagnostics, withDatabase } from "../io/database"
import { readMetadataDir } from "../io/metadata-dir"
import { renderApply, renderPlan } from "../io/report"
import { UsageError } from "../io/usage-error"
import { fromEngine, hasErrors, loadEngine, required } from "./database-tools"
import {
  checkCopyEnv,
  openRehearsalCopy,
  type ApplyCopy,
  type RehearsalCopy,
} from "./rehearsal-copy"
import { defineTool, PLANS_DIR, type RunOutcome } from "./types"

/**
 * Промоція, яку план несе: що стає чим, і що людина
 * дозволяє. Таблиці — структурно, як у секції артефакту: ім'я з крапкою
 * рядок `schema.name` зробив би неоднозначним.
 */
export interface PlanPromotion {
  objectId: string
  kind: PromotionRecord["kind"]
  /** Ім'я об'єкта в метаданих після промоції. */
  name: string
  recordHash: string
  /** Перейменування таблиць одиниці; схема та сама. */
  tables: { schema: string; from: string; to: string }[]
  columns: PromotionSection["columns"]
  canonicalNames: PromotionSection["canonicalNames"]
  /** Кроки даних за таблицями: їх людина переглядає разом із `repair:`. */
  data: PromotionSection["data"]
}

/**
 * Крок плану для перегляду; клас конверсії — лише біля кроку видалення,
 * факти заповнення — лише біля кроку заповнення.
 */
export type PlanDataStep = Pick<
  PlanStep,
  "id" | "origin" | "class" | "lockClass" | "sql" | "backfill"
> & { conversion?: ConversionClass }

/**
 * Відкладена колонка перенесеної таблиці (спека промоції §5): її немає в
 * метаданих, але план її не прибирає й на читання не відкриває.
 */
export interface PlanDeferredColumn {
  schema: string
  table: string
  column: string
  type: string
  /** Стара назва: лише колонки цього переходу, і лише коли назва міняється. */
  was?: string
  /** Колонку не бере жоден реквізит чи вираз: лише колонки цього переходу. */
  unused?: true
}

/** Те з артефакту, що людина чи агент переглядає перед `apply`. */
export interface PlanData {
  /** Шлях артефакту відносно кореня проєкту — вхід `plan` для `apply`. */
  file: string
  planHash: string
  fromHash: string | null
  toHash: string
  drift: DriftReport | null
  promotion: PlanPromotion | null
  steps: PlanDataStep[]
  /** Що раннер блокує наперед, до кроків: вихідні імена з режимом. */
  locks: TableLock[]
  /**
   * Таблиці, які роль не може заблокувати наперед: замок бере сам крок
   * (спека промоції §7.2). Показуються, щоб замок не був мовчазним.
   */
  implicitLocks: ImplicitLock[]
  requiredPermissions: string[]
  /** Пункти `access:`, `delete:`, `update:`, `remove:`, `repair:` з переліками. */
  permissionItems: PermissionItem[]
  /**
   * Як раннер бере `plpgsql_check` (спека промоції §7.2): `transient` —
   * ставить на час перевірки й відкочує.
   */
  plpgsqlCheck: PlanArtifact["plpgsqlCheck"]
  /**
   * Повний перелік сиріт прав цілі: з нього складають пакет очистки
   * (`docs/architecture/rights-administration.md` «Розгортання: перевірки
   * плану»).
   */
  rightsOrphans: RightsOrphans
  deferredColumns: PlanDeferredColumn[]
  /**
   * Звірка рядків таблиць, які план переносить (спека промоції §8.2); поле є
   * лише з ними. `query` — у назвах цілі, його людина виконує сама.
   */
  rowChecks?: {
    /** Налаштування, під якими запити дають той самий список, що й звірка. */
    settings: readonly EngineSetting[]
    checks: (Omit<RowCheck, "data" | "sql" | "rest"> & {
      query: string | null
    })[]
  }
  /**
   * Старі правила таблиць, які план переносить (спека промоції §8.1): перелік,
   * що просить згоди, і підсумок; поле є лише з ними.
   */
  groupRules?: GroupRules
  /**
   * Чи стартують після застосування хости з каталогом попереднього
   * застосування (ADR-0159): оператор бачить це до `apply`.
   */
  hostCompatibility: PlanArtifact["hostCompatibility"]
}

/**
 * План, якому нічого застосовувати: артефакту немає, але сироти прав цілі
 * клієнт отримує саме так — повторним планом після застосування
 * (`docs/architecture/rights-administration.md` «Розгортання: перевірки
 * плану»).
 */
export interface UnchangedPlanData {
  unchanged: true
  rightsOrphans: RightsOrphans
  deferredColumns: PlanDeferredColumn[]
}

/** Результат колбека `withDatabase`: застосування або відмова бажаної тіні. */
type ApplyRun =
  | {
      outcome: ExecuteOutcome
      /** Діагностики бажаної тіні репетиції (зокрема невидалена тінь). */
      shadow?: EngineDiagnostic[]
    }
  | { shadowFailed: EngineDiagnostic[] }
  | { rolesRefused: EngineDiagnostic[] }

/** Вада рядків разом із запитом решти в назвах цілі. */
export type ApplyRowFinding = RowFindings["findings"][number] & {
  /** `null` — «не вміщається»: вираз падає на першому такому рядку. */
  query: string | null
}

/** «До відома» разом із запитом решти в назвах цілі. */
export type ApplyRowInfo = RowInfo & { query: string | null }

/**
 * Список звірки репетиції групи (спека промоції §8.2). Єдине місце виводу, де
 * є значення й ключі рядків.
 */
export interface ApplyRows {
  notChecked: RowFindings["notChecked"]
  findings: ApplyRowFinding[]
  /** Що перехід міняє з волі розробника: ні згоди, ні виправлення не просить. */
  info: ApplyRowInfo[]
  /** Скільки таблиць групи мали рядки, тобто були перевірені. */
  checked: number
  /** Налаштування, під якими запити дають той самий список, що й звірка. */
  settings: readonly EngineSetting[]
  /** Пункти, яких попросить застосування: самого плану й `loss:`. */
  allow: string[]
}

export interface ApplyData {
  /** `refused` і `failed` — лише репетиція групи: чому, кажуть діагностики. */
  status: "committed" | "rolledBack" | "refused" | "failed"
  attempts: number
  /**
   * Звіт успішної репетиції в `plans/` відносно кореня проєкту; `null` —
   * застосування чи репетиція, звіту якої не записано.
   */
  report: string | null
  /**
   * Кроки заповнення перед `NOT NULL` (платформна спека §6.6): фактичний
   * `rowCount` поруч із кількістю `NULL` на плані. Порожньо — кроків
   * заповнення немає або після обриву з'єднання лічильники невідомі.
   */
  backfills: BackfillResult[]
  /** Звіт сумісності хостів застосованого плану — той, що показав `plan`. */
  hostCompatibility: PlanArtifact["hostCompatibility"]
  /** Лише репетиція групи: на якій копії вона йшла. */
  copy?: ApplyCopy
  /** Лише репетиція групи. */
  rows?: ApplyRows
  /**
   * Лише репетиція групи: хто побачить більше чи менше рядків (спека промоції
   * §8.4). Людей більше ніде немає: ні у звіті, ні в діагностиках.
   */
  access?: RowAccess
  /** Лише застосування групи: погоджені втрати, без значень і ключів. */
  losses?: RowCount[]
}

/** Довше значення старого рядка обрізається: у списку воно лише прикмета. */
const SHOWN_VALUE_LENGTH = 120

function shortened(value: unknown): unknown {
  const text = typeof value === "string" ? value : JSON.stringify(value)
  return text.length <= SHOWN_VALUE_LENGTH
    ? value
    : `${text.slice(0, SHOWN_VALUE_LENGTH)}… (truncated, ${text.length} characters)`
}

function applyRows(artifact: PlanArtifact, rows: RowFindings): ApplyRows {
  const identity = (
    c: Omit<RowCount, "rows" | "kind"> & { kind: string }
  ): string =>
    JSON.stringify([c.kind, c.schema, c.table, c.columns, c.rule ?? null])
  const { checks, info } = artifact.groupRows!
  const queries = new Map(
    [...checks, ...info].map((c) => [
      identity({ ...c, schema: c.table.schema, table: c.table.name }),
      c.rest,
    ])
  )
  const printed = <T extends RowFindings["findings"][number] | RowInfo>(
    f: T
  ) => ({
    ...f,
    examples: f.examples.map(({ key, was }) => ({
      key,
      was: Object.fromEntries(
        Object.entries(was).map(([name, value]) => [name, shortened(value)])
      ),
    })),
    query: queries.get(identity(f)) ?? null,
  })
  const losses = rows.findings.filter((f) =>
    (LOSS_KINDS as readonly string[]).includes(f.kind)
  )
  return {
    notChecked: rows.notChecked,
    // Звірка рядків буває лише в плану з групою
    checked: artifact.group!.tables.length - rows.notChecked.length,
    findings: rows.findings.map(printed),
    info: rows.info.map(printed),
    settings: DATA_SETTINGS,
    allow: [
      ...artifact.requiredPermissions,
      ...lossItems(losses).map((i) => i.token),
    ],
  }
}

/**
 * Пул лише на виклик: інструменти без застосування не тягнуть `pg`, як і
 * двигун у `loadEngine`.
 */
async function applyDatabase(o: { readOnly: boolean }) {
  const { createApplyDatabase } = await import("../schema-engine")
  return createApplyDatabase(o)
}

const refusedWith = <D>(
  diagnostics: Diagnostic[]
): RunOutcome<D, "artifact"> => ({
  ok: false,
  changes: [],
  diagnostics,
})

function planPromotion(
  section: PromotionSection,
  model: CompiledModel
): PlanPromotion {
  const { record } = section
  // Ім'я — з метаданих, з якими план побудовано: запис несе лише id, а
  // людина впізнає об'єкт за іменем
  const object = model.objects.find((o) => o.id === record.objectId)
  return {
    objectId: record.objectId,
    kind: record.kind,
    name: object?.name ?? record.objectId,
    recordHash: section.recordHash,
    tables: record.tables.map(({ schema, from, to }) => ({ schema, from, to })),
    columns: section.columns,
    canonicalNames: section.canonicalNames,
    data: section.data,
  }
}

const planDeferred = (
  columns: readonly DeferredTableColumn[]
): PlanDeferredColumn[] =>
  columns.map(({ column, ...rest }) => ({
    ...rest,
    column: column.name,
    type: column.type,
  }))

export function planData(
  file: string,
  artifact: PlanArtifact,
  model: CompiledModel,
  rightsOrphans: RightsOrphans,
  deferred: readonly DeferredTableColumn[]
): PlanData {
  const conversions = new Map(
    (artifact.promotion?.conversions ?? []).map((c) => [c.step, c.class])
  )
  return {
    file,
    planHash: artifact.planHash,
    fromHash: artifact.fromHash,
    toHash: artifact.toHash,
    drift: artifact.drift,
    promotion:
      artifact.promotion === null
        ? null
        : planPromotion(artifact.promotion, model),
    steps: artifact.steps.map(
      ({ id, origin, class: cls, lockClass, sql, backfill }) => {
        const conversion = conversions.get(id)
        return {
          id,
          origin,
          class: cls,
          lockClass,
          sql,
          ...(conversion === undefined ? {} : { conversion }),
          ...(backfill === undefined ? {} : { backfill }),
        }
      }
    ),
    locks: artifact.locks,
    implicitLocks: artifact.implicitLocks,
    requiredPermissions: artifact.requiredPermissions,
    permissionItems: artifact.permissionItems,
    plpgsqlCheck: artifact.plpgsqlCheck,
    rightsOrphans,
    deferredColumns: planDeferred(deferred),
    ...(artifact.groupRows === null
      ? {}
      : {
          rowChecks: {
            settings: DATA_SETTINGS,
            checks: artifact.groupRows.checks.map(
              ({ kind, table, columns, rule, period, length, rest }) => ({
                kind,
                table,
                columns,
                ...(rule === undefined ? {} : { rule }),
                ...(period === undefined ? {} : { period }),
                ...(length === undefined ? {} : { length }),
                query: rest,
              })
            ),
          },
        }),
    ...(artifact.groupRules === null
      ? {}
      : { groupRules: artifact.groupRules }),
    hostCompatibility: artifact.hostCompatibility,
  }
}

/** Суфікс файлу запису промоції в `plans/` (`promotionFileName`). */
const RECORD_SUFFIX = promotionFileName("")

/**
 * Записи промоції з `plans/` кореня (спека промоції §7.1), строго: файл, що
 * не розбирається схемою чи названий не за своїм `objectId`, — відмова плану
 * `plan.promotion-record-invalid`, а не пропуск. Пропущений запис перетворив
 * би промоцію на «запису немає», а вгаданий — на чужий намір. Порядок — за
 * іменем файлу: план детермінований незалежно від файлової системи.
 */
export async function readPromotionRecords(
  root: string
): Promise<
  | { ok: true; records: PromotionInput[] }
  | { ok: false; diagnostic: Diagnostic }
> {
  let names: string[]
  try {
    names = await readdir(join(root, PLANS_DIR))
  } catch (error) {
    // Без `plans/` записів немає: це звичайний проєкт без промоції
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { ok: true, records: [] }
    throw error
  }
  const records: PromotionInput[] = []
  for (const name of names.filter((n) => n.endsWith(RECORD_SUFFIX)).sort()) {
    const file = `${PLANS_DIR}/${name}`
    const invalid = (detail: string) => ({
      ok: false as const,
      diagnostic: diagnostic("plan.promotion-record-invalid", "", "", {
        file,
        detail,
      }),
    })
    // Нечитний файл (тека з таким іменем, немає доступу) — той самий
    // зіпсований запис: пропуск чи сирий виняток сховали б намір промоції
    let text: string
    try {
      text = await readFile(join(root, file), "utf8")
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === undefined) throw error
      return invalid(`the file could not be read (${code})`)
    }
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch (error) {
      if (error instanceof SyntaxError) return invalid(error.message)
      throw error
    }
    const parsed = promotionRecordSchema.safeParse(json)
    if (!parsed.success)
      return invalid(
        parsed.error.issues
          .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
          .join("; ")
      )
    const record = parsed.data
    if (promotionFileName(record.objectId) !== name)
      return invalid(
        `the record is for object ${record.objectId}, so its file is ${PLANS_DIR}/${promotionFileName(record.objectId)}`
      )
    records.push({ record, file })
  }
  return { ok: true, records }
}

export const planTool = defineTool({
  name: "plan",
  description:
    "Plan applying the metadata to the live database: drift gate, steps with classes and lock levels, proof on a copy of the current state. Writes plans/<from>-<to>.plan.json next to the metadata directory and nothing else; the database is only read.",
  input: z.strictObject({}),
  files: "artifact",
  database: "read",
  data: "none",
  destructive: false,
  async run({
    dir,
    root,
    database,
  }): Promise<RunOutcome<PlanData | UnchangedPlanData, "artifact">> {
    const compiled = await compile(await readMetadataDir(dir))
    const model = compiled.model
    if (model === undefined) return refusedWith(compiled.diagnostics)
    // Записи — до підключення: невалідний файл не відкриває пулів
    const promotions = await readPromotionRecords(root)
    if (!promotions.ok)
      return refusedWith([...compiled.diagnostics, promotions.diagnostic])
    const engine = await loadEngine()
    // Ціль і тіні лише читаються; пише тільки прогін-доказ у жертовну копію
    const dbs = {
      reader: await applyDatabase({ readOnly: true }),
      scratch: await applyDatabase({ readOnly: false }),
    }
    const built = await withDatabase(required(database), "plan", (db) =>
      buildPlan(engine, dbs, model, { target: db.target }, promotions.records)
    )
    if (!built.ok)
      return refusedWith([
        ...compiled.diagnostics,
        ...failureDiagnostics(built),
      ])
    const outcome = built.value
    const diagnostics = [
      ...compiled.diagnostics,
      ...outcome.diagnostics.map(fromEngine),
    ]
    switch (outcome.status) {
      case "refused":
        return refusedWith(diagnostics)
      // Нічого застосовувати — артефакту немає
      case "unchanged":
        return {
          ok: !hasErrors(diagnostics),
          changes: [],
          diagnostics,
          artifacts: [],
          data: {
            unchanged: true,
            rightsOrphans: outcome.rightsOrphans,
            deferredColumns: planDeferred(outcome.deferred),
          },
        }
      case "planned": {
        const { artifact } = outcome
        const file = `${PLANS_DIR}/${planFileName(artifact.fromHash, artifact.toHash)}`
        return {
          ok: !hasErrors(diagnostics),
          changes: [],
          diagnostics,
          artifacts: [{ path: file, content: serializePlan(artifact) }],
          data: planData(
            file,
            artifact,
            model,
            outcome.rightsOrphans,
            outcome.deferred
          ),
        }
      }
    }
  },
  present: {
    text: (data, v) =>
      renderPlan(data, v.report, { ok: v.ok, written: v.written }),
  },
})

const engineLabel = (e: EngineIdentity): string => `${e.name} ${e.version}`

/** Перші 12 hex-символів, як у імені файлу плану. */
const short = (hash: string): string => hash.slice(0, 12)

/** Читає файл плану з `plans/` кореня; поза ним — помилка використання. */
async function readPlanFile(root: string, plan: string): Promise<string> {
  const path = resolve(root, plan)
  if (!path.startsWith(resolve(root, PLANS_DIR) + sep))
    throw new UsageError(
      `The plan file must be under ${PLANS_DIR}/, given relative to the project root (the directory that contains the metadata directory), not to the current directory: ${plan}. Nothing changed.`
    )
  try {
    return await readFile(path, "utf8")
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "EISDIR")
      throw new UsageError(`Plan file not found: ${plan}. Nothing changed.`)
    throw error
  }
}

/**
 * Текст звіту репетиції з `plans/`; файлу немає — `undefined`, і раннер
 * відмовить `apply.rehearsal-required`. Тека на місці звіту — те саме, що
 * його немає, як у `readPlanFile`: звіту там нема, а сирий EISDIR людині
 * нічого не скаже.
 */
async function readReport(
  root: string,
  file: string
): Promise<string | undefined> {
  try {
    return await readFile(join(root, file), "utf8")
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "EISDIR") return undefined
    throw error
  }
}

/**
 * Версії, з якими план побудовано й доведено, мусять бути поточними: інакше
 * кроки чи відбитки значать інше (платформна спека §6.10). Формат файлу звіряє
 * вже `parsePlan`.
 */
function versionMismatches(
  artifact: PlanArtifact,
  engine: EngineIdentity
): Diagnostic[] {
  const pairs: [string, string | number, string | number][] = [
    ["fingerprintVersion", artifact.fingerprintVersion, FINGERPRINT_VERSION],
    ["platformVersion", artifact.platformVersion, PLATFORM_VERSION],
    ["engine", engineLabel(artifact.engine), engineLabel(engine)],
  ]
  return pairs
    .filter(([, plan, current]) => plan !== current)
    .map(([field, plan, current]) =>
      diagnostic("apply.plan-versions", "", "", { field, plan, current })
    )
}

const timeoutMs = z.number().int().positive()

/**
 * Форми пунктів `allow` для опису поля. `Record` за видом: новий вид спільного
 * переліку без форми тут не скомпілюється.
 */
const ALLOW_FORMS: Readonly<Record<PermissionKind, readonly string[]>> = {
  "access:": [
    "access:<schema>.<relation>",
    "access:function:<schema>.<name>",
    "access:schema:<name>",
    "access:type:<schema>.<name>",
    "access:fullAccess:<hash>",
  ],
  "delete:": ["delete:<schema>.<table>.<constraint>"],
  "update:": ["update:<schema>.<table>.<constraint>"],
  "remove:": ["remove:<schema>.<table>"],
  "repair:": ["repair:<schema>.<table>"],
  "loss:": ["loss:<schema>.<table>.<column>"],
}

/**
 * Id кроку, дрейф чи пункт виду зі спільного переліку плану. Хвіст — будь-які
 * символи, і перенос рядка теж: ім'я в лапках його містить, а схема артефакту
 * такий пункт приймає.
 */
const ALLOW_ITEM = new RegExp(
  `^(?:s[1-9][0-9]*|${DRIFT_PERMISSION}|(?:${PERMISSION_KINDS.join("|")})[\\s\\S]+)$`
)

export const applyTool = defineTool({
  name: "apply",
  description:
    "Apply a reviewed plan file to the live database in one transaction, or rehearse it (rolled back; still takes the plan's locks). A table group is rehearsed on a copy, and the target is only read: a temporary one, made in Docker here and removed, or yours (`copyUrlEnv`). Do not change the target's schema while copying. A rehearsal also proves the resulting state and writes a report to plans/<from>-<to>.rehearsal.json. Needs the plan's hash and, in `allow`, every item the plan lists. A promotion and a table group also need a valid report of a rehearsal on a copy with data, and a group its `loss:` items.",
  input: z.strictObject({
    plan: z.string().min(1).meta({
      description:
        "Plan file from `plan`, relative to the project root: plans/….plan.json.",
    }),
    planHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .meta({ description: "planHash of the reviewed plan." }),
    allow: z
      .array(z.string().regex(ALLOW_ITEM))
      .optional()
      .meta({
        description: `Plan items to permit: step ids (s1, s2, …), ${DRIFT_PERMISSION}, ${PERMISSION_KINDS.flatMap((kind) => ALLOW_FORMS[kind]).join(", ")}.`,
      }),
    rehearse: z.boolean().optional(),
    copyUrlEnv: z.string().optional().meta({
      description:
        "Group rehearsal only: name of the environment variable with the address of your own copy of the target.",
    }),
    lockTimeoutMs: timeoutMs.optional(),
    statementTimeoutMs: timeoutMs.optional(),
  }),
  files: "artifact",
  database: "write",
  data: "none",
  destructive: true,
  async run(
    { dir, root, database, env, signal },
    input
  ): Promise<RunOutcome<ApplyData, "artifact">> {
    // 1–2. Артефакт лише з `plans/` і лише строгий
    const parsed = parsePlan(await readPlanFile(root, input.plan))
    // План іншого формату — чинний файл старої платформи: відмова з порадою
    // побудувати план наново, а не «це не файл плану»
    if (!parsed.ok && parsed.reason === "format")
      return refusedWith([fromEngine(parsed.diagnostic)])
    if (!parsed.ok)
      throw new UsageError(
        `${input.plan} is not a plan file: ${parsed.message}. Nothing changed.`
      )
    const { artifact } = parsed

    // 3. Застосовується лише показаний план: і файл, і підтверджений хеш
    if (
      !(await verifyPlanHash(artifact)) ||
      artifact.planHash !== input.planHash
    )
      return refusedWith([
        diagnostic("apply.plan-hash", "", "", {
          file: input.plan,
          planHash: input.planHash,
        }),
      ])

    // 4. Версії формату, відбитка, платформи й двигуна
    const engine = await loadEngine()
    const versions = versionMismatches(artifact, engine.identity)
    if (versions.length > 0) return refusedWith(versions)

    // 5. Метадані не змінилися після планування
    const compiled = await compile(await readMetadataDir(dir))
    const model = compiled.model
    if (model === undefined) return refusedWith(compiled.diagnostics)
    if (model.hash !== artifact.toHash)
      return refusedWith([
        diagnostic("apply.plan-stale", "", "", {
          plan: short(artifact.toHash),
          current: short(model.hash),
        }),
      ])

    // 5a. Копія — лише для репетиції групи. Мовчки проігнорована адреса
    // пустила б репетицію іншого плану на саму ціль
    const groupRehearsal = input.rehearse === true && artifact.group !== null
    if (input.copyUrlEnv !== undefined) {
      checkCopyEnv(input.copyUrlEnv)
      if (!groupRehearsal)
        throw new UsageError(
          "--copy-url-env (copyUrlEnv in MCP) does not apply here. Rule: it names your copy of the target only for the rehearsal of a plan that moves a table group. Fix: leave it out; to rehearse another plan on a copy, put the address of the copy in the variable of the database itself (--database-url-env). Nothing changed."
        )
    }

    // 6. Дозволи — до підключення: відмова не відкриває пулу запису
    const allow = input.allow ?? []
    // Пункти дозволу — з поля артефакту під хешем (платформна спека §6.6);
    // раннер перевіряє їх знову
    const refusedPermissions = (loss: readonly PermissionItem[]) =>
      checkPermissions(
        {
          steps: artifact.steps,
          drift: artifact.drift,
          permissionItems: [...artifact.permissionItems, ...loss],
        },
        allow
      ).map(fromEngine)
    // Застосування групи судиться пізніше: пункти `loss:` дає звіт
    const groupApply = input.rehearse !== true && artifact.group !== null
    if (!groupApply) {
      const refusals = refusedPermissions([])
      if (refusals.length > 0) return refusedWith(refusals)
    }

    // 6a. Звіт репетиції — лише застосування промоції чи групи (спека промоції
    // §8), до підключення. Звіт іншого формату — «застарів, повтори
    // репетицію»: строгий тип його не пропустить. Чинність щодо плану,
    // сервера, ledger і таблиць звіряє раннер: він не довіряє інструменту
    let report: RehearsalReport | undefined
    if (
      input.rehearse !== true &&
      (artifact.promotion !== null || artifact.group !== null)
    ) {
      const file = `${PLANS_DIR}/${rehearsalFileName(artifact.fromHash, artifact.toHash)}`
      const text = await readReport(root, file)
      if (text !== undefined) {
        const parsed = parseRehearsal(text)
        if (!parsed.ok && parsed.reason === "format")
          return refusedWith([
            diagnostic("apply.rehearsal-stale", "", "", { reason: "format" }),
          ])
        if (!parsed.ok)
          throw new UsageError(
            `${file} is not a rehearsal report: ${parsed.message}. Nothing changed.`
          )
        report = parsed.report
      }
    }

    // 6b. Дозволи застосування групи — з кількостями звіту; без чинного звіту
    // судити нічого, як і в раннері
    if (groupApply) {
      const stale = rehearsalRefusals(artifact, input.planHash, report)
      if (stale.length > 0) return refusedWith(stale.map(fromEngine))
      const refusals = refusedPermissions(lossItems(report!.losses))
      if (refusals.length > 0) return refusedWith(refusals)
    }

    // 7. Лише тут відкривається пул, що може писати в ціль. Тайм-аути — лише
    // задані: явний `undefined` не має перекривати типове значення раннера
    const timeouts: Partial<ApplyTimeouts> = {
      ...(input.lockTimeoutMs === undefined
        ? {}
        : { lockTimeoutMs: input.lockTimeoutMs }),
      ...(input.statementTimeoutMs === undefined
        ? {}
        : { statementTimeoutMs: input.statementTimeoutMs }),
    }
    const writer = await applyDatabase({ readOnly: false })
    const base = {
      planHash: artifact.planHash,
      allow,
      snapshot: canonicalSnapshot(model),
      runtimeCatalog: buildRuntimeCatalog(model),
      timeouts,
    }
    // 7a. Група на самій цілі не репетирує: далі «база» — це копія
    let copy: RehearsalCopy | undefined
    if (groupRehearsal) {
      const opened = await openRehearsalCopy({
        database: required(database),
        env,
        artifact,
        copyUrlEnv: input.copyUrlEnv,
        signal,
      })
      if (!opened.ok) return refusedWith(opened.diagnostics)
      copy = opened.copy
    }
    const warnings = copy?.warnings ?? []
    const executed = await withDatabase(
      copy?.resource ?? required(database),
      "apply",
      async (db): Promise<ApplyRun> => {
        if (input.rehearse !== true)
          return {
            outcome: await executePlan(writer, db.target, artifact, {
              ...base,
              mode: "apply",
              ...(report === undefined ? {} : { report }),
            }),
          }
        // Репетиція доводить стан повним планом двигуна на тому самому
        // з'єднанні, тож бажану тінь будують до відкриття транзакції цілі
        // (спека промоції §7.2): під замками плану її не будують
        // Роль без BYPASSRLS — відмова до платформних ролей і до створення тіні
        const { ownerGate, state } = await (
          await applyDatabase({ readOnly: true })
        ).transaction(db.target, "rollback", async (tx) => ({
          ownerGate: await checkOwnerAttributes(tx),
          state: await readApplyState(tx),
        }))
        if (ownerGate !== undefined) return { rolesRefused: [ownerGate] }
        if (state.status === "corrupt")
          return { rolesRefused: [state.diagnostic] }
        // Marker ще описує таблиці групи старими: відкладене ними каже артефакт
        const desired = await desiredForApply(
          model,
          deferredColumns(state, model, artifact.group ?? undefined)
        )
        // Усі ролі гранту бажаного SQL — до тіні, як у плані (спека designer §3.2)
        const roles = await checkRoles(
          await applyDatabase({ readOnly: true }),
          db.target,
          desired.sql,
          model.policyFunctions,
          await loadSqlParser()
        )
        if (roles.refusal !== undefined) return { rolesRefused: roles.refusal }
        // Функції тригерів провайдера поза межею — у тінь до засіву, як у плані
        const seeds = await (
          await applyDatabase({ readOnly: true })
        ).transaction(db.target, "rollback", (tx) =>
          readShadowEnvironment(tx, artifact.scope)
        )
        if (!seeds.ok) return { shadowFailed: seeds.diagnostics }
        const shadow = await engine.withDesiredShadow(
          { target: db.target, environment: seeds.statements },
          desired.sql,
          artifact.scope,
          (shadowDb) => engine.extract(shadowDb, artifact.scope)
        )
        if (shadow.status === "shadow-failed")
          return { shadowFailed: shadow.diagnostics }
        return {
          outcome: await executePlan(writer, db.target, artifact, {
            ...base,
            mode: "rehearse",
            rehearsal: { engine, desired: shadow.value.catalog },
          }),
          shadow: shadow.diagnostics,
        }
      }
    ).finally(() => copy?.close())
    /** Відмова на копії несе й те, чого копія не мала: причина буває саме там. */
    const refusedOnCopy = (found: Diagnostic[]) => ({
      ...refusedWith<ApplyData>([...warnings, ...found]),
      ...(copy === undefined
        ? {}
        : {
            data: {
              status: "refused" as const,
              attempts: 0,
              report: null,
              backfills: [],
              hostCompatibility: artifact.hostCompatibility,
              copy: copy.about,
            },
          }),
    })
    if (!executed.ok) return refusedOnCopy(failureDiagnostics(executed))
    if ("shadowFailed" in executed.value)
      return refusedOnCopy(executed.value.shadowFailed.map(fromEngine))
    if ("rolesRefused" in executed.value)
      return refusedOnCopy(executed.value.rolesRefused.map(fromEngine))
    const outcome = executed.value.outcome
    // Діагностики тіні — у результаті, як у плані: невидалена тінь
    // (`engine.shadow-drop-failed`) не губиться між тінню й виконанням
    const diagnostics = [
      ...warnings,
      ...[...(executed.value.shadow ?? []), ...outcome.diagnostics].map(
        fromEngine
      ),
    ]
    const ok = !hasErrors(diagnostics)
    const judged =
      outcome.status !== "committed" && outcome.rows !== undefined
        ? { rows: applyRows(artifact, outcome.rows) }
        : {}
    const onCopy = copy === undefined ? {} : { copy: copy.about }
    switch (outcome.status) {
      case "committed":
        return {
          ok,
          changes: [],
          diagnostics,
          data: {
            status: outcome.status,
            attempts: outcome.attempts,
            report: null,
            backfills: outcome.backfills ?? [],
            hostCompatibility: artifact.hostCompatibility,
            ...(outcome.losses === undefined ? {} : { losses: outcome.losses }),
          },
        }
      // Звіт успішної репетиції — поруч із файлом плану (спека промоції
      // §8); пише його `invoke`, як і план. Результат з помилками
      // `invoke` не пише, тож і шлях тоді не називаємо
      case "rolledBack": {
        const report = `${PLANS_DIR}/${rehearsalFileName(artifact.fromHash, artifact.toHash)}`
        return {
          ok,
          changes: [],
          diagnostics,
          data: {
            status: outcome.status,
            attempts: outcome.attempts,
            report: ok ? report : null,
            // Звіт репетиції лічить лише фактичне; план — з артефакту
            backfills: outcome.evidence.backfills.map((b) => {
              const facts = artifact.steps.find(
                (s) => s.id === b.step
              )?.backfill
              // Доказ назвав крок без фактів заповнення — зламаний конвеєр,
              // а не нуль рядків на плані
              if (facts === undefined)
                throw new Error(
                  `rehearsal evidence names ${b.step}, which is not a backfill step of the plan`
                )
              return {
                ...b,
                rowsAtPlan: facts.rowsAtPlan,
                ...(facts.folder?.rows === "folders"
                  ? { cleared: true as const }
                  : {}),
              }
            }),
            hostCompatibility: artifact.hostCompatibility,
            ...onCopy,
            ...judged,
            ...(outcome.access === undefined ? {} : { access: outcome.access }),
          },
          artifacts: ok
            ? [
                {
                  path: report,
                  content: serializeRehearsal(
                    rehearsalReport(artifact.planHash, outcome.evidence)
                  ),
                },
              ]
            : [],
        }
      }
      // Відмова звірки — саме те, заради чого репетиція: список іде з нею
      case "refused":
      case "failed":
        return {
          ...refusedWith<ApplyData>(diagnostics),
          ...(judged.rows === undefined && copy === undefined
            ? {}
            : {
                data: {
                  status: outcome.status,
                  attempts: outcome.attempts,
                  report: null,
                  backfills: [],
                  hostCompatibility: artifact.hostCompatibility,
                  ...onCopy,
                  ...judged,
                },
              }),
        }
    }
  },
  present: {
    text: (data, v) => renderApply(data, v.diagnostics, v.report, v.channel),
  },
})
