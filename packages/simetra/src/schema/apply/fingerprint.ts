import { reparsedPrint, sha256Hex } from "simetra/compiler"
import { PROVIDER_SURFACES, type EngineScope } from "../engine"
import type { ApplyTransaction } from "./port"
import {
  PROVIDER_ASSUMED_SCHEMAS,
  providerTriggerInBoundarySql,
} from "./provider-trigger-boundary"

/** Об'єкт межі, що має ACL: вид та ідентичність — як у рядках секції `acl`. */
export interface RightsObject {
  kind: "schema" | "relation" | "column" | "function" | "type"
  /** Кваліфікована ідентичність; у функції — повна сигнатура. */
  ident: string
  schema: string
  /** Ім'я без схеми, у колонки — ім'я її відношення; `null` — сама схема. */
  name: string | null
  /** Ідентичність відношення колонки; для решти видів `null`. */
  relation: string | null
}

/** Дієве право: `coalesce(acl, acldefault)`. */
export interface ObjectRight {
  kind: RightsObject["kind"]
  ident: string
  /** Роль, `public` чи `=owner` — власник об'єкта. */
  grantee: string
  privilege: string
  grantable: boolean
}

/**
 * Об'єкти межі й їхні дієві права. Перелік об'єктів — окремо від прав:
 * функція з порожнім ACL чи колонка без власного ACL рядків прав не мають,
 * але вони наявні.
 */
export interface ObjectRights {
  objects: RightsObject[]
  rights: ObjectRight[]
}

/**
 * Версія формули відбитка. Відбитки різних версій не порівнюються: зміна
 * вмісту секції інакше виглядала б дрейфом (платформна спека §6.2).
 */
export const FINGERPRINT_VERSION = 4

export const FINGERPRINT_SECTIONS = [
  "schemas",
  "relations",
  "columns",
  "constraints",
  "indexes",
  "views",
  "triggers",
  "policies",
  "functions",
  "types",
  "sequences",
  "acl",
  "defaultPrivileges",
  "extensions",
  "publications",
  "comments",
  "owner",
  "inventory",
] as const
export type FingerprintSection = (typeof FINGERPRINT_SECTIONS)[number]

/**
 * Посекційний SQL-відбиток каталогу в межі гейта. Незалежний від двигуна
 * свідок: ним гейт порівнює ціль, коли версія двигуна змінилась, а раннер —
 * стан під блокуваннями й результат перед `COMMIT`.
 */
export interface CatalogFingerprint {
  version: number
  /** Hex SHA-256 упорядкованих рядків кожної секції. */
  sections: Record<FingerprintSection, string>
}

export type FingerprintComparison =
  { comparable: false } | { comparable: true; differing: FingerprintSection[] }

/**
 * `owner: false` — для порівняння різних баз (копія, тінь): ролі сесії там
 * можуть бути іншими, а ім'я власника живе лише в секції `owner`.
 */
export function compareFingerprints(
  a: CatalogFingerprint,
  b: CatalogFingerprint,
  o: { owner: boolean }
): FingerprintComparison {
  if (a.version !== b.version) return { comparable: false }
  return {
    comparable: true,
    differing: FINGERPRINT_SECTIONS.filter(
      (s) => (o.owner || s !== "owner") && a.sections[s] !== b.sections[s]
    ),
  }
}

/** Glob поверхні як шаблон `LIKE`: літеральні `%`, `_` і `\` екрануються. */
function likePattern(glob: string): string {
  return glob
    .replace(/[\\%_]/g, "\\$&")
    .replace(/\*/g, "%")
    .replace(/\?/g, "_")
}

/**
 * Відбиток межі `scope`: схеми застосунку цілком плюс політики й тригери на
 * таблицях поверхні провайдера (§6.9). Читається в точці збереження під
 * `search_path = pg_catalog, pg_temp`: так `pg_get_*` і `::regclass`
 * кваліфікують імена схемою незалежно від сесії, що створила об'єкт, а
 * `search_path` транзакції лишається незмінним. Що з моделі двигуна покриває
 * яка секція — контракт `fingerprint-coverage.ts` адаптера в designer.
 */
export async function readFingerprint(
  tx: ApplyTransaction,
  scope: EngineScope
): Promise<CatalogFingerprint> {
  return fingerprintOf(await readScope(tx, scope, FINGERPRINT_SQL))
}

/**
 * Відбиток і дієві права межі одним запитом. Транзакція читання — `READ
 * COMMITTED`, тож два запити бачили б різні стани, і право, змінене між ними,
 * план вважав би наявним, а відбиток цього не показав би.
 */
export async function readFingerprintWithRights(
  tx: ApplyTransaction,
  scope: EngineScope
): Promise<{ fingerprint: CatalogFingerprint; rights: ObjectRights }> {
  const row = await readScope(tx, scope, FINGERPRINT_WITH_RIGHTS_SQL)
  return { fingerprint: await fingerprintOf(row), rights: rightsOf(row) }
}

