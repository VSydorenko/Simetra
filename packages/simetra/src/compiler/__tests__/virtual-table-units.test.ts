import { beforeAll, describe, expect, it } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import { loadSqlParser, type SqlParser } from "../sql/parse"
import type { SqlUnit } from "../sql/units"
import {
  CASH_ID,
  LEDGER_ID,
  SALES_ID,
  STOCK_ID,
  WALLET_ID,
  registersK4,
  unscopedRegistersK4,
} from "./fixtures/registers-k4"
import { kitchenSink } from "./fixtures/kitchen-sink"
import {
  attribute,
  catalog,
  expectClean,
  metaFiles,
  project,
  unqualified,
  uuid,
} from "./helpers"

let scoped: CompiledModel
let unscoped: CompiledModel
let integer: CompiledModel
let slices: CompiledModel
let parse: SqlParser

/**
 * Регістри відомостей: періодичний з ключем із носія, рядка й пари; без скоупу
 * й вимірів (порожній ключ) з читанням гостем; неперіодичний.
 */
function sliceRegisters(): Map<string, string> {
  const register = (
    n: number,
    name: string,
    overrides: Record<string, unknown>
  ) => ({
    [`information-registers/${name}/${name}.meta.json`]: {
      id: uuid(n),
      kind: "InformationRegister",
      name,
      physicalName: name.toLowerCase(),
      kindLabel: name.toLowerCase(),
      resources: [
        attribute("rate", { type: "Numeric", precision: 15, scale: 4 }),
      ],
      ...overrides,
    },
  })
  const code = () => attribute("code", { type: "String", length: 10 })
  return metaFiles({
    "project.meta.json": project({
      scopeKinds: [
        {
          id: uuid(7910),
          name: "org",
          physicalName: "org_id",
          root: { object: { kind: "Catalog", name: "Organization" } },
          setFunction: { name: "org_ids" },
          onRootDelete: "cascade",
        },
      ],
    }),
    "catalogs/Organization/Organization.meta.json": catalog("Organization", {
      scope: "org",
    }),
    "catalogs/Item/Item.meta.json": catalog("Item", { scope: "org" }),
    "catalogs/Place/Place.meta.json": catalog("Place", { scope: "org" }),
    ...register(7901, "Rates", {
      scope: "org",
      periodicity: "Month",
      dimensions: [
        code(),
        attribute("owner", {
          type: "Ref",
          allowedTypes: [
            { kind: "Catalog", name: "Item" },
            { kind: "Catalog", name: "Place" },
          ],
        }),
      ],
      attributes: [attribute("note", { type: "Text" })],
    }),
    ...register(7902, "Course", {
      scope: "none",
      periodicity: "Day",
      publicRead: "anon",
    }),
    ...register(7903, "Limits", { scope: "org", dimensions: [code()] }),
  })
}

beforeAll(async () => {
  parse = await loadSqlParser()
  const compiled = async (files: Map<string, string>) => {
    const result = await compile(files)
    expectClean(result, { allow: ["rights.scope-kind-unread"] })
    return result.model!
  }
  scoped = await compiled(registersK4())
  unscoped = await compiled(unscopedRegistersK4())
  // `Cash` з ресурсом `Integer`: міри й значення гілок — `bigint`.
  const files = unscopedRegistersK4()
  const path = "accumulation-registers/Cash/Cash.meta.json"
  const cash = JSON.parse(files.get(path)!) as { resources: unknown[] }
  cash.resources = [attribute("qty", { type: "Integer" })]
  files.set(path, JSON.stringify(cash))
  integer = await compiled(files)
  slices = await compiled(sliceRegisters())
})

type N = Record<string, unknown>

const virtualTableUnits = (model: CompiledModel, owner?: string): SqlUnit[] =>
  model.sqlUnits.filter(
    (u) =>
      u.generator === "virtualTables" &&
      (owner === undefined || u.ownerObjectId === owner)
  )

/** Функції генератора; порожній перелік зробив би перевірки циклів порожніми. */
const functions = (model: CompiledModel): SqlUnit[] => {
  const found = virtualTableUnits(model).filter((u) => u.class === "function")
  expect(found.length).toBeGreaterThan(0)
  return found
}

const unitSql = (model: CompiledModel, identity: string): string => {
  const unit = model.sqlUnits.find((u) => u.identity === identity)
  expect(unit, identity).toBeDefined()
  return unit!.sql
}

/** Дерево `CREATE FUNCTION` одиниці. */
const createFunction = (unit: SqlUnit): N =>
  (unit.tree as { CreateFunctionStmt: N }).CreateFunctionStmt

/** Тіло функції (рядок `AS`), розібране окремо: дерево `CREATE` його не містить. */
function body(unit: SqlUnit): N {
  const options = createFunction(unit).options as {
    DefElem: { defname: string; arg: N }
  }[]
  const as = options.find((o) => o.DefElem.defname === "as")!.DefElem.arg
  const text = (as.List as { items: { String: { sval: string } }[] }).items[0]!
    .String.sval
  const parsed = parse(text)
  if (!parsed.ok) throw new Error(parsed.message)
  return parsed.statements[0]!.stmt as N
}

/** Обидва проєкти регістрів накопичення: зі скоупом і без нього. */
const both = () => [
  ["scoped", () => scoped] as const,
  ["unscoped", () => unscoped] as const,
]

/** Кожен проєкт фікстур: обгортка функції спільна для всіх віртуальних таблиць. */
const all = () => [...both(), ["slices", () => slices] as const]

