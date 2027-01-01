import { beforeAll, describe, expect, it } from "vitest"
import { reparsedPrint, loadSqlParser, type SqlParser } from "simetra/compiler"
import { diffCatalogModels } from "simetra/model"
import { compareFingerprints } from "simetra/schema"
import { query } from "../../__tests__/support/db"
import { engine, inTarget, targetScope as scope } from "./build-plan.support"
import { read } from "./fingerprint.support"

/**
 * Друк приведення над масивом після відтворення бази з її ж тексту. Оракул —
 * сама база: правило над кожним друком дає той, далі якого друк уже не
 * міняється. `T` у таблицях — колонки спільної таблиці.
 */

let parse: SqlParser
beforeAll(async () => {
  parse = await loadSqlParser()
})

const V = "'b'::varchar, 'a'::varchar"
const TABLE = `
  create schema app;
  create domain app.code as varchar(20);
  create domain app."My (type" as varchar;
  create function app.takes(text[]) returns boolean
    language sql immutable as 'select true';
  create table app.t (id int primary key, v varchar(10), w varchar, d app.code,
    q app."My (type", t text, n numeric(5,2), net cidr, k int, ta text[],
    va varchar[], at timestamptz, "стан😀" varchar(10));`

/** Вид: як створити з друку, як прочитати друк і перший запис автора. */
interface Kind {
  name: string
  author: string
  again: (print: string) => string
  print: string
}
const constraint = (name: string) =>
  `select pg_get_constraintdef(oid) as p from pg_constraint where conname = '${name}'`
const onTable = (name: string, author: string): Kind => ({
  name,
  author: `alter table app.t add constraint ${name} ${author};`,
  again: (p) => `alter table app.t add constraint ${name} ${p};`,
  print: constraint(name),
})
const attribute = (column: string) =>
  `select pg_get_expr(adbin, adrelid) as p from pg_attrdef d
   join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
   where a.attname = '${column}'`
const whole = (name: string, author: string, print: string): Kind => ({
  name,
  author,
  again: (p) => `${p};`,
  print,
})

const KINDS: Kind[] = [
  onTable("k_check", "check (v in ('b', 'a'))"),
  onTable("k_exclude", "exclude (k with =) where (v in ('b', 'a'))"),
  {
    name: "domain check",
    author: `create domain app.dd as varchar(10) constraint k_domain check (value in ('b', 'a'));`,
    again: (p) =>
      `create domain app.dd as varchar(10) constraint k_domain ${p};`,
    print: constraint("k_domain"),
  },
  {
    name: "domain default",
    author: `create domain app.de as boolean default ('a'::varchar in (${V}));`,
    again: (p) => `create domain app.de as boolean default ${p};`,
    print: `select pg_get_expr(typdefaultbin, 0) as p from pg_type where typname = 'de'`,
  },
  {
    name: "column default",
    author: `alter table app.t add column z_default boolean default ('a'::varchar in (${V}));`,
    again: (p) =>
      `alter table app.t add column z_default boolean default ${p};`,
    print: attribute("z_default"),
  },
  {
    name: "generated column",
    author: `alter table app.t add column z_generated boolean generated always as (v in ('b', 'a')) stored;`,
    again: (p) =>
      `alter table app.t add column z_generated boolean generated always as (${p}) stored;`,
    print: attribute("z_generated"),
  },
  whole(
    "index",
    "create index k_index on app.t ((v in ('b', 'a'))) where w not in ('c', 'd');",
    "select pg_get_indexdef('app.k_index'::regclass) as p"
  ),
  {
    name: "policy",
    author: "create policy k_policy on app.t using (v in ('b', 'a'));",
    again: (p) => `create policy k_policy on app.t using (${p});`,
    print:
      "select pg_get_expr(polqual, polrelid) as p from pg_policy where polname = 'k_policy'",
  },
  {
    name: "policy with check",
    author:
      "create policy k_written on app.t for insert with check (v in ('b', 'a'));",
    again: (p) =>
      `create policy k_written on app.t for insert with check (${p});`,
    print:
      "select pg_get_expr(polwithcheck, polrelid) as p from pg_policy where polname = 'k_written'",
  },
  {
    name: "publication filter",
    // Приведення масиву Postgres у фільтрі не приймає, а вкладений OR — так
    author:
      "create publication k_publication for table app.t where (k in (id, 3, k));",
    again: (p) =>
      `create publication k_publication for table app.t where (${p});`,
    print: "select pg_get_expr(prqual, prrelid) as p from pg_publication_rel",
  },
  whole(
    "trigger",
    `create trigger k_trigger before update on app.t for each row
       when (new.v in ('b', 'a')) execute function suppress_redundant_updates_trigger();`,
    "select pg_get_triggerdef(oid) as p from pg_trigger where tgname = 'k_trigger'"
  ),
  {
    name: "view",
    author: `create view app.k_view as select case when v in ('b', 'a') then 1 else 2 end as q
       from app.t where w not in ('c', 'd');`,
    again: (p) => `create view app.k_view as ${p}`,
    print: "select pg_get_viewdef('app.k_view'::regclass) as p",
  },
  whole(
    "rule",
    "create rule k_rule as on update to app.t where (new.v in ('b', 'a')) do instead nothing;",
    "select pg_get_ruledef(oid) as p from pg_rewrite where rulename = 'k_rule'"
  ),
  {
    name: "partition key",
    author:
      "create table app.pt (v varchar(10)) partition by list ((v in ('b', 'a')));",
    again: (p) => `create table app.pt (v varchar(10)) partition by ${p};`,
    print: "select pg_get_partkeydef('app.pt'::regclass) as p",
  },
  whole(
    "function with an SQL body",
    `create function app.k_atomic(v varchar) returns boolean language sql
       begin atomic select v in ('b', 'a'); end;`,
    "select pg_get_functiondef('app.k_atomic'::regproc) as p"
  ),
  whole(
    "argument default over a long body",
    `create function app.k_long(z boolean default ('a'::varchar in (${V}))) returns boolean
       language sql as $f$ select (array['x'::varchar])::text[] is null ${"-- it's ( long ".repeat(200)}
       $f$;`,
    "select pg_get_functiondef('app.k_long'::regproc) as p"
  ),
]