/** Лише дієві права межі — та сама вибірка без хешів секцій. */
export async function readRights(
  tx: ApplyTransaction,
  scope: EngineScope
): Promise<ObjectRights> {
  const [row] = await inCatalogPath(tx, RIGHTS_SQL, [scope.schemas])
  return rightsOf(row)
}

function rightsOf(row: Record<string, unknown> | undefined): ObjectRights {
  if (typeof row?.rights !== "string")
    throw new Error("the rights of the scope are missing")
  return JSON.parse(row.rights) as ObjectRights
}

async function readScope(
  tx: ApplyTransaction,
  scope: EngineScope,
  sql: string
): Promise<Record<string, unknown> | undefined> {
  const surfaces = PROVIDER_SURFACES.map((s) => ({
    schema: s.schema,
    table: likePattern(s.table),
    classes: s.classes,
  }))
  const [row] = await inCatalogPath(tx, sql, [
    scope.schemas,
    JSON.stringify(surfaces),
    PROVIDER_ASSUMED_SCHEMAS,
  ])
  return row
}

async function fingerprintOf(
  row: Record<string, unknown> | undefined
): Promise<CatalogFingerprint> {
  const sections = {} as Record<FingerprintSection, string>
  if (typeof row?.prints !== "string")
    throw new Error("the fingerprint prints are missing")
  const prints = JSON.parse(row.prints) as Partial<
    Record<FingerprintSection, string[]>
  >
  for (const section of FINGERPRINT_SECTIONS) {
    const hash = row[section]
    if (typeof hash !== "string")
      throw new Error(`fingerprint section ${section} is missing`)
    sections[section] = await withPrints(hash, prints[section] ?? [])
  }
  return { version: FINGERPRINT_VERSION, sections }
}

/**
 * Запит у точці збереження під `search_path = pg_catalog, pg_temp`: так
 * `pg_get_*` і `::regclass` кваліфікують імена схемою незалежно від сесії,
 * а `search_path` транзакції лишається незмінним.
 */
export async function inCatalogPath(
  tx: ApplyTransaction,
  sql: string,
  params: readonly unknown[]
): Promise<Record<string, unknown>[]> {
  await tx.query("SAVEPOINT simetra_fingerprint")
  // `pg_temp` явно останнім: неявно він перший для імен відношень і типів, і
  // тимчасова таблиця сесії могла б затінити `pg_class`
  await tx.query("SET LOCAL search_path = pg_catalog, pg_temp")
  // JIT-компіляція каталожного запиту коштує сотні мілісекунд на кожному
  // застосуванні, а читання коротке; `SET LOCAL` скасовує `ROLLBACK TO` нижче,
  // тож налаштування сесії й стека не змінюються
  await tx.query("SET LOCAL jit = off")
  const rows = await tx.query(sql, params)
  await tx.query("ROLLBACK TO SAVEPOINT simetra_fingerprint")
  await tx.query("RELEASE SAVEPOINT simetra_fingerprint")
  return rows
}

/**
 * Хеш секції. `COLLATE "C"`: копія чи тінь з іншою
 * колляцією бази інакше впорядкувала б той самий вміст інакше. Вільний текст
 * у рядках (визначення, вирази, коментарі) береться в лапки `%L`, тож
 * перевід рядка всередині нього не зливається з роздільником рядків.
 */
const digest = (rows: string): string =>
  `encode(sha256(convert_to(coalesce((select string_agg(r, E'\\n' order by r collate "C") from (${rows}) as section(r)), ''), 'UTF8')), 'hex')`

/**
 * Рядки секції з виразами: `rows` — стовпці `head text` і `prints text[]`
 * (друк `pg_get_*`). Вирази йдуть окремо, бо друк приведення над масивом і
 * вкладених `OR`/`AND` залежить від того, чи базу вже відтворювали з тексту:
 * рядок з такою формою повертається текстом і хешується після `reparsedPrint`
 * (`withPrints`), решту хешує база. Ознака (`REPARSED`) є в друку і до, і після
 * відтворення, інакше той самий вираз ішов би двома шляхами.
 */
const REPARSED = "ARRAY\\[| OR | AND "

const printLines = (rows: string, reparsed: boolean): string =>
  `select l from (
      select json_build_array(head, prints)::text from (${rows}) as s(head, prints)
    ) as lines(l) where (l ~ '${REPARSED}') = ${reparsed}`

/** Хеш секції разом з її рядками, які повернула база: вирази — після правила. */
async function withPrints(
  hash: string,
  lines: readonly string[]
): Promise<string> {
  if (lines.length === 0) return hash
  const reduced = lines.map((line) => {
    const [head, prints] = JSON.parse(line) as [string, (string | null)[]]
    return JSON.stringify([
      head,
      prints.map((p) => (p === null ? p : reparsedPrint(p))),
    ])
  })
  return sha256Hex(JSON.stringify([hash, ...reduced.sort()]))
}

