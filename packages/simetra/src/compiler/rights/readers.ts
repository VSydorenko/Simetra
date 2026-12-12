import {
  PLATFORM_SCHEMA,
  RIGHTS_COLUMNS,
  type PhysicalTable,
} from "simetra/model"
import type { CompiledModel } from "../compile"
import type { SqlParser } from "../sql/parse"
import type { PlpgsqlParser } from "../sql/plpgsql"
import { unitReads } from "../sql/reads"
import type { SqlUnit, VerbatimUnit } from "../sql/units"
import { standardColumn } from "../standard-column"

/*
 * Класифікація читачів прав (спека прав §7, «класифікація читачів»): закрита
 * таблиця класів і перевірка вмісту на ключ. Перевірка читає скомпільовані
 * одиниці тим самим розбором, що обхід читань (`unitReads`), і судить форму
 * кожного SELECT сама: вона не ділить коду з будівниками правил і фільтрів,
 * які перевіряє, тож прибраний фільтр чи правило не зникає з обох сторін
 * разом.
 */

/** Ключ перевірки читачів — закритий союз; новий ключ несе свій домен, перевірку й причини. */
export type ReaderKey = "serviceLevel"

/**
 * Причини `exempt` на ключ — закритий перелік, кожна з § спеки, що її
 * обґрунтовує. Причина без § — розвилка, а не рядок переліку. `reader` —
 * виняток усього читача; `relation` — лише відношення, чию роль у запиті
 * страж бачить сам (рядок за власним ключем, учасником-змінною, ключем
 * перевірки чи перехідна таблиця тригера), решта відношень читача судиться.
 */
export const EXEMPT_REASONS = {
  serviceLevel: {
    // Вимір лише звужує всередині гранту й межі.
    dimensionNarrows: { level: "reader", spec: "rights §4.4, §5.4" },
    // Сигнал не несе даних: клієнт перечитує під RLS.
    signalFanOut: { level: "reader", spec: "p4-b §8.2, Рд8" },
    // Межу тенанта визначає застосунок своєю функцією множини; службовому
    // актору її звужує обгортка `rights_service_scope` у викликача.
    appBoundary: { level: "reader", spec: "rights §5.2; m9 §5.2" },
    // Перевірка цілі посилання: ціль існує й видима під командою.
    referenceUnderRls: { level: "relation", spec: "p4 §6.6" },
    // Рядок, який читач перевіряє, журналює чи пояснює (записаний рядок
    // тригера, ключ перевірки на COMMIT, набір видачі учасника без
    // користувача, рядок пояснення, рядок ядра команди): прав користувачу з
    // нього читач не виводить.
    rowUnderCheck: {
      level: "relation",
      spec: "rights §7 (⊆ на COMMIT), §5.1 «Аналіз»; invitations §4–§5; p4 §6.6",
    },
  },
} as const satisfies Record<
  ReaderKey,
  Record<string, { level: "reader" | "relation"; spec: string }>
>

type Reasons<K extends ReaderKey> = (typeof EXEMPT_REASONS)[K]

export type ExemptReason<K extends ReaderKey> = keyof Reasons<K>

type ReasonOf<K extends ReaderKey, L extends "reader" | "relation"> = {
  [R in keyof Reasons<K>]: Reasons<K>[R] extends { level: L } ? R : never
}[keyof Reasons<K>]

export type Verdict<K extends ReaderKey> =
  | {
      class: "readJudged" | "writeJudged"
      /** Відношення з винятком своєї ролі (`level: "relation"`). */
      relations?: readonly ReasonOf<K, "relation">[]
    }
  | { class: "exempt"; reason: ReasonOf<K, "reader"> }

export interface ReaderRow {
  /** Стабільний ключ читача (`readerKey`), а не фізичне ім'я фікстури. */
  reader: string
  verdicts: { [K in ReaderKey]?: Verdict<K> }
}

/**
 * Як судиться відношення читача (спека прав §7): (i) предикат рівня факту в
 * тому самому SELECT; (ii) правило запису таблиці; (iii) з'єднання за ключем
 * учасника з відношенням учасника, що саме судиться (i) чи (ii); (iv)
 * обгортка `simetra.rights_service_scope`; ланцюг межі (`BOUNDARY_PLUMBING`)
 * переносить множину межі без обгортки.
 */
export type Judgement =
  "fact" | "writeRule" | "memberJoin" | "serviceScope" | "boundaryPlumbing"

/** Відношення читача з домену ключа і як (чи) воно судиться. */
export interface ObservedRelation {
  /** Таблиця чи функція. */
  name: string
  judgedBy?: Judgement
  /**
   * Роль відношення в запиті, коли воно не судиться: рядок за власним
   * ключем чи ключем перевірки (`row`) — підстава винятку відношення.
   */
  role?: "row"
}

/** Що перевірка ключа побачила в одиниці з його домену. */
export interface KeyObservation {
  relations: ObservedRelation[]
}

/** Одиниця-читач однієї моделі. */
export interface ReaderObservation {
  reader: string
  identity: string
  complete: boolean
  keys: { [K in ReaderKey]?: KeyObservation }
}

/** Перевірка вмісту ключа: домен і суд кожного відношення одиниці. */
export interface KeyCheck {
  /** Вхід ключа однієї моделі; `undefined` — модель поза доменом ключа. */
  prepare(model: CompiledModel, ctx: ModelReads): KeyContext | undefined
}

export interface KeyContext {
  /** Спостереження одиниці; `undefined` — одиниця поза доменом ключа. */
  observe(
    unit: SqlUnit,
    reads: UnitParse,
    reader: string
  ): KeyObservation | undefined
}

/** Розбір одиниці, спільний для всіх ключів. */
export interface UnitParse {
  relations: { schema?: string; name: string }[]
  calls: { schema?: string; name: string }[]
  statements: unknown[]
  complete: boolean
}

/** Розбір одиниць моделі з кешем. */
export interface ModelReads {
  units: readonly SqlUnit[]
  read(unit: SqlUnit): UnitParse
}

/**
 * Межа тенанта дослівної функції виду — платформні обгортки, що кличуть її
 * дослівно: їхній викликач судиться (iv), як викликач самої функції.
 */
const BOUNDARY_FUNCTIONS = ["rights_scope_set", "rights_scope_set_live"]

/** Таблиця знімка множин межі (`scopeSets`): її читач — теж читач межі. */
const BOUNDARY_SNAPSHOT = "rights_tx_scope_sets"