describe("virtual tables generator: units", () => {
  it.each([
    [
      "balance",
      () => scoped,
      STOCK_ID,
      [
        "stock_balance",
        "stock_balance_and_turnovers",
        "stock_balance_rows",
        "stock_turnovers_by_period",
        "stock_turnovers_by_period_rows",
      ],
    ],
    [
      "turnover",
      () => scoped,
      SALES_ID,
      [
        "sales_turnovers",
        "sales_turnovers_by_period",
        "sales_turnovers_by_period_rows",
        "sales_turnovers_rows",
      ],
    ],
    [
      "balance with the other key types",
      () => scoped,
      LEDGER_ID,
      [
        "ledger_balance",
        "ledger_balance_and_turnovers",
        "ledger_balance_rows",
        "ledger_turnovers_by_period",
        "ledger_turnovers_by_period_rows",
      ],
    ],
    [
      "balance without dimensions",
      () => scoped,
      CASH_ID,
      [
        "cash_balance",
        "cash_balance_and_turnovers",
        "cash_balance_rows",
        "cash_turnovers_by_period",
        "cash_turnovers_by_period_rows",
      ],
    ],
    [
      "balance over an external root",
      () => scoped,
      WALLET_ID,
      [
        "wallet_balance",
        "wallet_balance_and_turnovers",
        "wallet_balance_rows",
        "wallet_turnovers_by_period",
        "wallet_turnovers_by_period_rows",
      ],
    ],
    [
      "unscoped balance without dimensions",
      () => unscoped,
      CASH_ID,
      [
        "cash_balance",
        "cash_balance_and_turnovers",
        "cash_balance_rows",
        "cash_turnovers_by_period",
        "cash_turnovers_by_period_rows",
      ],
    ],
  ])(
    "%s: a function per accumulation virtual table of the contract, and its ungrouped twin where it has one",
    (_, model, owner, names) => {
      expect(
        virtualTableUnits(model(), owner)
          .filter((u) => u.class === "function")
          .map((u) => u.name)
          .sort()
      ).toEqual(names)
    }
  )

  // Форма, яку Postgres інлайнить (`inline_set_returning_function`): мова
  // SQL, `STABLE`, `SECURITY INVOKER`, без `SET` і без `STRICT`.
  it.each(all())(
    "%s: sql, STABLE, SECURITY INVOKER, no SET, no STRICT",
    (_, model) => {
      for (const unit of functions(model())) {
        const options = (
          createFunction(unit).options as {
            DefElem: { defname: string; arg: N }
          }[]
        ).map((o) => o.DefElem)
        expect(
          options.filter((o) => o.defname !== "as"),
          unit.identity
        ).toEqual([
          {
            defname: "language",
            arg: { String: { sval: "sql" } },
            defaction: "DEFELEM_UNSPEC",
          },
          {
            defname: "volatility",
            arg: { String: { sval: "stable" } },
            defaction: "DEFELEM_UNSPEC",
          },
          {
            defname: "security",
            arg: { Boolean: { boolval: false } },
            defaction: "DEFELEM_UNSPEC",
          },
        ])
      }
    }
  )

  it("p_inclusive defaults to false; result columns are the contract's", () => {
    expect(
      unitSql(
        scoped,
        "function:public.stock_balance(timestamptz,text,uuid,bool)"
      )
        .split("\n")
        .slice(0, 3)
    ).toEqual([
      "CREATE OR REPLACE FUNCTION public.stock_balance(p_at timestamp with time zone, p_recorder_type text, p_recorder_id uuid, p_inclusive boolean DEFAULT false)",
      "RETURNS TABLE(org_id uuid, label character varying(40), at timestamp with time zone, blob bytea, amount numeric, tags text[], qty numeric)",
      "LANGUAGE sql STABLE SECURITY INVOKER",
    ])
  })

  // Ребра порядку створення — до трьох таблиць регістра
  // (`docs/architecture/registers.md` «Віртуальні таблиці»): тіло функції читає
  // їх, тож функція створюється після них.
  it.each([
    ["stock_balance", ["stock", "stock_turnovers_month", "stock_totals"]],
    [
      "stock_balance_and_turnovers",
      ["stock", "stock_turnovers_month", "stock_totals"],
    ],
    ["sales_turnovers", ["sales", "sales_turnovers_month"]],
    ["sales_turnovers_by_period", ["sales", "sales_turnovers_month"]],
    ["stock_balance_rows", ["stock", "stock_turnovers_month", "stock_totals"]],
    ["sales_turnovers_rows", ["sales", "sales_turnovers_month"]],
  ])("%s requires the register tables", (name, tables) => {
    const unit = functions(scoped).find((u) => u.name === name)!
    expect(unit.requires).toEqual(
      tables.map((table) => ({ type: "table", schema: "public", name: table }))
    )
  })

  // `EXECUTE` — читачам таблиці рухів (`tableReaders`), `PUBLIC` і гостю — ні.
  it.each(both())(
    "%s: EXECUTE to the readers of the movements, not PUBLIC",
    (_, model) => {
      for (const fn of functions(model())) {
        const signature = fn.identity.slice("function:".length)
        const grants = virtualTableUnits(model())
          .filter(
            (u) =>
              u.class === "grant" &&
              u.identity.includes(`:function:${signature}:`)
          )
          .map((u) => u.identity)
          .sort()
        expect(grants, fn.identity).toEqual(
          [
            `grant:revoke:function:${signature}:public:execute`,
            `grant:revoke:function:${signature}:simetra_anon:execute`,
            `grant:grant:function:${signature}:simetra_user:execute`,
            `grant:grant:function:${signature}:simetra_command:execute`,
          ].sort()
        )
      }
    }
  )
})