/** Отримувач привілею: власник об'єкта — токеном, щоб `OWNER TO` не просочувався сюди. */
const grantee = (owner: string): string =>
  `case when x.grantee = ${owner} then '=owner' when x.grantee = 0 then 'public' else quote_ident(pg_get_userbyid(x.grantee)) end`

/**
 * Відсортований (`COLLATE "C"`) список значень `expr` з `source`; NULL, коли
 * значень немає.
 */
const sorted = (source: string, expr = "v"): string =>
  `(select string_agg(${expr}, ',' order by ${expr} collate "C") from ${source})`

/** Чи тригер `t` на поверхні провайдера належить межі — одне правило з політикою. */
const ownTriggerFunction = (t: string): string =>
  providerTriggerInBoundarySql(
    `${t}.oid`,
    "select oid from scope_ns",
    "select oid from pg_namespace where nspname = any($3::text[])"
  )

/**
 * Чи анотація (коментар, мітка безпеки) рядка `a` з `classoid`/`objoid`
 * стосується об'єкта межі. Об'єкт ідентифікує `pg_identify_object` (`io`);
 * у тригера, політики й правила схеми немає, тож межу дає їхня таблиця, а в
 * розширення — його схема. Спільні об'єкти (`pg_shseclabel`: ролі, бази) —
 * поза межею схем.
 */
const annotatedInScope = (a: string): string => `case ${a}.classoid
      when 'pg_namespace'::regclass then ${a}.objoid in (select oid from scope_ns)
      when 'pg_trigger'::regclass then exists (
        select from pg_trigger t where t.oid = ${a}.objoid
          and (t.tgrelid in (select oid from scope_rel)
            or (t.tgrelid in (select oid from surface_rel where classes ? 'trigger')
              and ${ownTriggerFunction("t")})))
      when 'pg_policy'::regclass then exists (
        select from pg_policy p where p.oid = ${a}.objoid
          and (p.polrelid in (select oid from scope_rel)
            or p.polrelid in (select oid from surface_rel where classes ? 'policy')))
      when 'pg_rewrite'::regclass then exists (
        select from pg_rewrite r where r.oid = ${a}.objoid
          and r.ev_class in (select oid from scope_rel))
      when 'pg_extension'::regclass then exists (
        select from pg_extension e where e.oid = ${a}.objoid
          and e.extnamespace in (select oid from scope_ns))
      else io.schema = any($1::text[]) end`

/** Колляція колонки чи домену за ім'ям, не за OID. */
const collation = (oid: string): string =>
  `(select format('%I.%I', cn.nspname, co.collname) from pg_collation co join pg_namespace cn on cn.oid = co.collnamespace where co.oid = ${oid})`

/**
 * Об'єкти межі з власником (`kind`, `ident`, `owner` — OID ролі): їх хешує
 * секція `owner` і з них же перепис власників плану порівнює ціль із тінню.
 * `dependent` — власник іде за об'єктом-господарем, і `ALTER … OWNER TO`
 * Postgres на ньому відхиляє: індекс, рядковий тип відношення й відношення
 * складеного типу, тип масиву, послідовність колонки (`OWNED BY`, identity).
 * Відбиток їх хешує, а перепис власників пропускає. `classid`/`objid` —
 * адреса в `pg_depend`: за нею перепис впізнає членів розширення.
 */
const OWNED_OBJECTS = `
      select 'schema' as kind, format('%I', n.nspname) as ident, n.nspowner as owner,
        false as dependent, 'pg_namespace'::regclass as classid, n.oid as objid
      from scope_ns n
      union all
      select 'relation', c.oid::regclass::text, c.relowner,
        c.relkind in ('i', 'I', 'c') or (c.relkind = 'S' and exists (
          select from pg_depend d
          where d.classid = 'pg_class'::regclass and d.objid = c.oid
            and d.refclassid = 'pg_class'::regclass and d.deptype in ('a', 'i'))),
        'pg_class'::regclass, c.oid
      from scope_rel c
      union all
      select 'type', t.oid::regtype::text, t.typowner,
        exists (select from pg_type e where e.typarray = t.oid)
          or (t.typrelid <> 0 and t.typrelid not in (
            select oid from scope_rel where relkind = 'c')),
        'pg_type'::regclass, t.oid
      from pg_type t join scope_ns n on n.oid = t.typnamespace
      union all
      select 'function', p.oid::regprocedure::text, p.proowner, false,
        'pg_proc'::regclass, p.oid
      from pg_proc p join scope_ns n on n.oid = p.pronamespace
      union all
      select 'operator', o.oid::regoperator::text, o.oprowner, false,
        'pg_operator'::regclass, o.oid
      from pg_operator o join scope_ns n on n.oid = o.oprnamespace
      union all
      select 'opclass', format('%I.%I %I', n.nspname, c.opcname, am.amname), c.opcowner, false,
        'pg_opclass'::regclass, c.oid
      from pg_opclass c join scope_ns n on n.oid = c.opcnamespace
        join pg_am am on am.oid = c.opcmethod
      union all
      select 'opfamily', format('%I.%I %I', n.nspname, f.opfname, am.amname), f.opfowner, false,
        'pg_opfamily'::regclass, f.oid
      from pg_opfamily f join scope_ns n on n.oid = f.opfnamespace
        join pg_am am on am.oid = f.opfmethod
      union all
      select 'collation', format('%I.%I %s', n.nspname, c.collname, c.collencoding), c.collowner, false,
        'pg_collation'::regclass, c.oid
      from pg_collation c join scope_ns n on n.oid = c.collnamespace
      union all
      select 'tsconfig', format('%I.%I', n.nspname, c.cfgname), c.cfgowner, false,
        'pg_ts_config'::regclass, c.oid
      from pg_ts_config c join scope_ns n on n.oid = c.cfgnamespace
      union all
      select 'tsdict', format('%I.%I', n.nspname, d.dictname), d.dictowner, false,
        'pg_ts_dict'::regclass, d.oid
      from pg_ts_dict d join scope_ns n on n.oid = d.dictnamespace
      union all
      select 'statistics', format('%I.%I', n.nspname, s.stxname), s.stxowner, false,
        'pg_statistic_ext'::regclass, s.oid
      from pg_statistic_ext s join scope_ns n on n.oid = s.stxnamespace
      union all
      select 'extension', format('%I', e.extname), e.extowner, false,
        'pg_extension'::regclass, e.oid
      from pg_extension e join scope_ns n on n.oid = e.extnamespace`