/**
 * Ланцюг межі — закрита множина читачів за ключем: живий факт множини, факт
 * зі знімком і заповнення знімка `scopeSets` переносять множину дослівної
 * функції без обгортки; судить її лише споживач (`scopeSetSelect`, (iv)).
 * Новий читач, що кличе функцію межі без обгортки, — червоне.
 */
export const BOUNDARY_PLUMBING: ReadonlySet<string> = new Set([
  "rights:function:rights_scope_set_live(uuid)",
  "rights:function:rights_scope_set(uuid)",
  // Заповнення знімка `scopeSets`: функція знімка кожної таблиці фактів.
  ...[
    "globalAssignments",
    "membership",
    "scopeAssignments",
    "table",
    "users",
  ].map(
    (role) => `rightsGuards:function:public.<${role}>_simetra_rights_snapshot()`
  ),
])

/**
 * Множини учасників поточного чи названого користувача з колонкою `member`:
 * з'єднання з ними за `member` — суд (iii), коли функція сама — читач
 * `readJudged` таблиці.
 */
const MEMBER_SETS = [
  "rights_my_scopes",
  "rights_my_scopes_live",
  "rights_scopes_of",
]

const SERVICE_SCOPE = "rights_service_scope"
const SERVICE_USERS = "service_users"

/** Перевірки вмісту — закрита мапа на ключ. */
export const KEY_CHECKS: Record<ReaderKey, KeyCheck> = {
  serviceLevel: { prepare: prepareServiceLevel },
}

// --- Ключ читача ---------------------------------------------------------

/**
 * Стабільний ключ одиниці: генератор + логічна роль. Платформна одиниця —
 * своя ідентичність (імена схеми `simetra` не залежать від фікстури);
 * одиниця таблиці — ім'я з таблицею, заміненою її роллю прав; дослівна —
 * її роль у контрактах (функція множини, функція виміру) чи ідентичність.
 */
export function readerKey(unit: SqlUnit, model: CompiledModel): string {
  if (unit.generator === undefined) {
    const role = appFunctionRole(model, unit)
    return `app:${role ?? unit.identity}`
  }
  if (unit.schema === PLATFORM_SCHEMA)
    return `${unit.generator}:${unit.identity.replace(`:${PLATFORM_SCHEMA}.`, ":")}`
  const table = ownerTable(unit, model)
  if (table === undefined) return `${unit.generator}:${unit.identity}`
  const role = tableRole(model, table)
  const [cls, rest] = splitIdentity(unit.identity)
  return `${unit.generator}:${cls}:${rest.replaceAll(table.name, `<${role}>`)}`
}

function splitIdentity(identity: string): [string, string] {
  const at = identity.indexOf(":")
  return [identity.slice(0, at), identity.slice(at + 1)]
}

/** Таблиця, чиє ім'я несе одиниця: найдовше ім'я таблиці схеми одиниці. */
function ownerTable(
  unit: SqlUnit,
  model: CompiledModel
): PhysicalTable | undefined {
  const rest = splitIdentity(unit.identity)[1]
  return model.physical.tables
    .filter(
      (t) =>
        t.schema === unit.schema &&
        (rest.startsWith(`${t.schema}.${t.name}_`) ||
          rest.startsWith(`${t.schema}.${t.name}.`))
    )
    .sort((a, b) => b.name.length - a.name.length)[0]
}

function tableRole(model: CompiledModel, table: PhysicalTable): string {
  const c = model.contracts
  const is = (q: { schema: string; name: string }) =>
    q.schema === table.schema && q.name === table.name
  if (c.membership.some((m) => is(m.table))) return "membership"
  const catalog = c.rightsCatalogs.find((r) => is(r.assignments.table))
  if (catalog !== undefined) return `${catalog.level.level}Assignments`
  if (c.membershipSources.some((s) => is(s.table))) return "membershipSource"
  if (c.assignmentSources.some((s) => is(s.table))) return "assignmentSource"
  if (c.users !== undefined && is(c.users.table)) return "users"
  return "table"
}

function appFunctionRole(
  model: CompiledModel,
  unit: { schema: string; name: string; class: string }
): string | undefined {
  if (unit.class !== "function") return undefined
  const is = (q: { schema: string; name: string }) =>
    q.schema === unit.schema && q.name === unit.name
  if (verbatimSetFunctions(model).some(is)) return "setFunction"
  if (
    model.contracts.accessDimensions.some(
      (d) => "function" in d.values && is(d.values.function)
    )
  )
    return "dimensionValues"
  return undefined
}

/** Дослівні функції множини видів скоупу: вид обирає не `"membership"`. */
function verbatimSetFunctions(
  model: CompiledModel
): { schema: string; name: string }[] {
  return model.scopeKinds
    .filter((k) =>
      model.project.scopeKinds.some(
        (d) => d.id === k.id && typeof d.setFunction !== "string"
      )
    )
    .map((k) => k.setFunction)
}

// --- Спостереження моделі -------------------------------------------------

/** Читачі моделі: кожна одиниця з домену хоч одного ключа. */
export function observeReaders(
  model: CompiledModel,
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): ReaderObservation[] {
  const verbatim = model.sqlUnits.map((u): VerbatimUnit => ({
    ...u,
    file: u.file ?? "",
    line: u.line ?? 0,
  }))
  const byIdentity = new Map(verbatim.map((u) => [u.identity, u]))
  const cache = new Map<string, UnitParse>()
  const reads: ModelReads = {
    units: model.sqlUnits,
    read: (unit) => {
      let found = cache.get(unit.identity)
      if (found === undefined) {
        found = unitReads(
          byIdentity.get(unit.identity)!,
          verbatim,
          parse,
          plpgsql
        )
        cache.set(unit.identity, found)
      }
      return found
    },
  }
  const contexts = (Object.keys(KEY_CHECKS) as ReaderKey[]).flatMap((key) => {
    const ctx = KEY_CHECKS[key].prepare(model, reads)
    return ctx === undefined ? [] : [[key, ctx] as const]
  })
  return model.sqlUnits.flatMap((unit): ReaderObservation[] => {
    const parsed = reads.read(unit)
    const keys: ReaderObservation["keys"] = {}
    const reader = readerKey(unit, model)
    for (const [key, ctx] of contexts) {
      const observed = ctx.observe(unit, parsed, reader)
      if (observed !== undefined) keys[key] = observed
    }
    if (Object.keys(keys).length === 0) return []
    return [
      {
        reader,
        identity: unit.identity,
        complete: parsed.complete,
        keys,
      },
    ]
  })
}

/**
 * Суд таблиці класів над спостереженнями кількох моделей: читач без рядка,
 * рядок без читача, вердикт поза доменом ключа, вміст, що суперечить
 * вердикту, неповний розбір не `exempt`. Порожній результат — таблиця
 * сходиться.
 */
