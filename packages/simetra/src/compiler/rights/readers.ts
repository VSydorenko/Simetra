import { PLATFORM_SCHEMA } from "simetra/model"
import type { CompiledModel } from "../compile"
import type { SqlParser } from "../sql/parse"
import type { PlpgsqlParser } from "../sql/plpgsql"
import { unitReads, type UnitReads } from "../sql/reads"
import type { SqlUnit, VerbatimUnit } from "../sql/units"
import { readerKey, verbatimSetFunctions } from "./reader-key"

/** Читач: одиниця чи запит, що називає відношення прав. */
export interface RightsReader {
  reader: string
  identity: string
  /** Відношення й функції прав; порожньо — тіло не прочитано до кінця. */
  relations: readonly string[]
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

/** Читачі прав серед одиниць моделі. */
export function modelReaders(
  model: CompiledModel,
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): RightsReader[] {
  // Без «Користувачів» службових користувачів немає (спека М9 §5.2).
  if (model.contracts.users === undefined) return []
  const names = rightsNames(model)
  const verbatim = verbatimUnits(model)
  const transitions = transitionTables(model.sqlUnits)
  return verbatim.flatMap((unit, i) => {
    if (!EXECUTED.has(unit.class)) return []
    const found = readerOf(
      unit,
      unitReads(unit, verbatim, parse, plpgsql),
      names,
      transitions.get(`${unit.schema}.${unit.name}`)
    )
    return found === undefined
      ? []
      : [
          {
            reader: readerKey(model.sqlUnits[i]!, model),
            identity: unit.identity,
            relations: found,
          },
        ]
  })
}

/**
 * Те саме для запиту застосування (T2): відношення прав, які він читає, чи
 * `undefined`, коли не читає жодного. Нерозбірний текст — читач (fail-closed).
 */
export function statementReads(
  model: CompiledModel,
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): (sql: string) => readonly string[] | undefined {
  const names = rightsNames(model)
  const verbatim = verbatimUnits(model)
  return (sql) => {
    const parsed = parse(sql)
    if (!parsed.ok || parsed.statements.length !== 1) return []
    const unit: VerbatimUnit = {
      class: "view",
      identity: "statement",
      schema: "",
      name: "statement",
      file: "",
      line: 0,
      sql,
      tree: parsed.statements[0]!.stmt,
    }
    return readerOf(unit, unitReads(unit, verbatim, parse, plpgsql), names)
  }
}

/** Читачі без рядка переліку й рядки без читача; порожньо — сходиться. */
export function readerProblems(
  seen: readonly RightsReader[],
  rows: readonly string[]
): string[] {
  const readers = new Map(seen.map((r) => [r.reader, r]))
  return [
    ...rows
      .filter((row, i) => rows.indexOf(row) !== i)
      .map((row) => `duplicate row ${row}`),
    ...rows
      .filter((row) => !readers.has(row))
      .map((row) => `stale row ${row}: no reader in any model`),
    ...[...readers.values()]
      .filter((r) => !rows.includes(r.reader))
      .map(
        (r) =>
          `unlisted reader ${r.reader}: ${r.identity} [${r.relations.join(", ")}]`
      ),
  ]
}

/** Таблиці членства, призначень і їхніх джерел та функції межі тенанта. */
function rightsNames(model: CompiledModel): ReadonlySet<string> {
  const c = model.contracts
  return new Set([
    ...[
      ...c.membership.map((m) => m.table),
      ...c.rightsCatalogs.map((r) => r.assignments.table),
      ...c.membershipSources.map((s) => s.table),
      ...c.assignmentSources.map((s) => s.table),
      ...verbatimSetFunctions(model),
      ...c.accessDimensions.flatMap((d) =>
        "function" in d.values ? [d.values.function] : []
      ),
    ].map((q) => `${q.schema}.${q.name}`),
    `${PLATFORM_SCHEMA}.rights_scope_set`,
    `${PLATFORM_SCHEMA}.rights_scope_set_live`,
    // Знімок множин межі: його читач — теж читач межі.
    `${PLATFORM_SCHEMA}.rights_tx_scope_sets`,
  ])
}

/** Ціль політики чи вставки: оператор її називає, але не читає. */
function targetOf(tree: unknown): string | undefined {
  const node = tree as {
    CreatePolicyStmt?: { table?: { schemaname?: string; relname?: string } }
    InsertStmt?: { relation?: { schemaname?: string; relname?: string } }
  }
  const target = node.CreatePolicyStmt?.table ?? node.InsertStmt?.relation
  return target && `${target.schemaname}.${target.relname}`
}

function readerOf(
  unit: VerbatimUnit,
  reads: UnitReads,
  names: ReadonlySet<string>,
  transitions?: ReadonlyMap<string, string>
): readonly string[] | undefined {
  const relations = reads.relations.map(
    (r) => transitions?.get(r.name) ?? `${r.schema ?? "?"}.${r.name}`
  )
  // Лише одна згадка: підзапит до тієї самої таблиці — читання.
  const target = relations.indexOf(targetOf(unit.tree) ?? "")
  const found = new Set(
    [
      ...relations.filter((_, i) => i !== target),
      ...reads.calls.map((r) => `${r.schema ?? "?"}.${r.name}`),
    ].filter((name) => names.has(name))
  )
  return found.size === 0 && reads.complete ? undefined : [...found].sort()
}

/**
 * Перехідні таблиці тригерних функцій (`REFERENCING NEW TABLE AS …`): у тілі
 * функції ім'я — рядки таблиці тригера.
 */
function transitionTables(
  units: readonly SqlUnit[]
): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>()
  for (const unit of units) {
    const trigger = (
      unit.tree as {
        CreateTrigStmt?: {
          funcname?: { String?: { sval?: string } }[]
          relation?: { schemaname?: string; relname?: string }
          transitionRels?: { TriggerTransition?: { name?: string } }[]
        }
      }
    ).CreateTrigStmt
    if (trigger === undefined) continue
    const fn = (trigger.funcname ?? []).map((n) => n.String?.sval).join(".")
    const names = out.get(fn) ?? new Map<string, string>()
    for (const { TriggerTransition: t } of trigger.transitionRels ?? [])
      if (t?.name !== undefined)
        names.set(
          t.name,
          `${trigger.relation?.schemaname}.${trigger.relation?.relname}`
        )
    out.set(fn, names)
  }
  return out
}

function verbatimUnits(model: CompiledModel): VerbatimUnit[] {
  return model.sqlUnits.map((u) => ({
    ...u,
    file: u.file ?? "",
    line: u.line ?? 0,
  }))
}