/**
 * Об'єкти межі, що мають ACL, разом з ним. NULL-ACL — це типові привілеї
 * (`acldefault`), а не «жодних»: інакше відкликаний і повернений грант, що
 * лишає явний ACL, відрізнявся б від бази, де гранту не було ніколи. Колонка
 * без власного ACL лишає NULL: прав вона не дає, але вона наявна.
 */
const ACL_OBJECTS = `
      select 'schema' as kind, format('%I', n.nspname) as ident,
        coalesce(n.nspacl, acldefault('n'::"char", n.nspowner)) as acl, n.nspowner as owner,
        n.nspname::text as schema, null::text as name, null::text as relation
      from scope_ns n
      union all
      select 'relation', c.oid::regclass::text,
        coalesce(c.relacl, acldefault((case c.relkind when 'S' then 's' else 'r' end)::"char", c.relowner)),
        c.relowner, c.nspname::text, c.relname::text, null
      from scope_rel c where c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
      union all
      select 'column', format('%s.%I', c.oid::regclass, a.attname), a.attacl, c.relowner,
        c.nspname::text, c.relname::text, c.oid::regclass::text
      from pg_attribute a join scope_rel c on c.oid = a.attrelid
      where a.attnum > 0 and not a.attisdropped
        and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
      union all
      select 'function', p.oid::regprocedure::text,
        coalesce(p.proacl, acldefault('f'::"char", p.proowner)), p.proowner,
        n.nspname::text, p.proname::text, null
      from pg_proc p join scope_ns n on n.oid = p.pronamespace
      union all
      -- Типи масивів і рядків таблиць власного ACL не мають: грант на них
      -- Postgres відхиляє
      select 'type', t.oid::regtype::text,
        coalesce(t.typacl, acldefault('T'::"char", t.typowner)), t.typowner,
        n.nspname::text, t.typname::text, null
      from pg_type t join scope_ns n on n.oid = t.typnamespace
      where not exists (select from pg_type e where e.typarray = t.oid)
        and (t.typrelid = 0 or t.typrelid in (select oid from scope_rel where relkind = 'c'))`

/**
 * Дієві права об'єктів межі, без `grantor`: ту саму вибірку хешує секція `acl`
 * і порівнює правило розширення прав (платформна спека §6.6).
 */
const ACL_RIGHTS = `
    select distinct o.kind, o.ident, ${grantee("o.owner")} as grantee,
      x.privilege_type as privilege, x.is_grantable as grantable
    from (${ACL_OBJECTS}
    ) o cross join aclexplode(o.acl) x`

/** Секції, чиї рядки — стовпці `head` і `prints` (`printLines`). */
const PRINT_SECTIONS: ReadonlySet<FingerprintSection> = new Set([
  "relations",
  "columns",
  "constraints",
  "indexes",
  "views",
  "triggers",
  "policies",
  "functions",
  "types",
  "publications",
])

const NO_PRINTS = "array[]::text[]"

/**
 * Рядки секцій. Жодних OID чи `attnum`: відбиток порівнюється між різними
 * базами, де ті самі об'єкти мають інші OID, а колонки — інший порядок.
 */
