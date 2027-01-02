import { reparsedPrint } from "simetra/compiler"
import type { ApplyTransaction } from "./port"

/**
 * Правила таблиць групи з каталогу бази: факти, за якими план їх знімає й за
 * якими їх судить §8.1 спеки промоції.
 */

/** Частини правила, однакові для кожного виду; рядок `RULES_SQL`. */
type RuleRow<K extends string, F> = {
  kind: K
  schema: string
  table: string
  name: string
  /** Лише зовнішній ключ: куди він веде. */
  toSchema: string | null
  toTable: string | null
  /** Чи стоїть зовнішній ключ або `USING INDEX` на первинному ключі. */
  onPrimaryKey: boolean | null
  facts: F
}

/** Чинне правило таблиці групи з фактами, за якими його судить §8.1. */
export type GroupRule =
  | RuleRow<"policy" | "replicaIdentity", null>
  | RuleRow<"trigger" | "rule", ReactionFacts>
  | RuleRow<"constraint", CheckFacts | KeyFacts>
  | RuleRow<"primaryKey" | "index", KeyFacts>
  | RuleRow<"foreignKey", ForeignKeyFacts>

/** Тригер чи правило перезапису. */
export interface ReactionFacts {
  definition: string
  /** `tgenabled` / `ev_enabled`: `D` — вимкнене. */
  enabled: "O" | "D" | "R" | "A"
}

export interface CheckFacts {
  type: "c"
  definition: string
  /** Кожна колонка, яку читає вираз; рядок цілим — усі колонки таблиці. */
  columns: string[]
  validated: boolean
}

/** Первинний ключ, унікальність, `EXCLUDE` чи окремий індекс (`i`). */
export interface KeyFacts {
  type: "p" | "u" | "x" | "i"
  definition: string
  /**
   * Кожна колонка, від якої індекс залежить: ключ, вираз, предикат, `INCLUDE`;
   * рядок цілим — усі колонки таблиці.
   */
  columns: string[]
  /** Ключові елементи за порядком; `column: null` — вираз. */
  keys: { column: string | null; opclass: string; collation: string | null }[]
  unique: boolean
  nullsNotDistinct: boolean
  predicate: string | null
  deferrable: boolean
  deferred: boolean
  valid: boolean
  ready: boolean
}

export interface ForeignKeyFacts {
  definition: string
  /** `from` — колонка таблиці ключа, `to` — таблиці, на яку він веде. */
  pairs: { from: string; to: string }[]
  /** `confmatchtype`: `s` — `SIMPLE`, `f` — `FULL`. */
  match: "s" | "f" | "p"
  /** `confupdtype` / `confdeltype`: `a`, `r`, `c`, `n`, `d`. */
  onUpdate: ForeignKeyAction
  onDelete: ForeignKeyAction
  deferrable: boolean
  deferred: boolean
  validated: boolean
}

/** `NO ACTION`, `RESTRICT`, `CASCADE`, `SET NULL`, `SET DEFAULT`. */
export type ForeignKeyAction = "a" | "r" | "c" | "n" | "d"

/**
 * Правила таблиць групи й ключі, що ведуть у неї. Індекс обмеження йде разом із
 * ним; `NOT NULL` — не звідси: його несе колонка. Один запит і для зняття, і для
 * суду: знятого правила, якого суд не бачив би, бути не може.
 *
 * Колонки, які читає вираз чи предикат індексу, — із залежностей: `indkey` їх не
 * називає. Рядок цілим (`f(t.*)`) залежності не лишає, тож його видно лише в
 * дереві виразу; `CHECK` несе його нулем у `conkey`.
 */