export function classificationProblems(
  observations: readonly ReaderObservation[],
  rows: readonly ReaderRow[]
): string[] {
  const problems: string[] = []
  const byReader = new Map<string, ReaderObservation[]>()
  for (const o of observations) {
    const list = byReader.get(o.reader) ?? []
    list.push(o)
    byReader.set(o.reader, list)
  }
  const rowOf = new Map<string, ReaderRow>()
  for (const row of rows) {
    if (rowOf.has(row.reader)) problems.push(`duplicate row ${row.reader}`)
    rowOf.set(row.reader, row)
  }
  for (const row of rows) {
    const seen = byReader.get(row.reader)
    if (seen === undefined) {
      problems.push(`stale row ${row.reader}: no reader in any model`)
      continue
    }
    for (const key of Object.keys(row.verdicts) as ReaderKey[]) {
      if (!seen.some((o) => o.keys[key] !== undefined))
        problems.push(`${row.reader}: ${key} verdict outside the key's domain`)
    }
  }
  for (const [reader, seen] of byReader) {
    const row = rowOf.get(reader)
    for (const key of Object.keys(KEY_CHECKS) as ReaderKey[]) {
      const inDomain = seen.filter((o) => o.keys[key] !== undefined)
      if (inDomain.length === 0) continue
      const verdict = row?.verdicts[key]
      if (verdict === undefined) {
        problems.push(
          `unclassified reader ${reader} (${key}): ${describe(inDomain)}`
        )
        continue
      }
      problems.push(...judgeVerdict(reader, key, verdict, inDomain))
    }
  }
  return problems
}

function judgeVerdict(
  reader: string,
  key: ReaderKey,
  verdict: Verdict<ReaderKey>,
  seen: readonly ReaderObservation[]
): string[] {
  const reasons: Record<string, { level: string }> = EXEMPT_REASONS[key]
  if (verdict.class === "exempt") {
    return reasons[verdict.reason]?.level === "reader"
      ? []
      : [`${reader}: ${String(verdict.reason)} is not a reader-level reason`]
  }
  const problems: string[] = []
  const declared = verdict.relations ?? []
  for (const reason of declared)
    if (reasons[reason]?.level !== "relation")
      problems.push(
        `${reader}: ${String(reason)} is not a relation-level reason`
      )
  let usedRow = false
  let readTime = false
  for (const o of seen) {
    if (!o.complete)
      problems.push(`${reader} (${o.identity}): incomplete parse`)
    for (const r of o.keys[key]!.relations) {
      if (r.judgedBy === undefined) {
        if (r.role === "row" && declared.length > 0) {
          usedRow = true
          continue
        }
        problems.push(
          `${reader} (${o.identity}): ${r.name} is not judged (${verdict.class})`
        )
      } else if (r.judgedBy !== "writeRule") {
        readTime = true
        if (verdict.class === "writeJudged")
          problems.push(
            `${reader} (${o.identity}): ${r.name} judged by ${r.judgedBy}, not a write rule`
          )
      }
    }
  }
  if (declared.length > 0 && !usedRow)
    problems.push(`${reader}: relation exemption matches no relation`)
  // `readJudged` — рядки судяться при читанні хоч в одній моделі; інакше
  // вердикт — `writeJudged`.
  if (verdict.class === "readJudged" && !readTime)
    problems.push(`${reader}: readJudged reads only write-judged tables`)
  return problems
}

function describe(seen: readonly ReaderObservation[]): string {
  const parts = new Set<string>()
  for (const o of seen)
    for (const k of Object.values(o.keys))
      for (const r of k.relations)
        parts.add(`${r.name}=${r.judgedBy ?? "unjudged"}`)
  return `${seen[0]!.identity} [${[...parts].sort().join(", ")}]`
}

// --- Ключ рівня службового користувача -------------------------------------

type TableKind =
  | { kind: "membershipCatalog"; key: string }
  | { kind: "globalAssignments" }
  | { kind: "scopeAssignments"; member: string }
  | { kind: "membershipSource"; user: string; scope: string; key: string }
  | { kind: "globalSource"; user: string }
  | { kind: "scopedSource"; member: string }
  | { kind: "boundarySnapshot" }

type Node = Record<string, unknown>

