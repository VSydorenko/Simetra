import {
  sqlLiteral,
  type Diagnostic,
  type Explanation,
  type FunctionExplanation,
  type PromotionRecord,
} from "simetra/compiler"
import { quoteIdent } from "simetra/model"
import {
  LOCK_MODE_SQL,
  type AccessSubject,
  type EngineSetting,
  type RowAccess,
  type RowCheck,
  type RowCount,
  type RowFinding,
  type RowInfo,
} from "simetra/schema"
import {
  groupSummaryText,
  LOST_RULES_HEADER,
  removalItems,
  removalReport,
} from "simetra/schema"
import type { ApplyCopy } from "../tools/rehearsal-copy"
import { printableJson } from "./printable-json"
import type {
  ApplyData,
  ApplyRowFinding,
  ApplyRows,
  PlanData,
  PlanPromotion,
  UnchangedPlanData,
} from "../tools/apply-tools"
import type { DiffData } from "../tools/database-tools"
import type { PresentationView } from "../tools/types"

export interface ReportOptions {
  dir: string
  format: "text" | "json"
}

export function formatDiagnostics(
  items: readonly Diagnostic[],
  { dir, format }: ReportOptions
): string {
  if (format === "json") {
    return JSON.stringify(
      items.map((d) => ({ ...d, dir })),
      null,
      2
    )
  }
  const lines: string[] = []
  for (const d of items) {
    lines.push(`${placeOf(d, dir)} ${d.severity} ${d.code} ${d.message}`)
    if (d.hint !== undefined) lines.push(`  hint: ${d.hint}`)
  }
  lines.push(...closedCallSummary(items))
  const errors = items.filter((d) => d.severity === "error").length
  lines.push(`${errors} error(s), ${items.length - errors} warning(s)`)
  return lines.join("\n")
}

/**
 * Зведення «функція → скільки викликів» для `sql.closed-function-call`:
 * діагностика — на кожного викликача, а виправляють функцію, тож за сотнею
 * рядків не видно, що функцій кілька.
 */
function closedCallSummary(items: readonly Diagnostic[]): string[] {
  const calls = new Map<string, number>()
  for (const d of items) {
    if (d.code !== "sql.closed-function-call") continue
    const name = String(d.params?.function)
    calls.set(name, (calls.get(name) ?? 0) + 1)
  }
  if (![...calls.values()].some((n) => n > 1)) return []
  return [
    "sql.closed-function-call by function:",
    ...[...calls]
      .sort(([a, n], [b, m]) => m - n || (a < b ? -1 : 1))
      .map(([name, count]) => `  ${name}: ${count} call(s)`),
  ]
}

/**
 * Місце діагностики в тексті. Позиція друкується лише тоді, коли вона є:
 * діагностика без файлу (вхід операції загалом) чи файлу, якого немає в
 * теці, отримала б фальшиве `:1:1`, а читач шукав би там неіснуючу причину.
 */
function placeOf(d: Diagnostic, dir: string): string {
  if (d.file === "") return `${dir}:`
  if (d.range === undefined) return `${dir}/${d.file}:`
  // Позиції LSP 0-базні, а редактори й термінали чекають 1-базні.
  const { line, character } = d.range.start
  return `${dir}/${d.file}:${line + 1}:${character + 1}`
}

/** Зведення звірки: дії плану, відмінності каталогу, діагностика. */
export function renderDiff(d: DiffData, report: string): string {
  const lines: string[] = []
  if (d.plan.length > 0) {
    lines.push(`plan (${d.plan.length} action(s), database -> metadata):`)
    for (const a of d.plan) {
      const tags = [
        a.dataLoss ? "data loss" : undefined,
        a.rewriteRisk ? "rewrite" : undefined,
      ].filter((x) => x !== undefined)
      lines.push(
        `  ${a.sql.trim()}${tags.length > 0 ? ` -- ${tags.join(", ")}` : ""}`
      )
    }
  }
  if (d.differences.length > 0) {
    lines.push(`differences (${d.differences.length}):`)
    for (const x of d.differences)
      lines.push(`  ${x.kind} ${x.path}: ${x.detail}`)
  }
  // Без стану застосування `empty` судить лише про метадані: рядок пояснює,
  // чому перше застосування все одно щось створить
  if (d.applyState === "absent")
    lines.push(
      "apply state: absent from the database; the first apply creates it"
    )
  if (d.empty) lines.push("diff: the database matches the metadata")
  lines.push(report)
  return lines.join("\n")
}