describe("virtual tables generator: the body does not rely on search_path", () => {
  // Тіло розбирається зі шляхом того, хто кличе.
  it.each(all())(
    "%s: every relation, function, operator, type and collation is qualified",
    (_, model) => {
      const bodies = functions(model())
      for (const unit of bodies)
        expect(unqualified(body(unit)), unit.identity).toEqual([])
    }
  )

  // Перевіряч сам ловить кожну некваліфіковану форму: інакше зелений тест
  // вище нічого не доводить.
  it.each([
    ["function", "pg_catalog.sum(", "sum("],
    ["operator", "OPERATOR(pg_catalog.=)", "="],
    ["type", "::pg_catalog.date", "::date"],
    ["collation", 'COLLATE pg_catalog."C"', 'COLLATE "C"'],
    ["relation", "FROM public.stock_totals", "FROM stock_totals"],
  ])("the check catches an unqualified %s", (_, from, to) => {
    const unit = virtualTableUnits(scoped).find(
      (u) => u.name === "stock_balance" && u.class === "function"
    )!
    const mutated = unit.sql.replace(from, to)
    expect(mutated).not.toBe(unit.sql)
    const parsed = parse(mutated)
    if (!parsed.ok) throw new Error(parsed.message)
    expect(
      unqualified(
        body({ ...unit, tree: parsed.statements[0]!.stmt } as SqlUnit)
      ).length
    ).toBeGreaterThan(0)
  })

  // регістри «Віртуальні таблиці»: умову на код ключа планувальник переносить у
  // гілку `UNION ALL` лише над голою колонкою; ключ регістра в результаті —
  // `key` контракту без колонок періоду, які таблиця рахує сама.
  it.each(both())(
    "%s: every arm projects the key as bare table columns",
    (_, model) => {
      for (const register of model().contracts.registers)
        for (const [table, { name }] of register.virtualTables.flatMap((t) =>
          [t.function, ...(t.rows === undefined ? [] : [t.rows])].map(
            (fn) => [t, fn] as const
          )
        )) {
          const unit = functions(model()).find((u) => u.name === name)
          expect(unit, name).toBeDefined()
          const select = body(unit!).SelectStmt as N
          const from = (
            select.fromClause as { RangeSubselect: { subquery: N } }[]
          )[0]!.RangeSubselect.subquery
          const arms: N[] = []
          const walk = (stmt: N) => {
            if (stmt.op === "SETOP_UNION") {
              expect(stmt.all, unit!.identity).toBe(true)
              walk(stmt.larg as N)
              walk(stmt.rarg as N)
            } else arms.push(stmt)
          }
          walk(from.SelectStmt as N)
          expect(arms.length, unit!.identity).toBeGreaterThan(1)
          const key = table.key.filter(
            (name) =>
              table.columns.find((c) => c.name === name)!.part === undefined
          )
          for (const arm of arms) {
            const targets = (arm.targetList as { ResTarget: { val: N } }[])
              .slice(0, key.length)
              .map((t) =>
                (
                  (t.ResTarget.val.ColumnRef as N).fields as {
                    String: { sval: string }
                  }[]
                )
                  .map((f) => f.String.sval)
                  .at(-1)
              )
            expect(targets, unit!.identity).toEqual(key)
          }
        }
    }
  )
})

/**
 * Повний текст найменших форм: одинак без скоупу (без ключа й групування) і
 * оборотний регістр (нетто). Значення формул доводять DB-тести.
 */