function prepareServiceLevel(
  model: CompiledModel,
  reads: ModelReads
): KeyContext | undefined {
  const c = model.contracts
  // Без «Користувачів» службових користувачів немає (спека М9 §5.2).
  if (c.users === undefined) return undefined
  const users = c.users
  const style = model.project.naming.attributeCase
  const tables = new Map<string, TableKind>()
  const name = (q: { schema: string; name: string }) => `${q.schema}.${q.name}`
  const physical = (q: { schema: string; name: string }) =>
    model.physical.tables.find(
      (t) => t.schema === q.schema && t.name === q.name
    )!
  for (const m of c.membership)
    tables.set(name(m.table), { kind: "membershipCatalog", key: m.keyColumn })
  tables.set(`${PLATFORM_SCHEMA}.${BOUNDARY_SNAPSHOT}`, {
    kind: "boundarySnapshot",
  })
  for (const r of c.rightsCatalogs) {
    tables.set(
      name(r.assignments.table),
      r.level.level === "global"
        ? { kind: "globalAssignments" }
        : {
            kind: "scopeAssignments",
            member: standardColumn(
              physical(r.assignments.table),
              RIGHTS_COLUMNS.subject,
              style
            ).name,
          }
    )
  }
  for (const s of c.membershipSources)
    tables.set(name(s.table), {
      kind: "membershipSource",
      user: s.user,
      scope: s.scope,
      key: s.member,
    })
  for (const s of c.assignmentSources) {
    // Рядок, що зберігається глобально (глобальне джерело й нескоуплений
    // контейнер), називає користувача сам; скоуплений — учасника.
    const scoped =
      s.assignedOn.level === "scope" ||
      (s.assignedOn.level === "container" &&
        c.rights.find(
          (r) =>
            s.assignedOn.level === "container" &&
            r.objectId === s.assignedOn.containerId
        )?.scopeKindId !== undefined)
    tables.set(
      name(s.table),
      scoped
        ? { kind: "scopedSource", member: s.member }
        : { kind: "globalSource", user: s.member }
    )
  }
  const appFunctions = new Set(
    [
      ...verbatimSetFunctions(model),
      ...c.accessDimensions.flatMap((d) =>
        "function" in d.values ? [d.values.function] : []
      ),
    ].map(name)
  )
  const boundary = new Set([
    ...appFunctions,
    ...BOUNDARY_FUNCTIONS.map((f) => `${PLATFORM_SCHEMA}.${f}`),
  ])
  const writeRules = writeRuleTables(reads, tables)
  const factTable = model.physical.tables.some(
    (t) => t.origin.part === "serviceUsers"
  )
  const memberSets = new Map<string, boolean>()
  const memberSet = (fn: string): boolean => {
    const known = memberSets.get(fn)
    if (known !== undefined) return known
    // Цикл викликів не доводить нічого (fail-closed).
    memberSets.set(fn, false)
    const unit = reads.units.find(
      (u) => u.class === "function" && `${u.schema}.${u.name}` === fn
    )
    let judged = false
    if (unit !== undefined) {
      const parsed = reads.read(unit)
      const observed = observe(unit, parsed, readerKey(unit, model))
      judged =
        observed === undefined
          ? parsed.complete &&
            parsed.calls.some((c) => {
              const name = `${c.schema ?? "?"}.${c.name}`
              return (
                name !== fn &&
                MEMBER_SETS.some((m) => name === `${PLATFORM_SCHEMA}.${m}`) &&
                memberSet(name)
              )
            })
          : parsed.complete &&
            observed.relations.every((r) => r.judgedBy !== undefined)
    }
    memberSets.set(fn, judged)
    return judged
  }
  const rowColumns = new Map<string, string[]>()
  for (const [table, kind] of tables) {
    const physicalTable = model.physical.tables.find(
      (t) => `${t.schema}.${t.name}` === table
    )
    const own = physicalTable?.primaryKey?.columns ?? []
    const extra =
      kind.kind === "scopeAssignments" || kind.kind === "globalAssignments"
        ? [RIGHTS_COLUMNS.subject, RIGHTS_COLUMNS.customRole].map(
            (def) => standardColumn(physicalTable!, def, style).name
          )
        : kind.kind === "scopedSource"
          ? [kind.member]
          : kind.kind === "globalSource"
            ? [kind.user]
            : kind.kind === "membershipSource"
              ? [kind.key]
              : []
    rowColumns.set(table, [...own, ...extra])
  }
  const env: Env = {
    rowColumns,
    setBoundary: new Set([
      ...verbatimSetFunctions(model).map(name),
      ...BOUNDARY_FUNCTIONS.map((f) => `${PLATFORM_SCHEMA}.${f}`),
    ]),
    memberSet,
    tables,
    boundary,
    writeRules,
    users: {
      table: name(users.table),
      key: users.keyColumn,
      kind: users.kindColumn,
    },
    factTable,
  }
  const transitions = transitionTables(reads.units)
  function observe(
    unit: SqlUnit,
    parsed: UnitParse,
    reader: string
  ): KeyObservation | undefined {
    if (!EXECUTED.has(unit.class)) return undefined
    const scope: Scope = {
      ...env,
      transitions: transitions.get(`${unit.schema}.${unit.name}`) ?? new Map(),
      plumbing: BOUNDARY_PLUMBING.has(reader),
    }
    const relations: ObservedRelation[] = []
    for (const statement of parsed.statements)
      relations.push(...judgeStatement(statement, scope))
    // Повнота: виклик функції домену поза позицією, яку судить блок
    // (`FROM` чи список виводу), — нерозсуджене відношення.
    const judgedCalls = relations.filter((r) => boundary.has(r.name)).length
    const allCalls = parsed.calls.filter((r) =>
      boundary.has(`${r.schema ?? "?"}.${r.name}`)
    ).length
    for (let i = judgedCalls; i < allCalls; i++)
      relations.push({ name: "call outside FROM" })
    // Нерозібране тіло з домену не видно: неповний розбір — сам читач
    // (fail-closed), поки не має рядка `exempt`.
    if (relations.length === 0 && parsed.complete) return undefined
    return { relations }
  }
  return { observe }
}

/**
 * Класи одиниць, чиї запити виконуються: тіло, подання, вираз політики.
 * Грант, коментар чи тригер лише називають об'єкт — це не читання.
 */
const EXECUTED: ReadonlySet<string> = new Set([
  "function",
  "procedure",
  "view",
  "materializedView",
  "policy",
])

/**
 * Перехідні таблиці тригерних функцій (`REFERENCING NEW TABLE AS …`): у
 * тілі функції ім'я — рядки таблиці тригера, тож воно судиться як вона.
 */
function transitionTables(
  units: readonly SqlUnit[]
): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>()
  for (const u of units) {
    if (u.class !== "trigger") continue
    const t = (u.tree as { CreateTrigStmt?: Node }).CreateTrigStmt
    const fn = qualifiedName(t?.funcname)
    if (t === undefined || fn === undefined) continue
    const relation = t.relation as { schemaname?: string; relname?: string }
    const names = out.get(fn) ?? new Map<string, string>()
    for (const rel of (t.transitionRels ?? []) as Node[]) {
      const name = (rel.TriggerTransition as Node | undefined)?.name
      if (typeof name === "string")
        names.set(name, `${relation.schemaname}.${relation.relname}`)
    }
    out.set(fn, names)
  }
  return out
}

interface Scope extends Env {
  /** Перехідні таблиці одиниці: ім'я → таблиця тригера. */
  transitions: ReadonlyMap<string, string>
  /** Одиниця — ланка ланцюга межі (`BOUNDARY_PLUMBING`). */
  plumbing: boolean
}

interface Env {
  tables: ReadonlyMap<string, TableKind>
  /** Колонки, що називають рядок таблиці: ключ, суб'єкт, кастомна роль, учасник. */
  rowColumns: ReadonlyMap<string, readonly string[]>
  /** Функції множини межі (без функцій виміру): їх переносить ланцюг межі. */
  setBoundary: ReadonlySet<string>
  boundary: ReadonlySet<string>
  writeRules: ReadonlySet<string>
  users: { table: string; key: string; kind: string }
  factTable: boolean
  /**
   * Множина учасників платформи судиться сама: її одиниця — читач, кожне
   * відношення якого судиться, чи одиниця поза доменом, що лише кличе таку
   * множину (знімок транзакції над живим варіантом).
   */
  memberSet(fn: string): boolean
}

/**
 * Таблиці каталогів з правилом запису: тригер на таблиці кличе функцію, що
 * читає `simetra.service_users`, на `INSERT` і на `UPDATE` (події — з
 * дерева `CREATE TRIGGER`).
 */