const SECTION_ROWS: Record<FingerprintSection, string> = {
  schemas: `select format('%I', n.nspname) from scope_ns n`,

  // Індекси — у своїй секції: інакше одна зміна індексу давала б дві секції
  relations: `
    select format('%s kind=%s rls=%s force=%s replident=%s options=%L persistence=%s parents=%L foreign=%L',
      c.oid::regclass, c.relkind, c.relrowsecurity, c.relforcerowsecurity,
      c.relreplident, ${sorted("unnest(c.reloptions) v")}, c.relpersistence,
      ${sorted("pg_inherits h where h.inhrelid = c.oid", "h.inhparent::regclass::text")},
      (select format('%I %L', fs.srvname, ${sorted("unnest(ft.ftoptions) v")})
       from pg_foreign_table ft join pg_foreign_server fs on fs.oid = ft.ftserver
       where ft.ftrelid = c.oid)),
      array[pg_get_partkeydef(c.oid), pg_get_expr(c.relpartbound, c.oid)]
    from pg_class c join scope_ns n on n.oid = c.relnamespace
    where c.relkind not in ('i', 'I')`,

  // Колонки впорядковує сам хеш (за рядком), тож порядок колонок не входить
  columns: `
    select format('%s.%I type=%s notnull=%s identity=%L generated=%L collation=%L',
      c.oid::regclass, a.attname, format_type(a.atttypid, a.atttypmod),
      a.attnotnull, a.attidentity, a.attgenerated,
      ${collation("a.attcollation")}),
      array[pg_get_expr(d.adbin, d.adrelid)]
    from pg_attribute a
      join pg_class c on c.oid = a.attrelid
      join scope_ns n on n.oid = c.relnamespace
      left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
    where a.attnum > 0 and not a.attisdropped
      and c.relkind not in ('i', 'I', 'S')`,

  constraints: `
    select format('%s %I', c.oid::regclass, k.conname),
      array[pg_get_constraintdef(k.oid)]
    from pg_constraint k
      join pg_class c on c.oid = k.conrelid
      join scope_ns n on n.oid = c.relnamespace
    union all
    select format('domain %s %I', t.oid::regtype, k.conname),
      array[pg_get_constraintdef(k.oid)]
    from pg_constraint k
      join pg_type t on t.oid = k.contypid
      join scope_ns n on n.oid = t.typnamespace`,

  // `relreplident = 'i'` у `relations` не каже, який саме індекс — це тут.
  // Недійсний індекс (збій `CREATE INDEX CONCURRENTLY`) має те саме
  // визначення, що й дійсний, тож `indisvalid`/`indisready` — окремо
  indexes: `
    select format('replident=%s valid=%s ready=%s attached=%L',
      i.indisreplident, i.indisvalid,
      i.indisready,
      ${sorted("pg_inherits h where h.inhrelid = i.indexrelid", "h.inhparent::regclass::text")}),
      array[pg_get_indexdef(i.indexrelid)]
    from pg_index i
      join pg_class c on c.oid = i.indrelid
      join scope_ns n on n.oid = c.relnamespace`,

  // Правила — у цій секції: це та сама система переписування, що й подання;
  // `_RETURN` подання вже описує `pg_get_viewdef`
  views: `
    select c.oid::regclass::text, array[pg_get_viewdef(c.oid)]
    from pg_class c join scope_ns n on n.oid = c.relnamespace
    where c.relkind in ('v', 'm')
    union all
    select format('rule enabled=%s', r.ev_enabled), array[pg_get_ruledef(r.oid)]
    from pg_rewrite r
    where r.rulename <> '_RETURN' and r.ev_class in (select oid from scope_rel)`,

  triggers: `
    select format('enabled=%s', t.tgenabled), array[pg_get_triggerdef(t.oid)]
    from pg_trigger t
    where not t.tgisinternal
      and (t.tgrelid in (select oid from scope_rel)
        or (t.tgrelid in (select oid from surface_rel where classes ? 'trigger')
          and ${ownTriggerFunction("t")}))`,

  policies: `
    select format('%s %I cmd=%s permissive=%s roles=%s',
      p.polrelid::regclass, p.polname, p.polcmd, p.polpermissive,
      (select string_agg(r, ',' order by r collate "C") from (
        select case when g = 0 then 'public' else quote_ident(pg_get_userbyid(g)) end
        from unnest(p.polroles) g) as roles(r))),
      array[pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid)]
    from pg_policy p
    where p.polrelid in (select oid from scope_rel)
      or p.polrelid in (select oid from surface_rel where classes ? 'policy')`,

  // `pg_get_functiondef` на агрегаті кидає «is an aggregate function», тож
  // агрегат — з `pg_aggregate`
  functions: `
    select 'function', array[pg_get_functiondef(p.oid)]
    from pg_proc p join scope_ns n on n.oid = p.pronamespace
    where p.prokind <> 'a'
    union all
    select format('aggregate %s kind=%s direct=%s trans=%s final=%s finalextra=%s finalmodify=%s combine=%s serial=%s deserial=%s state=%s space=%s init=%L mtrans=%s minv=%s mfinal=%s mfinalextra=%s mfinalmodify=%s mstate=%s mspace=%s minit=%L sortop=%s parallel=%s',
      p.oid::regprocedure, a.aggkind, a.aggnumdirectargs,
      a.aggtransfn::oid::regprocedure, a.aggfinalfn::oid::regprocedure,
      a.aggfinalextra, a.aggfinalmodify, a.aggcombinefn::oid::regprocedure,
      a.aggserialfn::oid::regprocedure, a.aggdeserialfn::oid::regprocedure,
      format_type(a.aggtranstype, null), a.aggtransspace, a.agginitval,
      a.aggmtransfn::oid::regprocedure, a.aggminvtransfn::oid::regprocedure,
      a.aggmfinalfn::oid::regprocedure, a.aggmfinalextra, a.aggmfinalmodify,
      format_type(nullif(a.aggmtranstype, 0), null), a.aggmtransspace,
      a.aggminitval, a.aggsortop::regoperator, p.proparallel), ${NO_PRINTS}
    from pg_aggregate a
      join pg_proc p on p.oid = a.aggfnoid
      join scope_ns n on n.oid = p.pronamespace`,

  // Типове значення домену — з `typdefaultbin` під цим `search_path`:
  // `typdefault` — текст, розібраний під `search_path` сесії-творця. Колляції
  // змінити на місці не можна, але перестворення з іншою локаллю — зміна
  types: `
    select format('enum %s %s', t.oid::regtype,
      (select string_agg(quote_literal(e.enumlabel), ',' order by e.enumsortorder)
       from pg_enum e where e.enumtypid = t.oid)), ${NO_PRINTS}
    from pg_type t join scope_ns n on n.oid = t.typnamespace
    where t.typtype = 'e'
    union all
    select format('domain %s base=%s notnull=%s collation=%L',
      t.oid::regtype, format_type(t.typbasetype, t.typtypmod), t.typnotnull,
      ${collation("t.typcollation")}), array[pg_get_expr(t.typdefaultbin, 0)]
    from pg_type t join scope_ns n on n.oid = t.typnamespace
    where t.typtype = 'd'
    union all
    select format('collation %I.%I provider=%s deterministic=%s collate=%L ctype=%L locale=%L rules=%L',
      n.nspname, c.collname, c.collprovider, c.collisdeterministic,
      c.collcollate, c.collctype, c.colllocale, c.collicurules), ${NO_PRINTS}
    from pg_collation c join scope_ns n on n.oid = c.collnamespace`,

  // Без `last_value`/`is_called`: лічильник — дані, і вставка в ledger
  // інакше давала б хибний дрейф. `OWNED BY` — залежність `a` на колонку;
  // identity-послідовність (`i`) описує колонка
  sequences: `
    select format('%s type=%s start=%s increment=%s min=%s max=%s cache=%s cycle=%s owned=%L',
      s.seqrelid::regclass, format_type(s.seqtypid, null), s.seqstart,
      s.seqincrement, s.seqmin, s.seqmax, s.seqcache, s.seqcycle,
      (select format('%s.%I', d.refobjid::regclass, a.attname)
       from pg_depend d
         join pg_attribute a on a.attrelid = d.refobjid and a.attnum = d.refobjsubid
       where d.classid = 'pg_class'::regclass and d.objid = s.seqrelid
         and d.refclassid = 'pg_class'::regclass and d.deptype = 'a'))
    from pg_sequence s where s.seqrelid in (select oid from scope_rel)`,

  acl: `
    select distinct format('%s %s %s %s grantable=%s',
      a.kind, a.ident, a.grantee, a.privilege, a.grantable)
    from (${ACL_RIGHTS}) a`,

  // Двигун пише лише відхилення від `acldefault`, а схемний ADP додається до
  // вбудованих прав (Пр22): рядок, що вже є в `acldefault`, нічого не змінює
  // й у відбиток не йде
  defaultPrivileges: `
    select distinct format('role=%s schema=%I objtype=%s grantee=%s privilege=%s grantable=%s',
      case when d.defaclrole = n.nspowner then '=owner'
        else quote_ident(pg_get_userbyid(d.defaclrole)) end,
      n.nspname, d.defaclobjtype, ${grantee("n.nspowner")}, x.privilege_type,
      x.is_grantable)
    from pg_default_acl d
      join scope_ns n on n.oid = d.defaclnamespace
      cross join aclexplode(d.defaclacl) x
    where not exists (
        select from aclexplode(acldefault(
          (case d.defaclobjtype when 'S' then 's' else d.defaclobjtype end)::"char",
          d.defaclrole)) b
        where b.grantee = x.grantee and b.privilege_type = x.privilege_type
          and not x.is_grantable)`,

  extensions: `
    select format('%I schema=%I', e.extname, n.nspname)
    from pg_extension e join scope_ns n on n.oid = e.extnamespace`,

  // `pg_publication_tables` розгортає й `FOR ALL TABLES`, і `TABLES IN SCHEMA`;
  // членство схеми без таблиць видно лише в `pg_publication_namespace`.
  // Властивості публікації — лише тієї, що публікує щось із межі
  publications: `
    select format('%I %I.%I columns=%L', pt.pubname, pt.schemaname,
      pt.tablename, ${sorted("unnest(pt.attnames) v", "v::text")}), array[pt.rowfilter]
    from pg_publication_tables pt where pt.schemaname = any($1::text[])
    union all
    select format('%I schema %I', p.pubname, n.nspname), ${NO_PRINTS}
    from pg_publication_namespace pn
      join pg_publication p on p.oid = pn.pnpubid
      join scope_ns n on n.oid = pn.pnnspid
    union all
    select format('%I all=%s insert=%s update=%s delete=%s truncate=%s viaroot=%s',
      p.pubname, p.puballtables, p.pubinsert, p.pubupdate, p.pubdelete,
      p.pubtruncate, p.pubviaroot), ${NO_PRINTS}
    from pg_publication p
    where p.puballtables
      or exists (select from pg_publication_rel pr
        where pr.prpubid = p.oid and pr.prrelid in (select oid from scope_rel))
      or exists (select from pg_publication_namespace pn
        where pn.pnpubid = p.oid and pn.pnnspid in (select oid from scope_ns))`,

  // Анотації об'єктів межі: коментарі й мітки безпеки (провайдер і мітка),
  // ідентичність — за іменами (`pg_identify_object`)
  comments: `
    select format('%s %s %L', io.type, io.identity, d.description)
    from pg_description d
      cross join lateral pg_identify_object(d.classoid, d.objoid, d.objsubid) io
    where ${annotatedInScope("d")}
    union all
    select format('label %s %s %I %L', io.type, io.identity, l.provider, l.label)
    from pg_seclabel l
      cross join lateral pg_identify_object(l.classoid, l.objoid, l.objsubid) io
    where ${annotatedInScope("l")}`,

  owner: `
    select format('%s %s %s', o.kind, o.ident, quote_ident(pg_get_userbyid(o.owner)))
    from (${OWNED_OBJECTS}) o`,

  // Лише наявність: класи, яких інші секції не описують, принаймні видно,
  // коли вони з'являються чи зникають
  inventory: `
    select format('pg_class %I %I', n.nspname, c.relname)
    from pg_class c join scope_ns n on n.oid = c.relnamespace
    union all
    select format('pg_type %I %I', n.nspname, t.typname)
    from pg_type t join scope_ns n on n.oid = t.typnamespace
    union all
    select format('pg_proc %I %I (%s)', n.nspname, p.proname, oidvectortypes(p.proargtypes))
    from pg_proc p join scope_ns n on n.oid = p.pronamespace
    union all
    select format('pg_operator %I %I (%s, %s)', n.nspname, o.oprname,
      format_type(o.oprleft, null), format_type(o.oprright, null))
    from pg_operator o join scope_ns n on n.oid = o.oprnamespace
    union all
    select format('pg_opclass %I %I %I', n.nspname, c.opcname, am.amname)
    from pg_opclass c join scope_ns n on n.oid = c.opcnamespace
      join pg_am am on am.oid = c.opcmethod
    union all
    select format('pg_opfamily %I %I %I', n.nspname, f.opfname, am.amname)
    from pg_opfamily f join scope_ns n on n.oid = f.opfnamespace
      join pg_am am on am.oid = f.opfmethod
    union all
    select format('pg_collation %I %I %s', n.nspname, c.collname, c.collencoding)
    from pg_collation c join scope_ns n on n.oid = c.collnamespace
    union all
    select format('pg_ts_config %I %I', n.nspname, c.cfgname)
    from pg_ts_config c join scope_ns n on n.oid = c.cfgnamespace
    union all
    select format('pg_ts_dict %I %I', n.nspname, d.dictname)
    from pg_ts_dict d join scope_ns n on n.oid = d.dictnamespace
    union all
    select format('pg_ts_parser %I %I', n.nspname, p.prsname)
    from pg_ts_parser p join scope_ns n on n.oid = p.prsnamespace
    union all
    select format('pg_ts_template %I %I', n.nspname, t.tmplname)
    from pg_ts_template t join scope_ns n on n.oid = t.tmplnamespace
    union all
    select format('pg_statistic_ext %I %I', n.nspname, s.stxname)
    from pg_statistic_ext s join scope_ns n on n.oid = s.stxnamespace
    union all
    select format('pg_rewrite %I %I %I', n.nspname, c.relname, r.rulename)
    from pg_rewrite r
      join pg_class c on c.oid = r.ev_class
      join scope_ns n on n.oid = c.relnamespace
    where r.rulename <> '_RETURN'`,
}