describe("virtual tables generator: whole statements", () => {
  it("balance of an unscoped register without dimensions", () => {
    expect(
      unitSql(
        unscoped,
        "function:public.cash_balance(timestamptz,text,uuid,bool)"
      )
    )
      .toBe(`CREATE OR REPLACE FUNCTION public.cash_balance(p_at timestamp with time zone, p_recorder_type text, p_recorder_id uuid, p_inclusive boolean DEFAULT false)
RETURNS TABLE(qty numeric)
LANGUAGE sql STABLE SECURITY INVOKER
AS $simetra$
SELECT (pg_catalog.sum(u.v1))::numeric AS qty FROM (SELECT (x.qty)::numeric AS v1 FROM public.cash_totals x UNION ALL SELECT (OPERATOR(pg_catalog.-) ((x.qty_receipt)::numeric OPERATOR(pg_catalog.-) (x.qty_expense)::numeric)) AS v1 FROM public.cash_turnovers_month x WHERE x.month OPERATOR(pg_catalog.>) pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date UNION ALL SELECT (OPERATOR(pg_catalog.-) ((CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Receipt' THEN mv.qty WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Expense' THEN (OPERATOR(pg_catalog.-) mv.qty) ELSE 0::numeric(15,3) END)::numeric)) AS v1 FROM public.cash mv WHERE mv.active AND mv.period OPERATOR(pg_catalog.>=) $1 AND mv.period OPERATOR(pg_catalog.<) ((pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.+) '1 month 1 day'::pg_catalog.interval)::pg_catalog.timestamp AT TIME ZONE 'Europe/Kyiv') AND pg_catalog.date_trunc('month', (mv.period AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.=) pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date AND CASE WHEN $2 IS NULL OR $3 IS NULL THEN mv.period OPERATOR(pg_catalog.>) $1 WHEN $4 THEN ROW(mv.period, mv.recorder_type, mv.recorder_id) OPERATOR(pg_catalog.>) ROW($1, $2 COLLATE pg_catalog."C", $3) ELSE ROW(mv.period, mv.recorder_type, mv.recorder_id) OPERATOR(pg_catalog.>=) ROW($1, $2 COLLATE pg_catalog."C", $3) END) u HAVING NOT (pg_catalog.sum(u.v1) OPERATOR(pg_catalog.=) 0)
$simetra$;`)
  })

  it("balance and turnovers of an unscoped register without dimensions", () => {
    expect(
      unitSql(
        unscoped,
        "function:public.cash_balance_and_turnovers(timestamptz,timestamptz)"
      )
    )
      .toBe(`CREATE OR REPLACE FUNCTION public.cash_balance_and_turnovers(p_from timestamp with time zone, p_to timestamp with time zone)
RETURNS TABLE(qty_opening numeric, qty_receipt numeric, qty_expense numeric, qty_closing numeric)
LANGUAGE sql STABLE SECURITY INVOKER
AS $simetra$
SELECT (pg_catalog.sum(u.v1))::numeric AS qty_opening, (pg_catalog.sum(u.v2))::numeric AS qty_receipt, (pg_catalog.sum(u.v3))::numeric AS qty_expense, (pg_catalog.sum(u.v1) OPERATOR(pg_catalog.+) pg_catalog.sum(u.v2) OPERATOR(pg_catalog.-) pg_catalog.sum(u.v3))::numeric AS qty_closing FROM (SELECT (x.qty)::numeric AS v1, (0::numeric(15,3))::numeric AS v2, (0::numeric(15,3))::numeric AS v3 FROM public.cash_totals x WHERE $1 IS NOT NULL UNION ALL SELECT (OPERATOR(pg_catalog.-) ((x.qty_receipt)::numeric OPERATOR(pg_catalog.-) (x.qty_expense)::numeric)) AS v1, (0::numeric(15,3))::numeric AS v2, (0::numeric(15,3))::numeric AS v3 FROM public.cash_turnovers_month x WHERE x.month OPERATOR(pg_catalog.>) pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date UNION ALL SELECT (OPERATOR(pg_catalog.-) ((CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Receipt' THEN mv.qty WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Expense' THEN (OPERATOR(pg_catalog.-) mv.qty) ELSE 0::numeric(15,3) END)::numeric)) AS v1, (0::numeric(15,3))::numeric AS v2, (0::numeric(15,3))::numeric AS v3 FROM public.cash mv WHERE mv.active AND mv.period OPERATOR(pg_catalog.>=) $1 AND mv.period OPERATOR(pg_catalog.<) ((pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.+) '1 month 1 day'::pg_catalog.interval)::pg_catalog.timestamp AT TIME ZONE 'Europe/Kyiv') AND pg_catalog.date_trunc('month', (mv.period AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.=) pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date UNION ALL SELECT (0::numeric(15,3))::numeric AS v1, (x.qty_receipt)::numeric AS v2, (x.qty_expense)::numeric AS v3 FROM public.cash_turnovers_month x WHERE ($1 IS NULL OR x.month OPERATOR(pg_catalog.>) pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date) AND ($2 IS NULL OR x.month OPERATOR(pg_catalog.<) pg_catalog.date_trunc('month', ($2 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date) UNION ALL SELECT (0::numeric(15,3))::numeric AS v1, (CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Receipt' THEN mv.qty ELSE 0::numeric(15,3) END)::numeric AS v2, (CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Expense' THEN mv.qty ELSE 0::numeric(15,3) END)::numeric AS v3 FROM public.cash mv WHERE mv.active AND mv.period OPERATOR(pg_catalog.>=) $1 AND mv.period OPERATOR(pg_catalog.<) ((pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.+) '1 month 1 day'::pg_catalog.interval)::pg_catalog.timestamp AT TIME ZONE 'Europe/Kyiv') AND pg_catalog.date_trunc('month', (mv.period AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.=) pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date AND ($2 IS NULL OR mv.period OPERATOR(pg_catalog.<=) $2) UNION ALL SELECT (0::numeric(15,3))::numeric AS v1, (CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Receipt' THEN mv.qty ELSE 0::numeric(15,3) END)::numeric AS v2, (CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Expense' THEN mv.qty ELSE 0::numeric(15,3) END)::numeric AS v3 FROM public.cash mv WHERE mv.active AND mv.period OPERATOR(pg_catalog.>=) ((pg_catalog.date_trunc('month', ($2 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.-) '1 day'::pg_catalog.interval)::pg_catalog.timestamp AT TIME ZONE 'Europe/Kyiv') AND mv.period OPERATOR(pg_catalog.<=) $2 AND pg_catalog.date_trunc('month', (mv.period AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.=) pg_catalog.date_trunc('month', ($2 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date AND ($1 IS NULL OR pg_catalog.date_trunc('month', ($2 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.>) pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date)) u HAVING NOT (pg_catalog.sum(u.v1) OPERATOR(pg_catalog.=) 0 AND pg_catalog.sum(u.v2) OPERATOR(pg_catalog.=) 0 AND pg_catalog.sum(u.v3) OPERATOR(pg_catalog.=) 0)
$simetra$;`)
  })

  it("balance and turnovers of an Integer resource: measures and arm values are bigint before any arithmetic", () => {
    expect(
      unitSql(
        integer,
        "function:public.cash_balance_and_turnovers(timestamptz,timestamptz)"
      )
    )
      .toBe(`CREATE OR REPLACE FUNCTION public.cash_balance_and_turnovers(p_from timestamp with time zone, p_to timestamp with time zone)
RETURNS TABLE(qty_opening bigint, qty_receipt bigint, qty_expense bigint, qty_closing bigint)
LANGUAGE sql STABLE SECURITY INVOKER
AS $simetra$
SELECT (pg_catalog.sum(u.v1))::bigint AS qty_opening, (pg_catalog.sum(u.v2))::bigint AS qty_receipt, (pg_catalog.sum(u.v3))::bigint AS qty_expense, (pg_catalog.sum(u.v1) OPERATOR(pg_catalog.+) pg_catalog.sum(u.v2) OPERATOR(pg_catalog.-) pg_catalog.sum(u.v3))::bigint AS qty_closing FROM (SELECT (x.qty)::bigint AS v1, (0::integer)::bigint AS v2, (0::integer)::bigint AS v3 FROM public.cash_totals x WHERE $1 IS NOT NULL UNION ALL SELECT (OPERATOR(pg_catalog.-) ((x.qty_receipt)::bigint OPERATOR(pg_catalog.-) (x.qty_expense)::bigint)) AS v1, (0::integer)::bigint AS v2, (0::integer)::bigint AS v3 FROM public.cash_turnovers_month x WHERE x.month OPERATOR(pg_catalog.>) pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date UNION ALL SELECT (OPERATOR(pg_catalog.-) ((CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Receipt' THEN mv.qty WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Expense' THEN (OPERATOR(pg_catalog.-) mv.qty) ELSE 0::integer END)::bigint)) AS v1, (0::integer)::bigint AS v2, (0::integer)::bigint AS v3 FROM public.cash mv WHERE mv.active AND mv.period OPERATOR(pg_catalog.>=) $1 AND mv.period OPERATOR(pg_catalog.<) ((pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.+) '1 month 1 day'::pg_catalog.interval)::pg_catalog.timestamp AT TIME ZONE 'Europe/Kyiv') AND pg_catalog.date_trunc('month', (mv.period AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.=) pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date UNION ALL SELECT (0::integer)::bigint AS v1, (x.qty_receipt)::bigint AS v2, (x.qty_expense)::bigint AS v3 FROM public.cash_turnovers_month x WHERE ($1 IS NULL OR x.month OPERATOR(pg_catalog.>) pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date) AND ($2 IS NULL OR x.month OPERATOR(pg_catalog.<) pg_catalog.date_trunc('month', ($2 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date) UNION ALL SELECT (0::integer)::bigint AS v1, (CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Receipt' THEN mv.qty ELSE 0::integer END)::bigint AS v2, (CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Expense' THEN mv.qty ELSE 0::integer END)::bigint AS v3 FROM public.cash mv WHERE mv.active AND mv.period OPERATOR(pg_catalog.>=) $1 AND mv.period OPERATOR(pg_catalog.<) ((pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.+) '1 month 1 day'::pg_catalog.interval)::pg_catalog.timestamp AT TIME ZONE 'Europe/Kyiv') AND pg_catalog.date_trunc('month', (mv.period AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.=) pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date AND ($2 IS NULL OR mv.period OPERATOR(pg_catalog.<=) $2) UNION ALL SELECT (0::integer)::bigint AS v1, (CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Receipt' THEN mv.qty ELSE 0::integer END)::bigint AS v2, (CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Expense' THEN mv.qty ELSE 0::integer END)::bigint AS v3 FROM public.cash mv WHERE mv.active AND mv.period OPERATOR(pg_catalog.>=) ((pg_catalog.date_trunc('month', ($2 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.-) '1 day'::pg_catalog.interval)::pg_catalog.timestamp AT TIME ZONE 'Europe/Kyiv') AND mv.period OPERATOR(pg_catalog.<=) $2 AND pg_catalog.date_trunc('month', (mv.period AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.=) pg_catalog.date_trunc('month', ($2 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date AND ($1 IS NULL OR pg_catalog.date_trunc('month', ($2 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.>) pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date)) u HAVING NOT (pg_catalog.sum(u.v1) OPERATOR(pg_catalog.=) 0 AND pg_catalog.sum(u.v2) OPERATOR(pg_catalog.=) 0 AND pg_catalog.sum(u.v3) OPERATOR(pg_catalog.=) 0)
$simetra$;`)
  })

  it("turnovers of a scoped turnover register", () => {
    expect(
      unitSql(
        scoped,
        "function:public.sales_turnovers(timestamptz,timestamptz)"
      )
    )
      .toBe(`CREATE OR REPLACE FUNCTION public.sales_turnovers(p_from timestamp with time zone, p_to timestamp with time zone)
RETURNS TABLE(org_id uuid, label character varying(40), qty numeric)
LANGUAGE sql STABLE SECURITY INVOKER
AS $simetra$
SELECT u.k1, u.k2, (pg_catalog.sum(u.v1))::numeric AS qty FROM (SELECT x.org_id AS k1, x.label AS k2, (x.qty)::numeric AS v1 FROM public.sales_turnovers_month x WHERE ($1 IS NULL OR x.month OPERATOR(pg_catalog.>) pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date) AND ($2 IS NULL OR x.month OPERATOR(pg_catalog.<) pg_catalog.date_trunc('month', ($2 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date) UNION ALL SELECT mv.org_id AS k1, mv.label AS k2, (mv.qty)::numeric AS v1 FROM public.sales mv WHERE mv.active AND mv.period OPERATOR(pg_catalog.>=) $1 AND mv.period OPERATOR(pg_catalog.<) ((pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.+) '1 month 1 day'::pg_catalog.interval)::pg_catalog.timestamp AT TIME ZONE 'Europe/Kyiv') AND pg_catalog.date_trunc('month', (mv.period AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.=) pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date AND ($2 IS NULL OR mv.period OPERATOR(pg_catalog.<=) $2) UNION ALL SELECT mv.org_id AS k1, mv.label AS k2, (mv.qty)::numeric AS v1 FROM public.sales mv WHERE mv.active AND mv.period OPERATOR(pg_catalog.>=) ((pg_catalog.date_trunc('month', ($2 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.-) '1 day'::pg_catalog.interval)::pg_catalog.timestamp AT TIME ZONE 'Europe/Kyiv') AND mv.period OPERATOR(pg_catalog.<=) $2 AND pg_catalog.date_trunc('month', (mv.period AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.=) pg_catalog.date_trunc('month', ($2 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date AND ($1 IS NULL OR pg_catalog.date_trunc('month', ($2 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.>) pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date)) u GROUP BY u.k1, u.k2 HAVING NOT (pg_catalog.sum(u.v1) OPERATOR(pg_catalog.=) 0)
$simetra$;`)
  })
})

