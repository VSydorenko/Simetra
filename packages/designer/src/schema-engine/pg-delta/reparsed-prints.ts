import { FactBase, type Fact } from "@supabase/pg-delta"
import { reparsedPrint } from "simetra/compiler"

/**
 * Поля фактів із друком `pg_get_*`. Решта — імена, мітки енаму, коментарі:
 * там текст, схожий на вираз, — дані, а не SQL.
 */
const PRINTED = [
  "def",
  "expr",
  "generatedExpr",
  "partitionKey",
  "partitionBound",
  "usingExpr",
  "checkExpr",
  "where",
] as const

function reduced(fact: Fact): Fact {
  // `default` — друк лише в домену; у факту колонки типове значення — `expr`
  const fields: readonly string[] =
    fact.id.kind === "domain" ? [...PRINTED, "default"] : PRINTED
  const changed = fields.flatMap((field) => {
    const print = fact.payload[field]
    if (typeof print !== "string") return []
    const text = reparsedPrint(print)
    return text === print ? [] : [[field, text] as const]
  })
  return changed.length === 0
    ? fact
    : { ...fact, payload: { ...fact.payload, ...Object.fromEntries(changed) } }
}

/**
 * Витяг, у якому приведення над масивом має одну форму друку, хоч би скільки
 * разів базу відтворювали з тексту (`reparsedPrint`). Тут, а не в місцях
 * порівняння: з цієї бази фактів беруться і план двигуна, і модель каталогу.
 */
export function withReparsedPrints(source: FactBase): FactBase {
  const before = source.facts()
  const facts = before.map(reduced)
  if (facts.every((fact, i) => fact === before[i])) return source
  const out = new FactBase(
    facts,
    [...source.edges],
    source.source,
    source.referenceOnly
  )
  // Конструктор не переносить діагностики (див. `withColumnOrder`)
  out.diagnostics.push(...source.diagnostics)
  return out
}