const short = (hash: string | null): string =>
  hash === null ? "initial" : hash.slice(0, 12)

/** Режим `plpgsql_check` плану словами виводу. */
const PLPGSQL_CHECK_LABEL: Readonly<Record<PlanData["plpgsqlCheck"], string>> =
  {
    installed: "installed",
    transient: "transient (installed for the check, rolled back)",
    unavailable: "unavailable",
  }

const qualified = (schema: string, name: string): string =>
  `${quoteIdent(schema)}.${quoteIdent(name)}`

/**
 * Блок «Promotion»: що стає чим і що людина
 * дозволяє. Таблиця, що лишає своє ім'я, рядка перейменування не дає:
 * `a -> a` читався б як зміна, якої немає.
 */
function promotionLines(p: PlanPromotion): string[] {
  const lines = [
    `promotion: ${p.kind} ${p.name} (${p.objectId})`,
    `  record hash: ${p.recordHash}`,
  ]
  for (const t of p.tables.filter((x) => x.from !== x.to))
    lines.push(
      `  table ${qualified(t.schema, t.from)} -> ${qualified(t.schema, t.to)}`
    )
  for (const c of p.columns)
    lines.push(
      `  column ${qualified(c.table.schema, c.table.name)}: ${quoteIdent(c.from)} -> ${quoteIdent(c.to)}`
    )
  for (const c of p.canonicalNames)
    lines.push(
      `  ${c.kind} ${qualified(c.table.schema, c.table.name)}: ${quoteIdent(c.from)} -> ${quoteIdent(c.to)}`
    )
  // Вираз кроку показано в старих іменах, як його обчислює раннер; тригери —
  // ті, що запис вимикає на свій час: людина бачить побічний ефект наперед
  for (const t of p.data) {
    lines.push(`  data steps ${qualified(t.after.schema, t.after.table)}:`)
    for (const c of t.columns)
      lines.push(
        `    ${c.step} ${quoteIdent(c.column)} ← ${c.expression} (${c.kind})`
      )
    if (t.triggers.length > 0)
      lines.push(
        `    triggers disabled during the write: ${t.triggers.map((x) => quoteIdent(x.name)).join(", ")}`
      )
  }
  return lines
}

/**
 * Зведення плану для людини й агента: звідки й куди, `planHash` і файл,
 * дрейф — першим блоком, до кроків (платформна спека §6.2): кроки читаються
 * вже знаючи, що ціль дрейфнула. Далі — промоція, бо кроки наміру й класи
 * конверсій читаються, знаючи, що стає чим. Повний
 * SQL — у файлі плану; тут перший рядок.
 */