const RULES_SQL = `
WITH g AS (
  SELECT c.oid, n.nspname::text AS schema, c.relname::text AS "table"
  FROM pg_catalog.json_to_recordset($1::pg_catalog.json) AS x(schema text, name text)
  JOIN pg_catalog.pg_namespace n ON n.nspname = x.schema
  JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = x.name
), keys AS (
  SELECT g.schema, g."table", coalesce(k.conname, c.relname)::text AS name,
    coalesce(k.contype::text, 'i') AS type,
    pg_catalog.json_build_object(
      'type', coalesce(k.contype::text, 'i'),
      'definition', CASE WHEN k.oid IS NULL THEN pg_catalog.pg_get_indexdef(i.indexrelid)
        ELSE pg_catalog.pg_get_constraintdef(k.oid) END,
      'columns', (
        SELECT coalesce(pg_catalog.json_agg(a.attname ORDER BY a.attnum), '[]'::pg_catalog.json)
        FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = g.oid AND a.attnum > 0 AND NOT a.attisdropped
          AND (a.attnum = ANY (i.indkey::pg_catalog.int2[]) OR a.attnum = ANY (d.columns)
            OR pg_catalog.concat(i.indexprs, i.indpred) LIKE '%:varattno 0 %')),
      'keys', (
        SELECT pg_catalog.json_agg(pg_catalog.json_build_object(
          'column', a.attname,
          'opclass', pg_catalog.quote_ident(opn.nspname) || '.' || pg_catalog.quote_ident(op.opcname),
          'collation', pg_catalog.quote_ident(cn.nspname) || '.' || pg_catalog.quote_ident(co.collname)
        ) ORDER BY p.at)
        FROM pg_catalog.generate_series(0, i.indnkeyatts - 1) AS p(at)
        JOIN pg_catalog.pg_opclass op ON op.oid = i.indclass[p.at]
        JOIN pg_catalog.pg_namespace opn ON opn.oid = op.opcnamespace
        LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = g.oid AND a.attnum = i.indkey[p.at] AND a.attnum <> 0
        LEFT JOIN pg_catalog.pg_collation co ON co.oid = i.indcollation[p.at]
        LEFT JOIN pg_catalog.pg_namespace cn ON cn.oid = co.collnamespace),
      'unique', i.indisunique,
      'nullsNotDistinct', i.indnullsnotdistinct,
      'predicate', pg_catalog.pg_get_expr(i.indpred, i.indrelid),
      'deferrable', coalesce(k.condeferrable, false),
      'deferred', coalesce(k.condeferred, false),
      'valid', i.indisvalid,
      'ready', i.indisready) AS facts
  FROM g JOIN pg_catalog.pg_index i ON i.indrelid = g.oid
  JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
  LEFT JOIN pg_catalog.pg_constraint k ON k.conindid = i.indexrelid AND k.contype IN ('p', 'u', 'x')
  CROSS JOIN LATERAL (
    SELECT pg_catalog.array_agg(d.refobjsubid) AS columns
    FROM pg_catalog.pg_depend d
    WHERE d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objid = i.indexrelid
      AND d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.refobjid = g.oid) d
)
SELECT 'policy' AS kind, g.schema, g."table", p.polname::text AS name,
  NULL::text AS "toSchema", NULL::text AS "toTable", NULL::boolean AS "onPrimaryKey",
  NULL::pg_catalog.json AS facts
FROM g JOIN pg_catalog.pg_policy p ON p.polrelid = g.oid
UNION ALL
SELECT 'trigger', g.schema, g."table", t.tgname::text, NULL, NULL, NULL,
  pg_catalog.json_build_object(
    'definition', pg_catalog.pg_get_triggerdef(t.oid), 'enabled', t.tgenabled)
FROM g JOIN pg_catalog.pg_trigger t ON t.tgrelid = g.oid AND NOT t.tgisinternal
UNION ALL
SELECT 'rule', g.schema, g."table", r.rulename::text, NULL, NULL, NULL,
  pg_catalog.json_build_object(
    'definition', pg_catalog.pg_get_ruledef(r.oid), 'enabled', r.ev_enabled)
FROM g JOIN pg_catalog.pg_rewrite r ON r.ev_class = g.oid
UNION ALL
SELECT 'constraint', g.schema, g."table", k.conname::text, NULL, NULL, NULL,
  pg_catalog.json_build_object(
    'type', k.contype,
    'definition', pg_catalog.pg_get_constraintdef(k.oid),
    'columns', (
      SELECT coalesce(pg_catalog.json_agg(a.attname ORDER BY a.attnum), '[]'::pg_catalog.json)
      FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = g.oid AND a.attnum > 0 AND NOT a.attisdropped
        AND (a.attnum = ANY (k.conkey) OR 0 = ANY (k.conkey))),
    'validated', k.convalidated)
FROM g JOIN pg_catalog.pg_constraint k ON k.conrelid = g.oid AND k.contype = 'c'
UNION ALL
SELECT CASE keys.type WHEN 'p' THEN 'primaryKey' WHEN 'i' THEN 'index' ELSE 'constraint' END,
  keys.schema, keys."table", keys.name, NULL, NULL, NULL, keys.facts
FROM keys
UNION ALL
SELECT 'replicaIdentity', g.schema, g."table", c.relreplident::text, NULL, NULL, i.indisprimary, NULL
FROM g JOIN pg_catalog.pg_class c ON c.oid = g.oid AND c.relreplident <> 'd'
LEFT JOIN pg_catalog.pg_index i ON i.indrelid = g.oid AND i.indisreplident
UNION ALL
SELECT 'foreignKey', n.nspname::text, c.relname::text, k.conname::text,
  rn.nspname::text, r.relname::text, i.indisprimary,
  pg_catalog.json_build_object(
    'definition', pg_catalog.pg_get_constraintdef(k.oid),
    'pairs', (
      SELECT pg_catalog.json_agg(
        pg_catalog.json_build_object('from', f.attname, 'to', t.attname) ORDER BY p.at)
      FROM pg_catalog.generate_subscripts(k.conkey, 1) AS p(at)
      JOIN pg_catalog.pg_attribute f ON f.attrelid = k.conrelid AND f.attnum = k.conkey[p.at]
      JOIN pg_catalog.pg_attribute t ON t.attrelid = k.confrelid AND t.attnum = k.confkey[p.at]),
    'match', k.confmatchtype, 'onUpdate', k.confupdtype, 'onDelete', k.confdeltype,
    'deferrable', k.condeferrable, 'deferred', k.condeferred, 'validated', k.convalidated)
FROM pg_catalog.pg_constraint k
JOIN pg_catalog.pg_class c ON c.oid = k.conrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
JOIN pg_catalog.pg_class r ON r.oid = k.confrelid
JOIN pg_catalog.pg_namespace rn ON rn.oid = r.relnamespace
JOIN pg_catalog.pg_index i ON i.indexrelid = k.conindid
WHERE k.contype = 'f'
  -- Ключ партиції знімається разом із ключем її таблиці, сам — ніколи
  AND k.conparentid = 0
  AND (k.conrelid IN (SELECT oid FROM g) OR k.confrelid IN (SELECT oid FROM g))
`

