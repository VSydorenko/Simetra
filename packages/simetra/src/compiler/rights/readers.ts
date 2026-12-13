import type { CompiledModel } from "../compile"
import type { SqlParser } from "../sql/parse"
import { functionBodyText, type PlpgsqlParser } from "../sql/plpgsql"
import { unitReads } from "../sql/reads"
import type { SqlUnit, VerbatimUnit } from "../sql/units"
import { readerKey } from "./reader-key"
import { prepareServiceLevel } from "./reader-service-level"
import {
  EXEMPT_REASONS,
  type BodyNames,
  type KeyCheck,
  type ModelReads,
  type ReaderKey,
  type ReaderObservation,
  type KeyContext,
  type ReaderRow,
  type RelationKind,
  type RowShape,
  type UnitParse,
  type Verdict,
} from "./reader-types"

/** Перевірки вмісту — закрита мапа на ключ. */
export const KEY_CHECKS: Record<ReaderKey, KeyCheck> = {
  serviceLevel: { prepare: prepareServiceLevel },
}

// --- Спостереження моделі -------------------------------------------------

/** Читачі моделі: кожна одиниця з домену хоч одного ключа. */
export function observeReaders(
  model: CompiledModel,
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): ReaderObservation[] {
  const reads = modelReads(model, parse, plpgsql)
  const contexts = keyContexts(model, reads)
  return model.sqlUnits.flatMap((unit): ReaderObservation[] => {
    const observed = observeUnit(
      unit,
      reads.read(unit),
      readerKey(unit, model),
      contexts
    )
    return observed === undefined ? [] : [observed]
  })
}

/**
 * Суд запитів застосування (T2) тим самим розбором і тими самими
 * перевірками ключів, що й одиниць моделі: кожен виданий оператор
 * судиться як запит, що виконується як є (тіла й `search_path` функції в
 * нього немає), під ключем читача `reader`. Нерозбірний текст чи кілька
 * операторів — неповний розбір у кожному ключі (fail-closed).
 */
export function statementObserver(
  model: CompiledModel,
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): (reader: string, sql: string) => ReaderObservation | undefined {
  const reads = modelReads(model, parse, plpgsql)
  const contexts = keyContexts(model, reads)
  return (reader, sql) => {
    const identity = `statement:${reader}`
    const parsed = parse(sql)
    if (!parsed.ok || parsed.statements.length !== 1) {
      const keys: ReaderObservation["keys"] = {}
      for (const [key] of contexts) keys[key] = { relations: [] }
      return { reader, identity, complete: false, keys }
    }
    const unit: VerbatimUnit = {
      class: "view",
      identity,
      schema: "",
      name: reader,
      file: "",
      line: 0,
      sql,
      tree: parsed.statements[0]!.stmt,
    }
    const read = unitReads(unit, reads.verbatim, parse, plpgsql)
    return observeUnit({ ...unit, module: "" }, read, reader, contexts)
  }
}

type KeyContexts = readonly (readonly [ReaderKey, KeyContext])[]

function keyContexts(model: CompiledModel, reads: ModelReads): KeyContexts {
  return (Object.keys(KEY_CHECKS) as ReaderKey[]).flatMap((key) => {
    const ctx = KEY_CHECKS[key].prepare(model, reads)
    return ctx === undefined ? [] : [[key, ctx] as const]
  })
}

function observeUnit(
  unit: SqlUnit,
  parsed: UnitParse,
  reader: string,
  contexts: KeyContexts
): ReaderObservation | undefined {
  const keys: ReaderObservation["keys"] = {}
  for (const [key, ctx] of contexts) {
    const observed = ctx.observe(unit, parsed, reader)
    if (observed !== undefined) keys[key] = observed
  }
  if (Object.keys(keys).length === 0) return undefined
  return { reader, identity: unit.identity, complete: parsed.complete, keys }
}