function writeRuleTables(
  reads: ModelReads,
  tables: ReadonlyMap<string, TableKind>
): Set<string> {
  const INSERT = 1 << 2
  const UPDATE = 1 << 4
  // Правило запису — лише одиниця ефектів таблиці (спека М9 §5.2): інша
  // тригерна функція, що читає факт (знімок прав), правилом не є.
  const readsFact = new Set(
    reads.units
      .filter(
        (u) =>
          u.class === "function" &&
          u.generator === "effects" &&
          reads
            .read(u)
            .relations.some(
              (r) => r.schema === PLATFORM_SCHEMA && r.name === SERVICE_USERS
            )
      )
      .map((u) => `${u.schema}.${u.name}`)
  )
  const events = new Map<string, number>()
  for (const u of reads.units) {
    if (u.class !== "trigger" || u.generator !== "effects") continue
    const t = (u.tree as { CreateTrigStmt?: Node }).CreateTrigStmt
    if (t === undefined) continue
    const relation = t.relation as { schemaname?: string; relname?: string }
    const fn = qualifiedName(t.funcname)
    if (fn === undefined || !readsFact.has(fn)) continue
    const table = `${relation.schemaname}.${relation.relname}`
    events.set(table, (events.get(table) ?? 0) | Number(t.events ?? 0))
  }
  return new Set(
    [...events]
      .filter(
        ([table, e]) =>
          tables.has(table) && (e & INSERT) !== 0 && (e & UPDATE) !== 0
      )
      .map(([table]) => table)
  )
}

function qualifiedName(funcname: unknown): string | undefined {
  const parts = ((funcname ?? []) as { String?: { sval?: string } }[]).map(
    (p) => p.String?.sval
  )
  if (parts.some((p) => p === undefined)) return undefined
  return parts.length === 1 ? `?.${parts[0]}` : parts.join(".")
}

/** Відношення блоку запиту: таблиця чи виклик функції в `FROM`. */
interface Item {
  alias: string
  table?: string
  fn?: string
  /** Тіло CTE, на яке посилається ім'я без схеми. */
  cte?: Node
  /** Блок, у чиєму `FROM` стоїть відношення. */
  home?: Block
  /** Перехідна таблиця тригера: записані рядки. */
  transition?: true
}

interface Block {
  items: Item[]
  conjuncts: unknown[]
  /** Виклики функцій у списку виводу (без псевдоніма — не судяться). */
  targetCalls: string[]
  /** Охопні блоки: корельований підзапит бачить їхні відношення. */
  outer: Block[]
}

/** Відношення домену в кожному блоці оператора з їхнім судом. */
function judgeStatement(statement: unknown, scope: Scope): ObservedRelation[] {
  const ctes = new Map<string, Node>()
  walk(statement, (node, key) => {
    if (key === "CommonTableExpr")
      ctes.set(node.ctename as string, node.ctequery as Node)
  })
  const resolve = (range: Node): string | undefined =>
    range.schemaname === undefined
      ? scope.transitions.get(range.relname as string)
      : undefined
  const out: ObservedRelation[] = []
  for (const block of blocks(statement, ctes, resolve)) {
    for (const call of block.targetCalls)
      if (scope.boundary.has(call)) out.push({ name: call })
    for (const item of block.items) {
      if (item.fn !== undefined) {
        if (!scope.boundary.has(item.fn)) continue
        const judgedBy: Judgement | undefined = wrapped(item, block)
          ? "serviceScope"
          : scope.plumbing && scope.setBoundary.has(item.fn)
            ? "boundaryPlumbing"
            : undefined
        out.push({
          name: item.fn,
          ...(judgedBy === undefined ? {} : { judgedBy }),
        })
        continue
      }
      if (item.table === undefined) continue
      const kind = tableKind(item.table, scope)
      if (kind === undefined) continue
      const table = resolved(item.table, scope)
      const judgedBy = judgeTable(item, kind, block, scope)
      out.push({
        name: table,
        ...(judgedBy !== undefined
          ? { judgedBy }
          : identifiedRow(item, block, scope.rowColumns.get(table) ?? [])
            ? { role: "row" as const }
            : {}),
      })
    }
  }
  return out
}

function tableKind(table: string, env: Env): TableKind | undefined {
  if (!table.startsWith("?.")) return env.tables.get(table)
  // Некваліфіковане ім'я — збіг у будь-якій схемі (fail-closed).
  const bare = table.slice(2)
  for (const [name, kind] of env.tables)
    if (name.endsWith(`.${bare}`)) return kind
  return undefined
}

function judgeTable(
  item: Item,
  kind: TableKind,
  block: Block,
  env: Scope
): Judgement | undefined {
  const name = resolved(item.table!, env)
  switch (kind.kind) {
    case "membershipCatalog":
    case "globalAssignments":
      return env.writeRules.has(name) ? "writeRule" : undefined
    case "membershipSource":
      return hasFactPredicate(block, item.alias, kind.user, env, {
        scope: kind.scope,
      })
        ? "fact"
        : undefined
    case "globalSource":
      return hasFactPredicate(block, item.alias, kind.user, env, {
        global: true,
      })
        ? "fact"
        : undefined
    case "boundarySnapshot":
      return wrapped(item, block)
        ? "serviceScope"
        : env.plumbing
          ? "boundaryPlumbing"
          : undefined
    case "scopeAssignments":
    case "scopedSource":
      return memberJoined(item, kind.member, block, env)
        ? "memberJoin"
        : undefined
  }
}

function resolved(table: string, env: Env): string {
  if (!table.startsWith("?.")) return table
  const bare = table.slice(2)
  return [...env.tables.keys()].find((n) => n.endsWith(`.${bare}`)) ?? table
}

/**
 * Роль рядка під перевіркою: перехідна таблиця тригера (записані рядки) чи
 * кон'юнкт блоку `<псевдонім>.<колонка рядка> = <зовнішнє>` або `= ANY
 * (<зовнішнє>)`, де колонка називає рядок (ключ, суб'єкт, кастомна роль,
 * учасник), а зовнішнє не посилається на відношення запиту — параметр,
 * змінна, аргумент функції. Ширший фільтр (скоуп, вид) роль не дає.
 */