/** Схеми межі (`$1`) і їхні відношення: спільні для відбитка й перепису власників. */
const SCOPE_CTES = `
  scope_ns as (
    select oid, nspname, nspowner, nspacl from pg_namespace
    where nspname = any($1::text[])
  ),
  scope_rel as (
    select c.oid, c.relkind, c.relowner, c.relacl, c.relname, n.nspname
    from pg_class c join scope_ns n on n.oid = c.relnamespace
  )`

/** Рядки запиту `rows` масивом JSON-об'єктів. */
const jsonRows = (rows: string): string =>
  `coalesce((select jsonb_agg(to_jsonb(j)) from (${rows}) j), '[]'::jsonb)`

/**
 * Один запит на всі секції: `$1` — схеми межі, `$2` — JSON поверхонь
 * провайдера з `table` як шаблоном `LIKE`, `$3` — власні схеми провайдера (`PROVIDER_ASSUMED_SCHEMAS`).
 */
const fingerprintSql = (extra = ""): string => `
with${SCOPE_CTES},
  surface_rel as (
    select c.oid, s.value -> 'classes' as classes
    from jsonb_array_elements($2::jsonb) s
      join pg_namespace n on n.nspname = s.value ->> 'schema'
      join pg_class c on c.relnamespace = n.oid
        and c.relname like s.value ->> 'table'
  )
select
${FINGERPRINT_SECTIONS.map((s) => `  ${digest(PRINT_SECTIONS.has(s) ? printLines(SECTION_ROWS[s], false) : SECTION_ROWS[s])} as "${s}"`).join(",\n")},
  json_build_object(${[...PRINT_SECTIONS]
    .map(
      (s) =>
        `'${s}', (select coalesce(json_agg(l), '[]') from (${printLines(SECTION_ROWS[s], true)}) as a(l))`
    )
    .join(", ")})::text as prints${extra}`