/**
 * Двійник без згортання (`rows` контракту): ті самі гілки, без групування й
 * правила нуля. Рівність чисел згорнутого двійника й функції доводять DB-тести.
 */
describe("virtual tables generator: the ungrouped twins", () => {
  it("balance_rows of an unscoped register without dimensions", () => {
    expect(
      unitSql(
        unscoped,
        "function:public.cash_balance_rows(timestamptz,text,uuid,bool)"
      )
    )
      .toBe(`CREATE OR REPLACE FUNCTION public.cash_balance_rows(p_at timestamp with time zone, p_recorder_type text, p_recorder_id uuid, p_inclusive boolean DEFAULT false)
RETURNS TABLE(qty numeric)
LANGUAGE sql STABLE SECURITY INVOKER
AS $simetra$
SELECT (u.v1)::numeric AS qty FROM (SELECT (x.qty)::numeric AS v1 FROM public.cash_totals x UNION ALL SELECT (OPERATOR(pg_catalog.-) ((x.qty_receipt)::numeric OPERATOR(pg_catalog.-) (x.qty_expense)::numeric)) AS v1 FROM public.cash_turnovers_month x WHERE x.month OPERATOR(pg_catalog.>) pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date UNION ALL SELECT (OPERATOR(pg_catalog.-) ((CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Receipt' THEN mv.qty WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Expense' THEN (OPERATOR(pg_catalog.-) mv.qty) ELSE 0::numeric(15,3) END)::numeric)) AS v1 FROM public.cash mv WHERE mv.active AND mv.period OPERATOR(pg_catalog.>=) $1 AND mv.period OPERATOR(pg_catalog.<) ((pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.+) '1 month 1 day'::pg_catalog.interval)::pg_catalog.timestamp AT TIME ZONE 'Europe/Kyiv') AND pg_catalog.date_trunc('month', (mv.period AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.=) pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date AND CASE WHEN $2 IS NULL OR $3 IS NULL THEN mv.period OPERATOR(pg_catalog.>) $1 WHEN $4 THEN ROW(mv.period, mv.recorder_type, mv.recorder_id) OPERATOR(pg_catalog.>) ROW($1, $2 COLLATE pg_catalog."C", $3) ELSE ROW(mv.period, mv.recorder_type, mv.recorder_id) OPERATOR(pg_catalog.>=) ROW($1, $2 COLLATE pg_catalog."C", $3) END) u
$simetra$;`)
  })

  it("turnovers_rows of a scoped turnover register", () => {
    expect(
      unitSql(
        scoped,
        "function:public.sales_turnovers_rows(timestamptz,timestamptz)"
      )
    )
      .toBe(`CREATE OR REPLACE FUNCTION public.sales_turnovers_rows(p_from timestamp with time zone, p_to timestamp with time zone)
RETURNS TABLE(org_id uuid, label character varying(40), qty numeric)
LANGUAGE sql STABLE SECURITY INVOKER
AS $simetra$
SELECT u.k1, u.k2, (u.v1)::numeric AS qty FROM (SELECT x.org_id AS k1, x.label AS k2, (x.qty)::numeric AS v1 FROM public.sales_turnovers_month x WHERE ($1 IS NULL OR x.month OPERATOR(pg_catalog.>) pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date) AND ($2 IS NULL OR x.month OPERATOR(pg_catalog.<) pg_catalog.date_trunc('month', ($2 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date) UNION ALL SELECT mv.org_id AS k1, mv.label AS k2, (mv.qty)::numeric AS v1 FROM public.sales mv WHERE mv.active AND mv.period OPERATOR(pg_catalog.>=) $1 AND mv.period OPERATOR(pg_catalog.<) ((pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.+) '1 month 1 day'::pg_catalog.interval)::pg_catalog.timestamp AT TIME ZONE 'Europe/Kyiv') AND pg_catalog.date_trunc('month', (mv.period AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.=) pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date AND ($2 IS NULL OR mv.period OPERATOR(pg_catalog.<=) $2) UNION ALL SELECT mv.org_id AS k1, mv.label AS k2, (mv.qty)::numeric AS v1 FROM public.sales mv WHERE mv.active AND mv.period OPERATOR(pg_catalog.>=) ((pg_catalog.date_trunc('month', ($2 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.-) '1 day'::pg_catalog.interval)::pg_catalog.timestamp AT TIME ZONE 'Europe/Kyiv') AND mv.period OPERATOR(pg_catalog.<=) $2 AND pg_catalog.date_trunc('month', (mv.period AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.=) pg_catalog.date_trunc('month', ($2 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date AND ($1 IS NULL OR pg_catalog.date_trunc('month', ($2 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.>) pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date)) u
$simetra$;`)
  })

  it("turnovers_by_period_rows: the moment is the one of the movement", () => {
    expect(
      unitSql(
        unscoped,
        "function:public.cash_turnovers_by_period_rows(timestamptz,timestamptz,text)"
      )
    )
      .toBe(`CREATE OR REPLACE FUNCTION public.cash_turnovers_by_period_rows(p_from timestamp with time zone, p_to timestamp with time zone, p_periodicity text)
RETURNS TABLE(period date, recorder_type text, recorder_id uuid, recorder_moment timestamp with time zone, qty_receipt numeric, qty_expense numeric)
LANGUAGE sql STABLE SECURITY INVOKER
AS $simetra$
SELECT u.k1, u.k2, u.k3, u.m AS recorder_moment, (u.v1)::numeric AS qty_receipt, (u.v2)::numeric AS qty_expense FROM (SELECT pg_catalog.date_trunc($3, x.month::pg_catalog.timestamp)::pg_catalog.date AS k1, NULL::pg_catalog.text COLLATE pg_catalog."C" AS k2, NULL::pg_catalog.uuid AS k3, NULL::pg_catalog.timestamptz AS m, (x.qty_receipt)::numeric AS v1, (x.qty_expense)::numeric AS v2 FROM public.cash_turnovers_month x WHERE CASE WHEN $3 OPERATOR(pg_catalog.=) ANY (ARRAY['month', 'quarter', 'year']) THEN true WHEN $3 OPERATOR(pg_catalog.=) ANY (ARRAY['day', 'month', 'quarter', 'year', 'recorder']) THEN false ELSE ('read.periodicity-unknown: turnovers by period have no periodicity '::pg_catalog.text OPERATOR(pg_catalog.||) pg_catalog.quote_nullable($3) OPERATOR(pg_catalog.||) '. A row covers one period, so the periodicity is one of day, month, quarter, year, recorder; pass one of them as p_periodicity.')::pg_catalog.bool END AND ($1 IS NULL OR x.month OPERATOR(pg_catalog.>) pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date) AND ($2 IS NULL OR x.month OPERATOR(pg_catalog.<) pg_catalog.date_trunc('month', ($2 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date) UNION ALL SELECT pg_catalog.date_trunc($3, pg_catalog.date_trunc('month', (mv.period AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date::pg_catalog.timestamp)::pg_catalog.date AS k1, NULL::pg_catalog.text COLLATE pg_catalog."C" AS k2, NULL::pg_catalog.uuid AS k3, NULL::pg_catalog.timestamptz AS m, (CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Receipt' THEN mv.qty ELSE 0::numeric(15,3) END)::numeric AS v1, (CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Expense' THEN mv.qty ELSE 0::numeric(15,3) END)::numeric AS v2 FROM public.cash mv WHERE CASE WHEN $3 OPERATOR(pg_catalog.=) ANY (ARRAY['month', 'quarter', 'year']) THEN true WHEN $3 OPERATOR(pg_catalog.=) ANY (ARRAY['day', 'month', 'quarter', 'year', 'recorder']) THEN false ELSE ('read.periodicity-unknown: turnovers by period have no periodicity '::pg_catalog.text OPERATOR(pg_catalog.||) pg_catalog.quote_nullable($3) OPERATOR(pg_catalog.||) '. A row covers one period, so the periodicity is one of day, month, quarter, year, recorder; pass one of them as p_periodicity.')::pg_catalog.bool END AND mv.active AND mv.period OPERATOR(pg_catalog.>=) $1 AND mv.period OPERATOR(pg_catalog.<) ((pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.+) '1 month 1 day'::pg_catalog.interval)::pg_catalog.timestamp AT TIME ZONE 'Europe/Kyiv') AND pg_catalog.date_trunc('month', (mv.period AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.=) pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date AND ($2 IS NULL OR mv.period OPERATOR(pg_catalog.<=) $2) UNION ALL SELECT pg_catalog.date_trunc($3, pg_catalog.date_trunc('month', (mv.period AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date::pg_catalog.timestamp)::pg_catalog.date AS k1, NULL::pg_catalog.text COLLATE pg_catalog."C" AS k2, NULL::pg_catalog.uuid AS k3, NULL::pg_catalog.timestamptz AS m, (CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Receipt' THEN mv.qty ELSE 0::numeric(15,3) END)::numeric AS v1, (CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Expense' THEN mv.qty ELSE 0::numeric(15,3) END)::numeric AS v2 FROM public.cash mv WHERE CASE WHEN $3 OPERATOR(pg_catalog.=) ANY (ARRAY['month', 'quarter', 'year']) THEN true WHEN $3 OPERATOR(pg_catalog.=) ANY (ARRAY['day', 'month', 'quarter', 'year', 'recorder']) THEN false ELSE ('read.periodicity-unknown: turnovers by period have no periodicity '::pg_catalog.text OPERATOR(pg_catalog.||) pg_catalog.quote_nullable($3) OPERATOR(pg_catalog.||) '. A row covers one period, so the periodicity is one of day, month, quarter, year, recorder; pass one of them as p_periodicity.')::pg_catalog.bool END AND mv.active AND mv.period OPERATOR(pg_catalog.>=) ((pg_catalog.date_trunc('month', ($2 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.-) '1 day'::pg_catalog.interval)::pg_catalog.timestamp AT TIME ZONE 'Europe/Kyiv') AND mv.period OPERATOR(pg_catalog.<=) $2 AND pg_catalog.date_trunc('month', (mv.period AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.=) pg_catalog.date_trunc('month', ($2 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date AND ($1 IS NULL OR pg_catalog.date_trunc('month', ($2 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date OPERATOR(pg_catalog.>) pg_catalog.date_trunc('month', ($1 AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date) UNION ALL SELECT pg_catalog.date_trunc('day', (mv.period AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date AS k1, NULL::pg_catalog.text COLLATE pg_catalog."C" AS k2, NULL::pg_catalog.uuid AS k3, NULL::pg_catalog.timestamptz AS m, (CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Receipt' THEN mv.qty ELSE 0::numeric(15,3) END)::numeric AS v1, (CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Expense' THEN mv.qty ELSE 0::numeric(15,3) END)::numeric AS v2 FROM public.cash mv WHERE CASE WHEN $3 OPERATOR(pg_catalog.=) ANY (ARRAY['day']) THEN true WHEN $3 OPERATOR(pg_catalog.=) ANY (ARRAY['day', 'month', 'quarter', 'year', 'recorder']) THEN false ELSE ('read.periodicity-unknown: turnovers by period have no periodicity '::pg_catalog.text OPERATOR(pg_catalog.||) pg_catalog.quote_nullable($3) OPERATOR(pg_catalog.||) '. A row covers one period, so the periodicity is one of day, month, quarter, year, recorder; pass one of them as p_periodicity.')::pg_catalog.bool END AND mv.active AND mv.period OPERATOR(pg_catalog.>=) CASE WHEN $1 IS NULL THEN '-infinity'::pg_catalog.timestamptz ELSE $1 END AND mv.period OPERATOR(pg_catalog.<=) CASE WHEN $2 IS NULL THEN 'infinity'::pg_catalog.timestamptz ELSE $2 END UNION ALL SELECT pg_catalog.date_trunc('day', (mv.period AT TIME ZONE 'Europe/Kyiv'))::pg_catalog.date AS k1, mv.recorder_type AS k2, mv.recorder_id AS k3, mv.period AS m, (CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Receipt' THEN mv.qty ELSE 0::numeric(15,3) END)::numeric AS v1, (CASE WHEN mv.movement_type OPERATOR(pg_catalog.=) 'Expense' THEN mv.qty ELSE 0::numeric(15,3) END)::numeric AS v2 FROM public.cash mv WHERE CASE WHEN $3 OPERATOR(pg_catalog.=) ANY (ARRAY['recorder']) THEN true WHEN $3 OPERATOR(pg_catalog.=) ANY (ARRAY['day', 'month', 'quarter', 'year', 'recorder']) THEN false ELSE ('read.periodicity-unknown: turnovers by period have no periodicity '::pg_catalog.text OPERATOR(pg_catalog.||) pg_catalog.quote_nullable($3) OPERATOR(pg_catalog.||) '. A row covers one period, so the periodicity is one of day, month, quarter, year, recorder; pass one of them as p_periodicity.')::pg_catalog.bool END AND mv.active AND mv.period OPERATOR(pg_catalog.>=) CASE WHEN $1 IS NULL THEN '-infinity'::pg_catalog.timestamptz ELSE $1 END AND mv.period OPERATOR(pg_catalog.<=) CASE WHEN $2 IS NULL THEN 'infinity'::pg_catalog.timestamptz ELSE $2 END) u
$simetra$;`)
  })

  it.each(both())(
    "%s: a twin has the signature and the branches of its function",
    (_, model) => {
      const parts = (name: string) => {
        const { sql } = functions(model()).find((u) => u.name === name)!
        const [head, columns, , , text] = sql.split("\n")
        const [, branches, tail] = /( FROM \(SELECT .*\) u)(.*)$/.exec(text!)!
        return {
          signature: [head!.slice(head!.indexOf("(")), columns, branches],
          tail,
        }
      }
      const twins = model().contracts.registers.flatMap((r) =>
        r.virtualTables.filter((t) => t.rows !== undefined)
      )
      expect(twins.length).toBeGreaterThan(0)
      for (const t of twins) {
        const twin = parts(t.rows!.name)
        const grouped = parts(t.function.name)
        expect(twin.signature, t.rows!.name).toEqual(grouped.signature)
        expect(grouped.tail, t.function.name).toContain("HAVING")
        expect(twin.tail, t.rows!.name).toBe("")
      }
    }
  )
})