export function renderPlan(
  d: PlanData | UnchangedPlanData | undefined,
  report: string,
  o: { ok: boolean; written: boolean }
): string {
  // Сироти прав незмінного плану — у даних JSON-виводу й у попередженні
  // звіту, тож текст їх не повторює
  if (d === undefined || "unchanged" in d)
    return [
      o.ok
        ? "plan: nothing to apply; the database is at the metadata"
        : "plan: no plan written: the plan was refused or has errors",
      ...deferredLines(d?.deferredColumns ?? []),
      report,
    ].join("\n")
  const needs = new Set(d.requiredPermissions)
  const lines = [
    `plan ${short(d.fromHash)} -> ${short(d.toHash)}`,
    `${o.written ? "written" : "not written"} ${d.file}`,
    `planHash: ${d.planHash}`,
  ]
  if (d.drift !== null) {
    lines.push(`drift (${d.drift.reason}): needs allow: drift`)
    if (d.drift.sections.length > 0)
      lines.push(`  fingerprint sections: ${d.drift.sections.join(", ")}`)
    for (const path of d.drift.paths) lines.push(`  ${path}`)
  }
  if (d.promotion !== null) lines.push(...promotionLines(d.promotion))
  if (d.permissionItems.length > 0) {
    lines.push("permission items:")
    const group = groupRemovals(d.groupRules?.lost ?? [])
    let headed = false
    for (const item of d.permissionItems) {
      const own = group.items.get(item.token)
      // Заголовок — раз, перед першим пунктом групи: `remove:` дає й промоція
      if (own !== undefined && !headed) {
        headed = true
        lines.push(...group.head.map((s) => `  ${s}`))
      }
      lines.push(
        `  ${item.token}${needs.has(item.token) ? ` (needs allow: ${item.token})` : ""}`
      )
      for (const s of own ?? item.summary) lines.push(`    ${s}`)
    }
  }
  if (d.groupRules !== undefined)
    lines.push(...informationLines(groupSummaryText(d.groupRules.summary)))
  const stepLine = (s: PlanData["steps"][number]): string => {
    const tags = [
      `lock ${s.lockClass}`,
      ...(s.conversion === undefined ? [] : [`conversion ${s.conversion}`]),
      ...(needs.has(s.id) ? [`needs allow: ${s.id}`] : []),
    ]
    const first = s.sql.trim().split("\n")[0] ?? ""
    return `  ${s.id} ${s.origin} ${s.class} (${tags.join("; ")}) ${first}`
  }
  // Заповнення (платформна спека §6.6): скільки `NULL` план порахував і які
  // тригери користувача вимкнено на час кроку; default — коли крок просить
  // дозволу, бо прийнята таблиця отримає вираз, який людина ще не бачила
  const backfillLines = (s: PlanData["steps"][number]): string[] => {
    const b = s.backfill
    if (b === undefined) return []
    return [
      `    backfill ${qualified(b.table.schema, b.table.name)}.${quoteIdent(b.column)}: ${
        b.folder?.rows === "folders"
          ? `NULL for ${b.folder.uncounted === true ? "every folder, not counted at plan" : `${b.rowsAtPlan} folder(s) at plan`}, the new column's default is for items only`
          : `${b.rowsAtPlan} row(s) with NULL at plan`
      }`,
      ...(needs.has(s.id) ? [`    default: ${b.default}`] : []),
      ...(b.triggers.length > 0
        ? [
            `    triggers disabled during the fill: ${b.triggers.map((x) => quoteIdent(x.name)).join(", ")}`,
          ]
        : []),
    ]
  }
  if (d.steps.length === 0) lines.push("steps: none")
  else {
    lines.push(`steps (${d.steps.length}):`)
    lines.push(...d.steps.flatMap((s) => [stepLine(s), ...backfillLines(s)]))
  }
  // Замки наперед — одна точка очікування застосування; неявний замок —
  // таблиці немає серед них, але крок її таки блокує (спека промоції §7.2)
  if (d.locks.length > 0)
    lines.push(
      `locks up front: ${d.locks.map((l) => `${qualified(l.schema, l.name)} ${LOCK_MODE_SQL[l.mode]}`).join(", ")}`
    )
  for (const l of d.implicitLocks)
    lines.push(
      `implicit lock: ${qualified(l.schema, l.name)} ${LOCK_MODE_SQL[l.mode]} taken by step ${l.step}, not up front: the apply role may not lock it explicitly`
    )
  lines.push(...deferredLines(d.deferredColumns))
  lines.push(...rowCheckLines(d.rowChecks))
  lines.push(`plpgsql_check: ${PLPGSQL_CHECK_LABEL[d.plpgsqlCheck]}`)
  lines.push(hostsLine(d.hostCompatibility))
  lines.push(report)
  return lines.join("\n")
}

/** Пункти `remove:` групи словами виводу і те, що стоїть перед ними. */
function groupRemovals(lost: Parameters<typeof removalItems>[0]): {
  head: string[]
  items: ReadonlyMap<string, string[]>
} {
  const { advice, items } = removalReport(lost)
  return {
    head: [LOST_RULES_HEADER, ...advice],
    items: new Map(items.map((i) => [i.token, i.summary])),
  }
}

/**
 * «До відома» (спека промоції §8.1): те, на що згоди не треба. Бере готові
 * рядки, тож свої кількості сюди дає й репетиція.
 */
export function informationLines(rows: readonly string[]): string[] {
  return rows.length === 0
    ? []
    : ["for information, no consent needed:", ...rows.map((r) => `  ${r}`)]
}

/**
 * Відкладені колонки (спека промоції §5): їх немає в метаданих, тож без цього
 * рядка про них нагадала б лише база.
 */
const deferredLines = (columns: PlanData["deferredColumns"]): string[] =>
  columns.length === 0
    ? []
    : [
        `deferred columns (${columns.length}): old columns of moved tables that the metadata does not describe; the plan keeps them`,
        ...columns.map(
          (c) =>
            `  ${qualified(c.schema, c.table)}.${quoteIdent(c.column)} ${c.type}${deferredNote(c)}`
        ),
      ]

const deferredNote = (c: PlanData["deferredColumns"][number]): string => {
  const notes = [
    ...(c.was === undefined ? [] : [`was ${quoteIdent(c.was)}`]),
    ...(c.unused === true ? ["no attribute or expression takes it"] : []),
  ]
  return notes.length === 0 ? "" : ` (${notes.join("; ")})`
}

const ROW_CHECK_LABEL: Record<RowCheck["kind"], string> = {
  loss: "the cast to the attribute type changes the value",
  unfit: "the expression or the cast fails",
  empty: "a required attribute has no value",
  duplicate: "the value repeats under a unique rule",
  missingJoin: "the join finds no row for its key",
  missingReference: "the reference has no target row",
  violation: "the row breaks a rule of the table",
}

/** Перевірка, її таблиця й реквізити — спільно для плану й репетиції. */
const checkTitle = (
  kind: RowCheck["kind"] | RowInfo["kind"],
  table: { schema: string; name: string },
  columns: readonly string[],
  rule: string | undefined
): string =>
  `${kind} ${qualified(table.schema, table.name)} (${columns.map(quoteIdent).join(", ")})${rule === undefined ? "" : ` ${quoteIdent(rule)}`}`

const checkReason = (c: Pick<RowCheck, "kind" | "length">): string =>
  c.length === undefined
    ? ROW_CHECK_LABEL[c.kind]
    : `the number after it does not fit in length ${c.length}`

const periodLines = (period: RowCheck["period"]): string[] =>
  period === undefined
    ? []
    : [
        `    truncate the period in the expression of the description to the start of its period: periodicity ${period.periodicity}, time zone ${period.timezone}`,
      ]

const queryLines = (query: string | null): string[] =>
  query === null
    ? ["    no query: it would fail on the first such row"]
    : query.split("\n").map((line) => `    ${line}`)

const settingsLines = (settings: readonly EngineSetting[]): string[] => [
  "  run them in one transaction after these settings, or the list can differ:",
  "    BEGIN;",
  ...settings.map(
    ({ name, value }) =>
      `    SELECT pg_catalog.set_config(${sqlLiteral(name)}, ${sqlLiteral(value)}, true);`
  ),
]

/**
 * Звірка рядків групи (спека промоції §8.2): план рядків не читає, тож показує
 * запити, якими людина побачить їх сама.
 */
function rowCheckLines(rows: PlanData["rowChecks"]): string[] {
  if (rows === undefined) return []
  const { settings, checks } = rows
  return [
    `row checks (${checks.length}): each query lists the rows of the moved tables that fail; the plan itself reads no rows`,
    ...settingsLines(settings),
    ...checks.flatMap((c) => [
      `  ${checkTitle(c.kind, c.table, c.columns, c.rule)}: ${checkReason(c)}`,
      ...periodLines(c.period),
      ...queryLines(c.query),
    ]),
  ]
}

/**
 * Список репетиції: приклади зі старими значеннями, повна кількість, а коли
 * показано не всі рядки — запит решти.
 */
function foundRowLines(
  rows: ApplyRows,
  channel: PresentationView["channel"]
): string[] {
  const rest = [...rows.findings, ...rows.info].some(
    (f) =>
      typeof f.rows === "number" &&
      f.examples.length < f.rows &&
      f.query !== null
  )
  return [
    ...foundHeading(rows),
    ...(rest ? settingsLines(rows.settings) : []),
    ...rows.findings.flatMap((f) => [
      `  ${checkTitle(f.kind, { schema: f.schema, name: f.table }, f.columns, f.rule)}: ${f.rows} row(s), ${checkReason(f)}`,
      ...periodLines(f.period),
      ...exampleLines(f.examples),
      ...restLines({ ...f, unit: "rows" }),
    ]),
    ...rows.notChecked.map(
      (t) =>
        `not checked: ${qualified(t.schema, t.table)} has no rows in this database`
    ),
    ...infoLines(rows.info),
    ...consentLines(rows.allow, channel),
  ]
}

const exampleLines = (examples: readonly RowFinding[]): string[] =>
  examples.map(
    (e) => `    key ${printableJson(e.key)} was ${printableJson(e.was)}`
  )

/** Кількість — в одиницях, які людина впізнає, і наслідок для неї. */
const INFO_TEXT: Record<
  RowInfo["kind"],
  (rows: number, owner: string | undefined) => string
> = {
  changed: (rows) =>
    `${rows} row(s), the expression gives another value than the old column`,
  unnumbered: (rows) =>
    `${rows} row(s) without a number, each gets one at its first change`,
  renumbered: (rows, owner) =>
    `in ${rows} record(s) of ${owner} the lines get new numbers`,
}

/** Після вад: це наслідки опису, і робити з ними нічого не треба. */
function infoLines(info: ApplyRows["info"]): string[] {
  if (info.length === 0) return []
  return [
    `for information (${info.length}): the description causes this, no consent is needed`,
    ...info.flatMap((f) => {
      const { rows, owner } = f
      const title = `  ${checkTitle(f.kind, { schema: f.schema, name: f.table }, f.columns, undefined)}`
      if (typeof rows !== "number")
        return [
          `${title}: not counted, the query failed with SQLSTATE ${rows.failed}; the move itself is not affected`,
        ]
      return [
        `${title}: ${INFO_TEXT[f.kind](rows, owner)}`,
        ...exampleLines(f.examples),
        ...restLines({
          ...f,
          rows,
          unit: owner === undefined ? "rows" : "records",
        }),
      ]
    }),
  ]
}

/** Порожня таблиця — не «вад немає»: без перевірених рядків рядка немає. */
function foundHeading({ findings, notChecked, checked }: ApplyRows): string[] {
  if (findings.length > 0)
    return [
      `row findings (${findings.length}): the values are the ones the rows have now`,
    ]
  if (notChecked.length === 0) return ["row findings: none"]
  return checked === 0 ? [] : ["row findings: none in the checked tables"]
}

function restLines(
  f: Pick<ApplyRowFinding, "examples" | "query" | "rows"> & { unit: string }
): string[] {
  if (f.examples.length >= f.rows) return []
  const shown = `    ${f.examples.length} of ${f.rows} ${f.unit} shown;`
  return f.query === null
    ? [
        `${shown} there is no query for the rest: it would fail on the first such row`,
      ]
    : [`${shown} the query for all of them:`, ...queryLines(f.query)]
}

/**
 * Дозволи застосування одним аргументом: повторити прапорець не можна, тож тут
 * і пункти самого плану. Репетиція пунктів `loss:` не бере.
 */
function consentLines(
  tokens: readonly string[],
  channel: PresentationView["channel"]
): string[] {
  if (tokens.length === 0) return []
  const head = "apply needs these permissions:"
  const list = `allow: ${JSON.stringify(tokens)}`
  if (channel === "mcp") return [`${head} ${list}`]
  if (tokens.some((t) => t.includes(",")))
    return [
      `${head} a name holds a comma and --allow splits on commas, so apply through MCP with ${list}`,
    ]
  const joined = tokens.join(",")
  // Ім'я в лапках чи з пробілом оболонка інакше розірвала б
  return [
    `${head} --allow ${/^[\w.:,-]+$/.test(joined) ? joined : `'${joined.replaceAll("'", `'\\''`)}'`}`,
  ]
}

const lossLines = (losses: readonly RowCount[] = []): string[] =>
  losses.map(
    (l) =>
      `  ${checkTitle(l.kind, { schema: l.schema, name: l.table }, l.columns, l.rule)}: ${l.rows} row(s)`
  )

/**
 * Підсумок застосування; репетиція нагадує, що блокування були справжні.
 * Без даних заголовок судить за діагностикою: після обриву з невідомим
 * результатом «нічого не записано» було б неправдою, а повтор за нею міг би
 * застосувати план удруге.
 */
export function renderApply(
  d: ApplyData | undefined,
  diagnostics: readonly Diagnostic[],
  report: string,
  channel: PresentationView["channel"] = "cli"
): string {
  const unknown = diagnostics.find(
    (x) => x.code === "apply.connection-lost" && x.params?.outcome === "unknown"
  )
  const head =
    d === undefined
      ? unknown === undefined
        ? "apply: nothing was written"
        : `apply: outcome unknown — check simetra.ledger for apply id ${String(unknown.params?.applyId)}`
      : d.status === "committed"
        ? `apply: committed in ${d.attempts} attempt(s)`
        : d.status !== "rolledBack"
          ? `rehearse: ${d.status}${d.rows === undefined ? "" : " by the row checks"}; the database was not changed and no rehearsal report was written`
          : `rehearse: rolled back after ${d.attempts} attempt(s); the database was not changed; ${d.report === null ? "no rehearsal report was written" : `rehearsal report written to ${d.report}`}.${d.copy === undefined ? " The rehearsal took the plan's locks, as apply does." : ""}`
  // Заповнення (платформна спека §6.6): фактична кількість поруч із тією,
  // що показав план, — різниця означає рядки, що з'явилися після плану
  const backfills = (d?.backfills ?? []).map(
    (b) =>
      `  backfill ${b.step} ${qualified(b.schema, b.table)}.${quoteIdent(b.column)}: ${
        b.cleared === true
          ? `NULL in ${b.rows} folder(s); ${b.rowsAtPlan} at plan`
          : `${b.rows} row(s) filled with the default; ${b.rowsAtPlan} with NULL at plan`
      }`
  )
  return [
    head,
    ...(d?.copy === undefined ? [] : [copyLine(d.copy)]),
    ...backfills,
    ...lossLines(d?.losses),
    ...(d?.rows === undefined ? [] : foundRowLines(d.rows, channel)),
    ...(d?.access === undefined ? [] : accessLines(d.access)),
    ...(d === undefined ? [] : [hostsLine(d.hostCompatibility)]),
    report,
  ].join("\n")
}

const subjectName = (s: AccessSubject): string =>
  s.kind === "guest" ? "guest" : `user ${printableJson(s.id)}`

/** Чому читання не дало числа; решта — SQLSTATE. */
const ACCESS_REASONS: Readonly<Record<string, string>> = {
  role: "a policy function changed the session role",
  key: "the table has no key after the move",
}

/** «Хто скільки бачить»: довідка, не згода; «не перевірено» — не нуль. */
function accessLines(a: RowAccess): string[] {
  return [
    `who sees how many rows: ${a.counted} counted (users and the guest), ${a.differing} with a difference, ${a.notCounted} not counted${a.notCounted === 0 ? "" : " (the time limit was reached)"}`,
    ...a.changes.map(
      (c) =>
        `  ${subjectName(c.subject)} ${qualified(c.schema, c.table)}: sees ${c.gained} new row(s), loses ${c.lost}`
    ),
    ...(a.changes.length < a.changesTotal
      ? [`  ${a.changes.length} of ${a.changesTotal} differences shown`]
      : []),
    ...a.notChecked.map(
      (n) =>
        `  not checked: ${qualified(n.schema, n.table)} for ${n.subjects} of them: ${ACCESS_REASONS[n.reason] ?? `reading failed with SQLSTATE ${n.reason}`}`
    ),
    ...(a.people === null || a.people === 0
      ? [
          `  not checked: users, ${a.people === 0 ? "this database knows none" : "their keys could not be read"}`,
        ]
      : []),
    "  Only direct reads of the tables are counted, not reads through functions and views. Not checked: machine keys, users no copied row refers to, and old access by custom token fields.",
  ]
}

/** На чому репетирувала група; з налаштувань — лише назви: у значеннях бувають ключі. */
function copyLine(copy: ApplyCopy): string {
  if (copy.source === "own")
    return "copy: your own; the target was only read, and the locks were taken on the copy"
  const omitted = copy.omittedSettings.map(({ role, name }) =>
    printableJson(role === null ? name : `${name} of role ${role}`)
  )
  return [
    `copy: temporary, made in ${(copy.ms / 1000).toFixed(1)} s and removed; the target was only read, and the locks of the plan were taken on the copy. While it is being copied, do not change the schema of the target: ALTER TABLE waits for the copy, and queries wait behind it`,
    ...(omitted.length === 0
      ? []
      : [`settings the copy did not have: ${omitted.join(", ")}`]),
  ].join("\n")
}

/**
 * Рядок звіту сумісності хостів (ADR-0159) у виводі `plan` і `apply`:
 * несумісний каталог — хости попереднього застосування не стартують, доки їх не
 * розгорнуть заново; без каталогу «до» план не судить.
 */
function hostsLine(h: PlanData["hostCompatibility"]): string {
  const head = "hosts with the catalog of the previous apply:"
  switch (h.status) {
    case "compatible":
      return `${head} compatible`
    case "incompatible":
      return `${head} incompatible (section ${h.section}${h.id === undefined ? "" : `, id ${h.id}`}); they refuse to start after apply until redeployed`
    case "not-judged":
      return `${head} not judged (${h.reason === "fresh" ? "first apply" : "the previous apply recorded no runtime catalog"})`
  }
}

/** Текст пояснення функції для терміналу. */
export function renderFunctionExplanation(e: FunctionExplanation): string {
  const lines = [`function ${e.function.schema}.${e.function.name}`]
  if (e.callers === undefined) {
    lines.push("not declared")
  } else {
    lines.push(`callers: ${e.callers.join(", ") || "(none)"}`)
    if (e.roles !== undefined)
      lines.push(
        `EXECUTE: ${e.roles.map((r) => `${r.role} (${r.caller})`).join(", ") || "(none)"}`
      )
  }
  if (e.check !== undefined) lines.push(`check: ${e.check}`)
  lines.push(`state: ${e.state}`)
  return lines.join("\n")
}

/** Текст пояснення об'єкта для терміналу; JSON-вигляд друкується як є. */
export function renderExplanation(e: Explanation): string {
  const lines = [`${e.object.kind} ${e.object.name} (${e.object.file})`]
  if (e.object.scopeKind !== undefined) {
    lines.push(`scope: ${e.object.scopeKind}`)
  }
  for (const t of e.tables) {
    lines.push("", `table ${t.schema}.${t.name}${t.part ? ` [${t.part}]` : ""}`)
    for (const c of t.columns) {
      const tags = [
        c.notNull ? "not null" : undefined,
        c.logical === undefined ? undefined : `logical: ${c.logical}`,
        c.standard === undefined ? undefined : `standard: ${c.standard}`,
        c.scope === true ? "scope" : undefined,
      ].filter((x) => x !== undefined)
      lines.push(
        `  ${c.name} ${c.type}${tags.length > 0 ? ` (${tags.join(", ")})` : ""}`
      )
    }
    if (t.primaryKey !== undefined) {
      lines.push(`  primary key (${t.primaryKey.join(", ")})`)
    }
    for (const u of t.uniques) lines.push(`  unique (${u.join(", ")})`)
    for (const f of t.foreignKeys) {
      lines.push(`  foreign key (${f.columns.join(", ")}) -> ${f.references}`)
    }
  }
  for (const q of e.movementQueries) {
    lines.push("", `movement query ${q.identity}`, q.sql)
  }
  for (const u of e.generatedUnits) {
    lines.push("", `generated ${u.identity}`, u.sql)
  }
  if (e.contracts.length > 0) {
    lines.push("", "contracts:", JSON.stringify(e.contracts, null, 2))
  }
  if (e.referencedBy.length > 0) {
    lines.push("", "referenced by:")
    for (const r of e.referencedBy) {
      lines.push(`  ${r.file}#${r.pointer} (${r.role})`)
    }
  }
  return `${lines.join("\n")}\n`
}

/**
 * Підсумок запису промоції для терміналу: що на що перетворилось і що
 * лишається плану бази. Повний запис — у `--format json`.
 */
export function renderPromotion(r: PromotionRecord, written: boolean): string {
  // Дієслово йде за записом, як рядки змін над підсумком: прогін без запису
  // нічого не промотував.
  const verb = written ? "promoted" : "would promote"
  const lines = [`${verb} ${r.objectId} into ${r.kind}`]
  for (const t of r.tables) {
    lines.push(`  table ${t.schema}.${t.from} -> ${t.to}`)
  }
  const counts: [string, number][] = [
    ["columns renamed or moved", r.columns.length],
    ["type changes", r.typeChanges.length],
    ["data steps", r.dataSteps.length],
    ["columns retired", r.retired.length],
    ["constraints relaxed", r.relaxed.length],
    ["constraints tightened", r.tightened.length],
    ["row level security changes", r.rowLevelSecurity.length],
    ["delete semantics changes", r.deleteSemantics.length],
    ["conversions", r.conversions.length],
    ["units moved", r.movedUnits.length],
    ["units rewritten", r.rewrittenUnits.length],
    ["contract changes", r.contractChanges.length],
  ]
  for (const [label, n] of counts) if (n > 0) lines.push(`  ${label}: ${n}`)
  return lines.join("\n")
}