function identifiedRow(
  item: Item,
  block: Block,
  columns: readonly string[]
): boolean {
  if (item.transition === true) return true
  const aliases = new Set(
    [block, ...block.outer].flatMap((b) => b.items.map((i) => i.alias))
  )
  const external = (node: unknown) => {
    let inner = true
    walk({ node }, (child, key) => {
      if (key !== "ColumnRef") return
      const ref = columnRef({ ColumnRef: child })!
      if (ref.length > 1 && aliases.has(ref[0]!)) inner = false
    })
    return inner
  }
  return block.conjuncts.some((c) => {
    const expr = (c as Node).A_Expr as Node | undefined
    if (expr === undefined) return false
    const op = ((expr.name ?? []) as { String?: { sval?: string } }[])
      .map((n) => n.String?.sval)
      .join(".")
    if (
      op !== "=" ||
      (expr.kind !== "AEXPR_OP" && expr.kind !== "AEXPR_OP_ANY")
    )
      return false
    const sides: [unknown, unknown][] =
      expr.kind === "AEXPR_OP_ANY"
        ? [[expr.lexpr, expr.rexpr]]
        : [
            [expr.lexpr, expr.rexpr],
            [expr.rexpr, expr.lexpr],
          ]
    return sides.some(([mine, other]) => {
      const ref = columnRef(mine)
      return (
        ref !== undefined &&
        ref.length === 2 &&
        ref[0] === item.alias &&
        columns.includes(ref[1]!) &&
        external(other)
      )
    })
  })
}

/**
 * (iii): умова блоку `<учасник>.<ключ> = <псевдонім>.<колонка учасника>`, де
 * учасник — відношення того самого блоку, що саме судиться (i) чи (ii):
 * довідник членства з правилом запису, джерело членства з предикатом факту
 * чи множина учасників платформи.
 */
function memberJoined(
  item: Item,
  column: string,
  block: Block,
  env: Env
): boolean {
  return [block, ...block.outer].some((home) =>
    home.items.some((member) => {
      if (member === item) return false
      const key = memberKey(member, home, env)
      if (key === undefined) return false
      return block.conjuncts.some((c) =>
        equalsColumns(c, [member.alias, key], [item.alias, column])
      )
    })
  )
}

/** Ключова колонка відношення-учасника, що судиться саме; інакше `undefined`. */
function memberKey(member: Item, block: Block, env: Env): string | undefined {
  if (member.table !== undefined) {
    const kind = tableKind(member.table, env)
    if (kind?.kind === "membershipCatalog")
      return env.writeRules.has(resolved(member.table, env))
        ? kind.key
        : undefined
    if (kind?.kind === "membershipSource")
      return hasFactPredicate(block, member.alias, kind.user, env, {
        scope: kind.scope,
      })
        ? kind.key
        : undefined
  }
  const fn =
    member.fn ?? (member.cte === undefined ? undefined : cteSet(member.cte))
  if (
    fn !== undefined &&
    MEMBER_SETS.some((m) => fn === `${PLATFORM_SCHEMA}.${m}`) &&
    env.memberSet(fn)
  )
    return "member"
  return undefined
}

/** CTE, що лише переносить рядки однієї множини учасників платформи. */
function cteSet(query: Node): string | undefined {
  const select = query.SelectStmt as Node | undefined
  const from = select?.fromClause as unknown[] | undefined
  if (from?.length !== 1) return undefined
  const item = fromItem(from[0], new Map(), () => undefined)
  return item?.fn
}

/**
 * (i): кон'юнкт блоку — предикат рівня факту над `<alias>.<user>`:
 * `NOT EXISTS («Користувачі» службового виду)` без таблиці факту чи
 * `NOT (EXISTS (…) AND NOT EXISTS (SELECT … FROM simetra.service_users f
 * WHERE f.user_id = <user> AND <рівень>))` з нею. Рівень — скоуп рядка
 * джерела членства чи глобальний.
 */
function hasFactPredicate(
  block: Block,
  alias: string,
  user: string,
  env: Env,
  level: { scope: string } | { global: true }
): boolean {
  const userRef = [alias, user]
  return block.conjuncts.some((c) => {
    const not = notArg(c)
    if (not === undefined) return false
    if (!env.factTable) return isServiceUserExists(not, userRef, env)
    const parts = andArgs(not)
    if (parts.length !== 2) return false
    const [service, noFact] = parts
    const factQuery = existsQuery(notArg(noFact))
    if (!isServiceUserExists(service, userRef, env) || factQuery === undefined)
      return false
    const from = factQuery.fromClause as unknown[] | undefined
    const fact =
      from?.length === 1
        ? fromItem(from[0], new Map(), () => undefined)
        : undefined
    if (fact?.table !== `${PLATFORM_SCHEMA}.${SERVICE_USERS}`) return false
    const where = conjunctsOf(factQuery.whereClause)
    const at = (left: string[], right: string[]) =>
      where.some((w) => equalsColumns(w, left, right))
    if (!at([fact.alias, "user_id"], userRef)) return false
    return "global" in level
      ? where.some((w) => isNullTest(w, [fact.alias, "scope_kind_id"]))
      : at([fact.alias, "scope"], [alias, level.scope])
  })
}

/** `EXISTS (SELECT 1 FROM <users> su WHERE su.<key> = <user> AND su.<kind> …)`. */
function isServiceUserExists(
  node: unknown,
  userRef: string[],
  env: Env
): boolean {
  const query = existsQuery(node)
  if (query === undefined) return false
  const from = query.fromClause as unknown[] | undefined
  const users =
    from?.length === 1
      ? fromItem(from[0], new Map(), () => undefined)
      : undefined
  if (users?.table !== env.users.table) return false
  const where = conjunctsOf(query.whereClause)
  return (
    where.some((w) =>
      equalsColumns(w, [users.alias, env.users.key], userRef)
    ) && where.some((w) => mentionsColumn(w, [users.alias, env.users.kind]))
  )
}

/** (iv): кон'юнкт `simetra.rights_service_scope(<вид>, <alias>.<колонка>)`. */
function wrapped(item: Item, block: Block): boolean {
  return block.conjuncts.some((c) => {
    const call = (c as Node).FuncCall as Node | undefined
    if (call === undefined) return false
    if (qualifiedName(call.funcname) !== `${PLATFORM_SCHEMA}.${SERVICE_SCOPE}`)
      return false
    const args = (call.args ?? []) as unknown[]
    const ref = columnRef(args[1])
    return ref !== undefined && ref.length === 2 && ref[0] === item.alias
  })
}

// --- Обхід дерева -------------------------------------------------------

function walk(value: unknown, visit: (node: Node, key: string) => void): void {
  if (Array.isArray(value)) {
    for (const v of value) walk(v, visit)
    return
  }
  if (typeof value !== "object" || value === null) return
  for (const [key, child] of Object.entries(value as Node)) {
    if (typeof child === "object" && child !== null && !Array.isArray(child))
      visit(child as Node, key)
    walk(child, visit)
  }
}

/**
 * Блоки запиту оператора: кожен SELECT (зокрема гілки `UNION`, CTE й
 * підзапити) і `FROM`/`USING` операторів DML з охопними блоками. Ціль DML
 * не читання.
 */