const SHAPES = [
  "d in ('b', 'a')",
  "q in ('b', 'a')",
  "net in ('10.0.0.0/8', '11.0.0.0/8')",
  "v::varchar(3) in ('b', 'a')",
  "v = any (array['b', 'a']::varchar(1)[])",
  "v in ('a', null)",
  "v in ('it''s, ]::text[]', '(ARRAY[''a''])::text[]', E'a\\\\b', 'ї😀')",
  `"стан😀" in ('b', 'a') and w in ('ґ', 'є')`,
  "case v when 'a' then w else v end in ('a', 'b')",
  "v in (w, 'a', 'b')",
  // Кілька колонок у переліку — вкладений OR чи AND
  "v in (w, 'a', d)",
  "v not in (w, t, d, 'a', 'b')",
  // Друк лише з AND: ознака рядка у відбитку мусить бачити й його
  "k not in (id, k, id)",
  "k not in (id, 1, 2) and (k in (id, 3, id) or (v = 'a' or (w = 'b' or t = 'c')))",
  "(v, k) not in (('a', 1), ('b', 2), ('c', 3))",
  // Вихід із межі правила, який радить `plan.clone-mismatch`
  "app.takes(array[v::text, lower(w)::text])",
  "app.takes(array[array[v, 'a'], va])",
  "app.takes(array[array[v, 'c'], array['a', 'b']])",
  "app.takes(array[va, '{x}'::varchar[]])",
  "v = any (array['a', case when k > 0 then 'a'::varchar else w end])",
  "n = any (array[10, 20])",
  "n = any (array[k, 10])",
  // Кожен розбір знімає одне приведення
  "w = any (array['a', 'b']::varchar[]::text[]::varchar[])",
  "array[array[v, w], array['a', 'b']]::text[] @> ta",
  "at = any (array['2020-01-01', '2021-01-01']::timestamp(0) with time zone[])",
  "n = any (array[1, 2]::numeric(7,2)[])",
  "t in ('b', 'a')",
  `q = any (array['b', 'a']::app."My (type"[])`,
].map((shape, i) => onTable(`shape_${i}`, `check (${shape})`))

const ALL = [...KINDS, ...SHAPES]

const printsOf = async (url: string): Promise<string[]> => {
  const rows = await query<{ p: string }>(
    url,
    ALL.map((k, i) => `select ${i} as i, (${k.print}) as p`).join(
      " union all "
    ) + " order by i"
  )
  return rows.map((r) => r.p)
}

/** Друки кожного кола: база автора, відтворена з неї, і далі до сталого. */
async function rounds(): Promise<string[][]> {
  const out: string[][] = []
  let sql = ALL.map((k) => k.author)
  for (;;) {
    const prints = await inTarget(`${TABLE}\n${sql.join("\n")}`, printsOf)
    const last = out.at(-1)
    if (last !== undefined && prints.every((p, i) => p === last[i])) return out
    out.push(prints)
    if (out.length > 6) throw new Error("the prints never settle")
    sql = prints.map((p, i) => ALL[i]!.again(p))
  }
}

const tree = (sql: string): string => {
  const parsed = parse(sql)
  if (!parsed.ok) throw new Error(`${parsed.message}: ${sql}`)
  return JSON.stringify(
    parsed.statements.map((s) => s.stmt),
    (key, value: unknown) => (key === "location" ? undefined : value)
  )
}