/**
 * Правила таблиць за їхніми назвами — на цілі, копії й бажаній тіні. Викликач
 * ставить `DATA_SETTINGS`: під ними визначення називає кожен об'єкт зі схемою, а
 * дати й проміжки в літералах друкує однаково в кожній базі. Друк виразів — у
 * формі, яку дає й копія, відтворена з нього (`reparsedPrint`): визначення
 * йде в перелік правил плану, і на копії він мусить бути тим самим, що на цілі.
 * Повтор
 * (`group-rules-replay.ts`) ставить на копію цей самий текст, а не дослівний:
 * розбір дає з обох той самий вираз, а на ціль текст не йде.
 */
export const readGroupRules = async (
  tx: ApplyTransaction,
  tables: readonly { schema: string; name: string }[]
): Promise<GroupRule[]> =>
  (
    await tx.query<GroupRule>(RULES_SQL, [
      JSON.stringify(tables.map((t) => ({ schema: t.schema, name: t.name }))),
    ])
  ).map(withStablePrints)

function withStablePrints(rule: GroupRule): GroupRule {
  const { facts } = rule
  if (facts === null) return rule
  return {
    ...rule,
    facts: {
      ...facts,
      definition: reparsedPrint(facts.definition),
      ...("predicate" in facts && facts.predicate !== null
        ? { predicate: reparsedPrint(facts.predicate) }
        : {}),
    },
  } as GroupRule
}