function blocks(
  statement: unknown,
  ctes: ReadonlyMap<string, Node>,
  resolve: (range: Node) => string | undefined
): Block[] {
  const out: Block[] = []
  const visit = (value: unknown, key: string, outer: Block[]): void => {
    if (Array.isArray(value)) {
      for (const v of value) visit(v, key, outer)
      return
    }
    if (typeof value !== "object" || value === null) return
    const node = value as Node
    let next = outer
    const add = (from: unknown, where: unknown, targets: unknown) => {
      const b = block(from, where, targets, outer, ctes, resolve)
      out.push(b)
      next = [...outer, b]
    }
    if (
      (key === "SelectStmt" || key === "larg" || key === "rarg") &&
      (node.op === undefined || node.op === "SETOP_NONE")
    )
      add(node.fromClause, node.whereClause, node.targetList)
    else if (key === "UpdateStmt")
      add(node.fromClause, node.whereClause, undefined)
    else if (key === "DeleteStmt")
      add(node.usingClause, node.whereClause, undefined)
    for (const [k, child] of Object.entries(node)) visit(child, k, next)
  }
  visit(statement, "", [])
  return out
}

function block(
  from: unknown,
  where: unknown,
  targets: unknown,
  outer: Block[],
  ctes: ReadonlyMap<string, Node>,
  resolve: (range: Node) => string | undefined
): Block {
  const items: Item[] = []
  const quals: unknown[] = []
  const collect = (node: unknown) => {
    const join = (node as Node).JoinExpr as Node | undefined
    if (join !== undefined) {
      collect(join.larg)
      collect(join.rarg)
      if (join.quals !== undefined) quals.push(join.quals)
      return
    }
    const item = fromItem(node, ctes, resolve)
    if (item !== undefined) items.push(item)
  }
  for (const node of (from ?? []) as unknown[]) collect(node)
  const targetCalls: string[] = []
  for (const target of (targets ?? []) as Node[]) {
    const call = (
      (target.ResTarget as Node | undefined)?.val as Node | undefined
    )?.FuncCall as Node | undefined
    const name = call === undefined ? undefined : qualifiedName(call.funcname)
    if (name !== undefined) targetCalls.push(name)
  }
  const result: Block = {
    items,
    conjuncts: [where, ...quals].flatMap(conjunctsOf),
    targetCalls,
    outer,
  }
  for (const item of items) item.home = result
  return result
}

function fromItem(
  node: unknown,
  ctes: ReadonlyMap<string, Node>,
  resolve: (range: Node) => string | undefined
): Item | undefined {
  const range = (node as Node).RangeVar as Node | undefined
  if (range !== undefined) {
    const relname = range.relname as string
    const schema = range.schemaname as string | undefined
    const alias =
      ((range.alias as Node | undefined)?.aliasname as string | undefined) ??
      relname
    const cte = schema === undefined ? ctes.get(relname) : undefined
    if (cte !== undefined) return { alias, cte }
    const transition = resolve(range)
    return transition === undefined
      ? { alias, table: `${schema ?? "?"}.${relname}` }
      : { alias, table: transition, transition: true }
  }
  const fn = (node as Node).RangeFunction as Node | undefined
  if (fn === undefined) return undefined
  const alias = fn.alias as Node | undefined
  const first = (
    (fn.functions as { List?: { items?: Node[] } }[] | undefined)?.[0]?.List
      ?.items?.[0] as Node | undefined
  )?.FuncCall as Node | undefined
  const name = first === undefined ? undefined : qualifiedName(first.funcname)
  if (name === undefined) return undefined
  return {
    alias: (alias?.aliasname as string | undefined) ?? name.split(".").at(-1)!,
    fn: name,
  }
}

function conjunctsOf(node: unknown): unknown[] {
  if (node === undefined || node === null) return []
  const bool = (node as Node).BoolExpr as Node | undefined
  if (bool?.boolop === "AND_EXPR")
    return ((bool.args ?? []) as unknown[]).flatMap(conjunctsOf)
  return [node]
}

function andArgs(node: unknown): unknown[] {
  const bool = (node as Node).BoolExpr as Node | undefined
  return bool?.boolop === "AND_EXPR" ? ((bool.args ?? []) as unknown[]) : []
}

function notArg(node: unknown): unknown {
  const bool = (node as Node | undefined)?.BoolExpr as Node | undefined
  if (bool?.boolop !== "NOT_EXPR") return undefined
  return ((bool.args ?? []) as unknown[])[0]
}

function existsQuery(node: unknown): Node | undefined {
  const link = (node as Node | undefined)?.SubLink as Node | undefined
  if (link?.subLinkType !== "EXISTS_SUBLINK") return undefined
  return (link.subselect as Node).SelectStmt as Node
}

function columnRef(node: unknown): string[] | undefined {
  const ref = (node as Node | undefined)?.ColumnRef as Node | undefined
  if (ref === undefined) return undefined
  return ((ref.fields ?? []) as { String?: { sval?: string } }[]).map(
    (f) => f.String?.sval ?? "*"
  )
}

function sameRef(a: string[] | undefined, b: readonly string[]): boolean {
  return (
    a !== undefined && a.length === b.length && a.every((x, i) => x === b[i])
  )
}

/** `a = b` у будь-якому порядку. */
function equalsColumns(
  node: unknown,
  left: readonly string[],
  right: readonly string[]
): boolean {
  const expr = (node as Node).A_Expr as Node | undefined
  if (expr?.kind !== "AEXPR_OP") return false
  const op = ((expr.name ?? []) as { String?: { sval?: string } }[])
    .map((n) => n.String?.sval)
    .join(".")
  if (op !== "=") return false
  const l = columnRef(expr.lexpr)
  const r = columnRef(expr.rexpr)
  return (
    (sameRef(l, left) && sameRef(r, right)) ||
    (sameRef(l, right) && sameRef(r, left))
  )
}

function isNullTest(node: unknown, column: readonly string[]): boolean {
  const test = (node as Node).NullTest as Node | undefined
  return (
    test?.nulltesttype === "IS_NULL" && sameRef(columnRef(test.arg), column)
  )
}

function mentionsColumn(node: unknown, column: readonly string[]): boolean {
  let found = false
  walk({ node }, (child, key) => {
    if (key === "ColumnRef" && sameRef(columnRef({ ColumnRef: child }), column))
      found = true
  })
  return found
}

// --- Таблиця класів ---------------------------------------------------------

/**
 * Читачі прав і їхні вердикти (спека прав §7, «класифікація читачів»). Новий
 * читач додає рядок, інакше страж (`rights-readers.test.ts`) червоний.
 */