const FINGERPRINT_SQL = fingerprintSql()

/** `ObjectRights` текстом JSON. */
const RIGHTS_COLUMN = `jsonb_build_object(
    'objects', ${jsonRows(`select o.kind, o.ident, o.schema, o.name, o.relation from (${ACL_OBJECTS}) o`)},
    'rights', ${jsonRows(ACL_RIGHTS)})::text as rights`

const FINGERPRINT_WITH_RIGHTS_SQL = fingerprintSql(`,
  ${RIGHTS_COLUMN}`)

const RIGHTS_SQL = `
with${SCOPE_CTES}
select ${RIGHTS_COLUMN}`

/** Власник одного об'єкта межі: `object` — вид і ідентичність, як у секції `owner`. */
export interface ObjectOwner {
  object: string
  owner: string
  /**
   * Роль сесії має привілеї ролі-власника (`pg_has_role … USAGE`): може
   * змінити чи зняти об'єкт. Членства без успадкування (`MEMBER`) замало:
   * Postgres перевіряє власника `ALTER`/`DROP` через `has_privs_of_role`, а
   * роль `NOINHERIT` (`simetra_owner`) привілеїв простого члена не отримує.
   */
  member: boolean
}

/**
 * Роль сесії має привілеї ролі-власника `owner` (вираз з oid ролі): умова,
 * за якою Postgres дозволяє `ALTER`, `DROP` і `CREATE OR REPLACE` об'єкта.
 * Один фрагмент на гейт власника плану й набір перевидання раннера: інакше
 * план пропустив би власника, якого раннер вважає чужим, чи навпаки.
 */