/** Розбір одиниць моделі з кешем — спільний для одиниць і запитів T2. */
function modelReads(
  model: CompiledModel,
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): ModelReads & { verbatim: readonly VerbatimUnit[] } {
  const verbatim = model.sqlUnits.map((u): VerbatimUnit => ({
    ...u,
    file: u.file ?? "",
    line: u.line ?? 0,
  }))
  const byIdentity = new Map(verbatim.map((u) => [u.identity, u]))
  const cache = new Map<string, UnitParse>()
  const names = new Map<string, BodyNames>()
  return {
    verbatim,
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
    names: (unit) => {
      let found = names.get(unit.identity)
      if (found === undefined) {
        found = unitNames(unit, plpgsql)
        names.set(unit.identity, found)
      }
      return found
    },
  }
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
  const reasons: Record<
    string,
    {
      level: string
      shapes?: readonly RowShape[]
      kinds?: readonly RelationKind[]
      readers?: readonly string[]
    }
  > = EXEMPT_REASONS[key]
  if (verdict.class === "exempt") {
    const reason = reasons[verdict.reason]
    if (reason?.level !== "reader")
      return [
        `${reader}: ${String(verdict.reason)} is not a reader-level reason`,
      ]
    // Причина з закритим переліком читачів — лише для них.
    if (reason.readers !== undefined && !reason.readers.includes(reader))
      return [
        `${reader}: ${String(verdict.reason)} is not allowed for this reader`,
      ]
    // Виняток читача — лише для повного розбору й відношень форми причини.
    return seen.flatMap((o) => [
      ...(o.complete ? [] : [`${reader} (${o.identity}): incomplete parse`]),
      ...o.keys[key]!.relations.filter(
        (r) => r.kind === undefined || !reason.kinds!.includes(r.kind)
      ).map(
        (r) =>
          `${reader} (${o.identity}): ${r.name} is outside the shape of ${String(verdict.reason)}`
      ),
    ])
  }
  const problems: string[] = []
  const declared = verdict.relations ?? []
  for (const reason of declared)
    if (reasons[reason]?.level !== "relation")
      problems.push(
        `${reader}: ${String(reason)} is not a relation-level reason`
      )
  const used = new Set<string>()
  let readTime = false
  for (const o of seen) {
    if (!o.complete)
      problems.push(`${reader} (${o.identity}): incomplete parse`)
    for (const r of o.keys[key]!.relations) {
      if (r.judgedBy === undefined) {
        // Причина відношення звільняє лише відношення своєї форми.
        const covering = declared.filter(
          (reason) =>
            r.role !== undefined &&
            reasons[reason]?.shapes?.includes(r.role) === true
        )
        if (covering.length > 0) {
          for (const reason of covering) used.add(reason)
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
  for (const reason of declared)
    if (!used.has(reason))
      problems.push(
        `${reader}: relation exemption ${String(reason)} matches no relation`
      )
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

/**
 * Зовнішні імена тіла (`BodyNames`). Директива `#variable_conflict
 * use_column` віддає перевагу колонці, тож жодне ім'я тіла не зовнішнє.
 */
function unitNames(unit: SqlUnit, plpgsql: PlpgsqlParser): BodyNames {
  const none: BodyNames = { variables: new Set(), params: new Set() }
  const fn = (unit.tree as { CreateFunctionStmt?: Record<string, unknown> })
    .CreateFunctionStmt
  if (fn === undefined) return none
  const params = new Set<string>()
  for (const p of (fn.parameters ?? []) as {
    FunctionParameter?: { name?: string }
  }[]) {
    const name = p.FunctionParameter?.name
    if (name !== undefined) params.add(name)
  }
  const body = plpgsql(unit.sql)
  if (!body.ok || body.fn === undefined)
    return { variables: new Set(), functionName: unit.name, params }
  if (
    /^\s*#variable_conflict\s+use_column\b/i.test(
      functionBodyText(unit.sql) ?? ""
    )
  )
    return none
  return {
    variables: new Set(body.fn.variables.map((v) => v.name)),
    functionName: unit.name,
    params,
  }
}