export const RIGHTS_READERS: readonly ReaderRow[] = [
  {
    reader: "access:policy:public.<membership>.<membership>_scope_delete",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "access:policy:public.<membership>.<membership>_scope_insert",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "access:policy:public.<membership>.<membership>_scope_read",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "access:policy:public.<membership>.<membership>_scope_update",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader:
      "access:policy:public.<scopeAssignments>.<scopeAssignments>_scope_delete",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader:
      "access:policy:public.<scopeAssignments>.<scopeAssignments>_scope_insert",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader:
      "access:policy:public.<scopeAssignments>.<scopeAssignments>_scope_read",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader:
      "access:policy:public.<scopeAssignments>.<scopeAssignments>_scope_update",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "access:policy:public.<table>.<table>_scope_delete",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "access:policy:public.<table>.<table>_scope_insert",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "access:policy:public.<table>.<table>_scope_read",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "access:policy:public.<table>.<table>_scope_update",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "app:setFunction",
    verdicts: { serviceLevel: { class: "exempt", reason: "appBoundary" } },
  },
  {
    reader: "catalogCommand:function:invitation_accept(bytea)",
    verdicts: {
      serviceLevel: { class: "readJudged", relations: ["rowUnderCheck"] },
    },
  },
  {
    reader: "catalogCommand:function:invitation_put(uuid,bytea)",
    verdicts: {
      serviceLevel: { class: "readJudged", relations: ["rowUnderCheck"] },
    },
  },
  {
    reader: "catalogCommand:function:principal_provision(uuid,uuid,text,text)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader:
      "catalogCommand:function:public.<globalAssignments>_delete(uuid,int8)",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader:
      "catalogCommand:function:public.<globalAssignments>_mark_deletion(uuid,int8,bool)",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader:
      "catalogCommand:function:public.<globalAssignments>_save(jsonb,int8,jsonb)",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader: "catalogCommand:function:public.<membership>_delete(uuid,int8)",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader:
      "catalogCommand:function:public.<membership>_invitation_issue(uuid,bytea)",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader:
      "catalogCommand:function:public.<membership>_mark_deletion(uuid,int8,bool)",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader:
      "catalogCommand:function:public.<membership>_principal_provision(uuid,uuid,text,text)",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader:
      "catalogCommand:function:public.<membership>_save(jsonb,int8,jsonb)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader:
      "catalogCommand:function:public.<scopeAssignments>_delete(uuid,int8)",
    verdicts: {
      serviceLevel: { class: "writeJudged", relations: ["rowUnderCheck"] },
    },
  },
  {
    reader:
      "catalogCommand:function:public.<scopeAssignments>_mark_deletion(uuid,int8,bool)",
    verdicts: {
      serviceLevel: { class: "writeJudged", relations: ["rowUnderCheck"] },
    },
  },
  {
    reader:
      "catalogCommand:function:public.<scopeAssignments>_save(jsonb,int8,jsonb)",
    verdicts: {
      serviceLevel: {
        class: "readJudged",
        relations: ["referenceUnderRls", "rowUnderCheck"],
      },
    },
  },
  {
    reader: "catalogCommand:function:public.<table>_save(jsonb,int8,jsonb)",
    verdicts: {
      serviceLevel: { class: "readJudged", relations: ["referenceUnderRls"] },
    },
  },
  {
    reader: "effects:function:public.<membership>_simetra_effects()",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader: "membership:function:public.<membership>_member_scopes()",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader: "membership:function:public.<membership>_my_member(uuid)",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader: "rights:function:rights_container_held_of(uuid,text)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_container_held(text)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_detail_of(uuid)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_dimension_values_live(uuid)",
    verdicts: { serviceLevel: { class: "exempt", reason: "dimensionNarrows" } },
  },
  {
    reader: "rights:function:rights_member(uuid,uuid,uuid)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_mine_live()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_mine()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_mine(text,text)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_my_scopes_live()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_my_scopes()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_scope_set_live(uuid)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_scope_set_of(uuid,uuid)",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader: "rights:function:rights_scope_set(uuid)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_scopes_of(uuid)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_visible_users_of(uuid)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_visible_users()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rights:function:rights_who(text,text,uuid,uuid)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rightsClientSnapshot:function:rights_client_snapshot()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rightsExplain:function:rights_explain(text,uuid,uuid)",
    verdicts: {
      serviceLevel: { class: "readJudged", relations: ["rowUnderCheck"] },
    },
  },
  {
    reader:
      "rightsGuards:function:public.<globalAssignments>_simetra_rights_snapshot()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rightsGuards:function:public.<globalAssignments>_simetra_rights()",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader:
      "rightsGuards:function:public.<membership>_simetra_rights_members_delete()",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader:
      "rightsGuards:function:public.<membership>_simetra_rights_members_insert()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader:
      "rightsGuards:function:public.<membership>_simetra_rights_members_update()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader:
      "rightsGuards:function:public.<membership>_simetra_rights_snapshot()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader:
      "rightsGuards:function:public.<scopeAssignments>_simetra_rights_snapshot()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rightsGuards:function:public.<scopeAssignments>_simetra_rights()",
    verdicts: {
      serviceLevel: { class: "writeJudged", relations: ["rowUnderCheck"] },
    },
  },
  {
    reader: "rightsGuards:function:public.<table>_simetra_rights_snapshot()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader:
      "rightsGuards:function:public.<users>_simetra_rights_<users>_insert()",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader: "rightsGuards:function:public.<users>_simetra_rights_snapshot()",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
  {
    reader: "rightsGuards:function:rights_tx_check()",
    verdicts: {
      serviceLevel: { class: "readJudged", relations: ["rowUnderCheck"] },
    },
  },
  {
    reader:
      "rightsSignal:function:public.<globalAssignments>_simetra_rights_signal()",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader: "rightsSignal:function:public.<membership>_simetra_rights_signal()",
    verdicts: { serviceLevel: { class: "writeJudged" } },
  },
  {
    reader:
      "rightsSignal:function:public.<scopeAssignments>_simetra_rights_signal()",
    verdicts: { serviceLevel: { class: "exempt", reason: "signalFanOut" } },
  },
  {
    reader: "rightsSignal:function:public.<table>_simetra_rights_signal()",
    verdicts: { serviceLevel: { class: "exempt", reason: "signalFanOut" } },
  },
  {
    reader: "signal:function:signal_topic_allowed(text,bool)",
    verdicts: { serviceLevel: { class: "readJudged" } },
  },
]