describe("virtual tables generator: slice of the last records", () => {
  const RATES = "function:public.rates_slice_last(timestamptz)"
  const COURSE = "function:public.course_slice_last(timestamptz)"

  // Межа включна, `NULL` — без межі; ключ — голі колонки, тож умову запиту
  // планувальник переносить до таблиці. Порожній вимір — власний ключ:
  // умови `IS NOT NULL` немає.
  it("the latest record of every key up to p_at", () => {
    expect(unitSql(slices, RATES))
      .toBe(`CREATE OR REPLACE FUNCTION public.rates_slice_last(p_at timestamp with time zone)
RETURNS TABLE(org_id uuid, code character varying(10), owner_type text, owner_id uuid, period timestamp with time zone, rate numeric(15,4), note text)
LANGUAGE sql STABLE SECURITY INVOKER
AS $simetra$
SELECT DISTINCT ON (t.org_id, t.code, t.owner_type, t.owner_id) t.org_id, t.code, t.owner_type, t.owner_id, t.period, t.rate, t.note FROM public.rates t WHERE $1 IS NULL OR t.period OPERATOR(pg_catalog.<=) $1 ORDER BY t.org_id, t.code, t.owner_type, t.owner_id, t.period DESC
$simetra$;`)
  })

  // `DISTINCT ON ()` Postgres не приймає: порожній ключ — один запис.
  it("an empty key: the one latest record", () => {
    expect(unitSql(slices, COURSE))
      .toBe(`CREATE OR REPLACE FUNCTION public.course_slice_last(p_at timestamp with time zone)
RETURNS TABLE(period timestamp with time zone, rate numeric(15,4))
LANGUAGE sql STABLE SECURITY INVOKER
AS $simetra$
SELECT t.period, t.rate FROM public.course t WHERE $1 IS NULL OR t.period OPERATOR(pg_catalog.<=) $1 ORDER BY t.period DESC LIMIT 1
$simetra$;`)
  })

  // Підлеглий регістр: зріз бере лише активні рухи й каже, який документ
  // зробив запис.
  const byDocument = async (over: object) => {
    const files = kitchenSink()
    const path = "information-registers/Prices/Prices.meta.json"
    files.set(
      path,
      JSON.stringify({ ...JSON.parse(files.get(path)!), ...over })
    )
    const { model, diagnostics } = await compile(files)
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
    return model!
  }
  const sliceOf = (model: CompiledModel) =>
    model.sqlUnits.find((u) =>
      u.identity.startsWith("function:public.prices_slice_last(")
    )!

  it("a register written by documents: active movements, the document in the result", async () => {
    const { identity, sql } = sliceOf(await byDocument({ periodicity: "Day" }))
    expect(identity).toBe("function:public.prices_slice_last(timestamptz)")
    expect(sql).toContain("recorder_type text, recorder_id uuid")
    expect(sql).toMatch(
      /WHERE t\.active AND \(\$1 IS NULL OR t\.period OPERATOR\(pg_catalog\.<=\) \$1\) ORDER BY .*t\.period DESC\n/
    )
  })

  // Межа — той самий кортеж, що в хвоста `balance`, з іншого боку: доповнює
  // оператор, а не `NOT`.
  it("periodicity Recorder: one moment is ordered and bounded by the document", async () => {
    const model = await byDocument({ periodicity: "Recorder" })
    const { identity, sql } = sliceOf(model)
    // Ключ запису закінчує документ, а момент зберігається без обрізання
    const table = model.physical.tables.find((t) => t.name === "prices")!
    const { recordKey } = model.contracts.registers.find(
      (r) => r.movements.name === "prices"
    )!
    expect(recordKey!.slice(-3)).toEqual([
      "period",
      "recorder_type",
      "recorder_id",
    ])
    expect(table.uniques.map((u) => u.columns)).toContainEqual(recordKey)
    expect(table.checks.map((c) => c.expression).join()).not.toContain(
      "date_trunc"
    )
    expect(identity).toBe(
      "function:public.prices_slice_last(timestamptz,text,uuid,bool)"
    )
    const tuple = "ROW(t.period, t.recorder_type, t.recorder_id)"
    const bound = 'ROW($1, $2 COLLATE pg_catalog."C", $3)'
    expect(sql).toContain(
      `WHERE t.active AND ($4 IS TRUE OR (t.recorder_type OPERATOR(pg_catalog.=) $2 COLLATE pg_catalog."C" AND t.recorder_id OPERATOR(pg_catalog.=) $3) IS NOT TRUE) ` +
        `AND ($1 IS NULL OR CASE WHEN $2 IS NULL OR $3 IS NULL THEN t.period OPERATOR(pg_catalog.<=) $1 ` +
        `WHEN $4 THEN ${tuple} OPERATOR(pg_catalog.<=) ${bound} ` +
        `ELSE ${tuple} OPERATOR(pg_catalog.<) ${bound} END) ORDER BY`
    )
    expect(sql).toMatch(
      /t\.period DESC, t\.recorder_type DESC, t\.recorder_id DESC\n/
    )
  })

  it("requires the register table only", () => {
    expect(functions(slices).map((u) => [u.name, u.requires])).toEqual([
      [
        "course_slice_last",
        [{ type: "table", schema: "public", name: "course" }],
      ],
      [
        "rates_slice_last",
        [{ type: "table", schema: "public", name: "rates" }],
      ],
    ])
  })

  // Гість має `EXECUTE` лише там, де читає саму таблицю (`publicRead`).
  it("EXECUTE only to the readers of the register", () => {
    const grants = (signature: string) =>
      virtualTableUnits(slices)
        .map((u) => u.identity)
        .filter((i) => i.startsWith("grant:") && i.includes(`:${signature}:`))
        .map((i) => i.replace(`${signature}:`, ""))
        .sort()
    const users = [
      "grant:grant:simetra_command:execute",
      "grant:grant:simetra_user:execute",
      "grant:revoke:public:execute",
    ]
    expect(grants(RATES)).toEqual([
      ...users,
      "grant:revoke:simetra_anon:execute",
    ])
    expect(grants(COURSE)).toEqual([
      "grant:grant:simetra_anon:execute",
      ...users,
    ])
  })
})