export const sessionHasOwnerPrivilegesSql = (owner: string): string =>
  `pg_catalog.pg_has_role(current_user, ${owner}, 'USAGE')`

/**
 * Власники об'єктів межі й роль сесії, що їх читає (`current_user`). Роль
 * сесії потрібна порівнянню: двигун вважає власника, рівного ролі сесії,
 * типовим, тож «власник = своя роль сесії» порівнюється між базами з різними
 * ролями адміністрування.
 *
 * Межа перепису — те, що двигун читає й планує, а не більше. Розширення й
 * його члени (`pg_depend` з `deptype = 'e'`) двигун не планує поодинці, а
 * власника розширення Postgres не змінює взагалі; на провайдері ними володіє
 * службова роль, членом якої роль сесії не є, тож перепис без цього винятку
 * відмовляв би кожній межі з розширенням у ній. Секція `owner` відбитка
 * хешує їх і далі.
 */
export async function readOwners(
  tx: ApplyTransaction,
  scope: EngineScope
): Promise<{ session: string; owners: ObjectOwner[] }> {
  const rows = await inCatalogPath(
    tx,
    `with${SCOPE_CTES}
    select format('%s %s', o.kind, o.ident) as object,
      pg_get_userbyid(o.owner) as owner,
      ${sessionHasOwnerPrivilegesSql("o.owner")} as member
    from (${OWNED_OBJECTS}) o
    where not o.dependent and o.kind <> 'extension'
      and not exists (
        select from pg_depend d
        where d.classid = o.classid and d.objid = o.objid and d.deptype = 'e')
    order by format('%s %s', o.kind, o.ident) collate "C"`,
    [scope.schemas]
  )
  const [who] = await tx.query<{ session: string }>(
    "SELECT current_user AS session"
  )
  if (who === undefined) throw new Error("current_user returned no row")
  return {
    session: who.session,
    owners: rows.map((r) => ({
      object: String(r.object),
      owner: String(r.owner),
      member: r.member === true,
    })),
  }
}