const witness = async (url: string) => ({
  extracted: await engine.extract({ url }, scope),
  fingerprint: await read(url),
})
type Witnessed = Awaited<ReturnType<typeof witness>>

/** Що бачить кожен із трьох свідків доказу копії (платформна спека §6.2). */
const differences = (a: Witnessed, b: Witnessed) => {
  const sections = compareFingerprints(a.fingerprint, b.fingerprint, {
    owner: false,
  })
  return {
    plan: engine
      .plan(a.extracted.catalog, b.extracted.catalog, scope)
      .actions.map((x) => x.sql),
    model: diffCatalogModels(a.extracted.model, b.extracted.model, {
      columnOrder: true,
    }).map((d) => d.path),
    fingerprint: sections.comparable ? sections.differing : ["version"],
  }
}

describe("an expression that Postgres prints differently after a reload", () => {
  it("is reduced to the print that no reload changes, for every kind and shape", async () => {
    const seen = await rounds()
    const stable = seen.at(-1)!
    // Подвійне приведення доходить до сталого друку не за одне коло
    expect(seen.length).toBeGreaterThan(2)
    for (const prints of seen)
      for (const [i, kind] of ALL.entries())
        expect(reparsedPrint(prints[i]!), kind.author).toBe(stable[i])
    for (const [i, kind] of ALL.entries())
      expect(tree(kind.again(reparsedPrint(seen[0]![i]!))), kind.name).toBe(
        tree(kind.again(stable[i]!))
      )
    // Кожен вид справді несталий: інакше рядок нічого не доводить. Функцію
    // завантажувач тіні створює вдруге з її ж друку, тож тут вона вже стала
    for (const [i, kind] of KINDS.entries())
      if (!kind.print.includes("pg_get_functiondef"))
        expect(seen[0]![i], kind.name).not.toBe(stable[i])
  })

  it("gives the three witnesses the same facts before and after a reload", async () => {
    await inTarget(
      `${TABLE}\n${ALL.map((k) => k.author).join("\n")}`,
      async (url) => {
        const prints = await printsOf(url)
        const original = await witness(url)
        await inTarget(
          `${TABLE}\n${prints.map((p, i) => ALL[i]!.again(p)).join("\n")}`,
          async (copy) => {
            expect(await printsOf(copy)).not.toEqual(prints)
            expect(differences(original, await witness(copy))).toEqual({
              plan: [],
              model: [],
              fingerprint: [],
            })
          }
        )
      }
    )
  })

  // Чи колонка — значення, чи масив, з друку не видно. Здогад `(va)::text`
  // дав би чужий вираз, який копія ще й підтвердила б, тож друк дослівний
  it("is left as printed when the text does not show what the elements are", async () => {
    const rules = [
      onTable("values", "check (app.takes(array[v, w]))"),
      onTable("arrays", "check (app.takes(array[va, va]))"),
      onTable(
        "nested",
        "check (app.takes(array[array['{a}'::varchar], array[v, w]]))"
      ),
    ]
    await inTarget(
      `${TABLE} ${rules.map((k) => k.author).join("\n")}`,
      async (url) => {
        for (const rule of rules) {
          const [row] = await query<{ p: string }>(url, rule.print)
          expect(row!.p).toContain("])::text[]")
          expect(reparsedPrint(row!.p)).toBe(row!.p)
        }
      }
    )
  })

  // Мутація: правило стирає мітку, порядок, оператор чи довжину — копія з
  // іншим правилом пройшла б доказ
  describe.each<[string, (rule: string) => string, string]>([
    [
      "check",
      (rule) => `alter table app.t add constraint r check (${rule});`,
      "constraints",
    ],
    [
      "index",
      (rule) => `create index r on app.t (k) where ${rule};`,
      "indexes",
    ],
    [
      "policy",
      (rule) => `create policy r on app.t using (${rule});`,
      "policies",
    ],
  ])("a real difference in: %s", (_, place, section) => {
    it("is still seen by each witness", async () => {
      await inTarget(
        `${TABLE} ${place("v in ('b', 'a')")}`,
        async (baseUrl) => {
          const base = await witness(baseUrl)
          const others = {
            label: place("v in ('b', 'c')"),
            order: place("v in ('a', 'b')"),
            operator: place("v not in ('b', 'a')"),
            length: place("v = any (array['b', 'a']::varchar(2)[])"),
            missing: "",
          }
          for (const [name, rule] of Object.entries(others))
            await inTarget(`${TABLE} ${rule}`, async (url) => {
              const found = differences(base, await witness(url))
              expect(found.plan, name).not.toEqual([])
              expect(found.model, name).not.toEqual([])
              expect(found.fingerprint, name).toContain(section)
            })
        }
      )
    })
  })
})
