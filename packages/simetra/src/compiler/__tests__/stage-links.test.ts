import { describe, expect, it } from "vitest"
import { compile, type CompileResult } from "simetra/compiler"
import {
  expectClean,
  SALE_FILE,
  STOCK_FILE,
  SCOPE_FUNCTIONS_FILE,
  acceptDebt,
  attribute,
  customTable,
  metaFiles,
  organization,
  project,
  salesDocument,
  scopedProject,
} from "./helpers"
import { pinnedSettingsClause } from "../sql/head-settings"

const SALE_SQL = "documents/Sale/Sale.sql"
const BLOCK = "-- @movements Stock\nSELECT 1 ORDER BY 1\n-- @end\n"

/** `withConstructor: false` прибирає рухи конструктора: залишається лише блок. */
async function build(
  options: {
    withConstructor?: boolean
    sql?: string
    sale?: Record<string, unknown>
    extra?: Record<string, unknown>
  } = {}
) {
  const { withConstructor = true, sql, sale = {}, extra = {} } = options
  const entries: Record<string, unknown> = {
    "project.meta.json": project(),
    ...salesDocument(
      {},
      { ...(withConstructor ? {} : { posting: undefined }), ...sale }
    ),
    ...extra,
  }
  if (sql !== undefined) entries[SALE_SQL] = sql
  return await compile(metaFiles(entries))
}

function codes(result: CompileResult) {
  return result.diagnostics.map((d) => [d.code, d.file, d.pointer])
}

describe("stage 5: movement sources", () => {
  it("query block satisfies register", async () => {
    const result = await build({ withConstructor: false, sql: BLOCK })
    expect(result.diagnostics).toEqual([])
    expect(result.ok).toBe(true)
  })

  it("missing source", async () => {
    expect(codes(await build({ withConstructor: false }))).toEqual([
      ["posting.source-missing", SALE_FILE, "/registerMovements/0"],
    ])
  })

  it("both sources", async () => {
    expect(codes(await build({ sql: BLOCK }))).toEqual([
      ["posting.source-ambiguous", SALE_FILE, "/registerMovements/0"],
    ])
  })

  it("two blocks for one register", async () => {
    expect(
      codes(await build({ withConstructor: false, sql: BLOCK + BLOCK }))
    ).toEqual([["posting.source-ambiguous", SALE_FILE, "/registerMovements/0"]])
  })

  it("block for undeclared register", async () => {
    const result = await build({
      withConstructor: false,
      sql: BLOCK,
      sale: { registerMovements: [] },
    })
    // Регістр досі називає документ у recorderTypes — зв'язок розірвано з обох боків.
    expect(codes(result)).toEqual([
      ["posting.recorder-movements-undeclared", STOCK_FILE, "/recorderTypes/0"],
      ["posting.register-undeclared", SALE_SQL, ""],
    ])
    expect(result.diagnostics[1]!.params).toEqual(
      expect.objectContaining({ name: "Stock", line: 1 })
    )
  })

  it("block marker is indexed", async () => {
    const result = await build({
      withConstructor: false,
      sql: `-- comment\n${BLOCK}`,
    })
    const stock = result.model!.objects.find((o) => o.name === "Stock")!
    expect(result.model!.references).toContainEqual(
      expect.objectContaining({
        role: "posting.movementsBlock",
        from: expect.objectContaining({ file: SALE_SQL, pointer: "" }),
        to: { kind: "AccumulationRegister", id: stock.id },
        line: 2,
      })
    )
  })

  it("unknown register in a marker", async () => {
    const result = await build({
      withConstructor: false,
      sql: "-- @movements Nope\nSELECT 1\n-- @end",
    })
    expect(codes(result)).toContainEqual(["reference.unresolved", SALE_SQL, ""])
  })

  it("block in a catalog sql file", async () => {
    const result = await build({ extra: { "catalogs/Item/Item.sql": BLOCK } })
    expect(codes(result)).toEqual([
      ["file.movements-block", "catalogs/Item/Item.sql", ""],
    ])
  })

  it("block in a shared sql file", async () => {
    const result = await build({ extra: { "sql/public/shared.sql": BLOCK } })
    expect(codes(result)).toEqual([
      ["file.movements-block", "sql/public/shared.sql", ""],
    ])
  })

  it("malformed markers report the line", async () => {
    const result = await build({ sql: "SELECT 1\n-- @end" })
    expect(result.diagnostics[0]).toEqual(
      expect.objectContaining({
        code: "file.movements-block",
        params: expect.objectContaining({ line: 2 }),
      })
    )
  })

  it("indented marker is a warning", async () => {
    const result = await build({
      withConstructor: false,
      sql: `${BLOCK}  -- @movements Stock\nSELECT 2\n\t-- @end\n`,
    })
    // Запит під маркером з відступом — уже не блок, а оператор файлу; SELECT
    // не є одиницею бажаного стану, тож помилкою його називає гейт SQL-одиниць.
    expect(
      result.diagnostics.map((d) => [d.code, d.severity, d.params?.line])
    ).toEqual([
      ["file.movements-marker-indented", "warning", 4],
      ["file.movements-marker-indented", "warning", 6],
      ["sql.statement-not-allowed", "error", 5],
    ])
  })

  it("CRLF line endings are accepted", async () => {
    const result = await build({
      withConstructor: false,
      sql: "-- @movements Stock\r\nSELECT 1 ORDER BY 1\r\n-- @end\r\n",
    })
    expect(result.diagnostics).toEqual([])
  })

  it("empty block", async () => {
    const result = await build({
      withConstructor: false,
      sql: "-- @movements Stock\n  \n-- @end",
    })
    expect(codes(result)).toEqual([["file.movements-block", SALE_SQL, ""]])
    expect(result.diagnostics[0]!.params).toEqual(
      expect.objectContaining({ line: 1 })
    )
  })

  it("sidecar of a broken owner is skipped", async () => {
    const result = await build({
      extra: {
        "catalogs/Broken/Broken.meta.json": "{",
        "catalogs/Broken/Broken.sql": BLOCK,
      },
    })
    expect(codes(result)).toEqual([
      ["file.invalid-json", "catalogs/Broken/Broken.meta.json", ""],
    ])
  })
})

describe("movement block marker forms", () => {
  const informationStock = {
    "information-registers/Stock/Stock.meta.json": {
      id: "00000000-0000-4000-8000-000000009001",
      kind: "InformationRegister",
      name: "Stock",
      physicalName: "stock_info",
      kindLabel: "stock_info",
      resources: [{ ...attribute("threshold", { type: "Integer" }) }],
    },
  }
  const marked = async (marker: string, extra: Record<string, unknown> = {}) =>
    await build({
      withConstructor: false,
      sql: `-- @movements ${marker}\nSELECT 1 ORDER BY 1\n-- @end`,
      extra,
    })

  it("qualified form resolves", async () => {
    const result = await marked("AccumulationRegister.Stock", informationStock)
    expect(result.diagnostics).toEqual([])
  })

  it("unqualified form is ambiguous between register kinds", async () => {
    const result = await marked("Stock", informationStock)
    expect(codes(result)).toEqual([["reference.ambiguous", SALE_SQL, ""]])
    expect(result.diagnostics[0]!.params).toEqual({
      name: "Stock",
      candidates: "AccumulationRegister.Stock, InformationRegister.Stock",
      line: 1,
    })
  })

  it("the document's declarations do not disambiguate", async () => {
    // Stock оголошено в registerMovements, але маркер від цього не міняє ціль.
    expect(codes(await marked("Stock", informationStock))[0]).toEqual([
      "reference.ambiguous",
      SALE_SQL,
      "",
    ])
  })

  it("qualified non-register kind", async () => {
    expect(codes(await marked("Catalog.Item"))).toEqual([
      ["posting.register-kind", SALE_SQL, ""],
    ])
  })

  it("marker of an independent register", async () => {
    const result = await marked("InformationRegister.Stock", informationStock)
    expect(codes(result)).toEqual([
      ["posting.register-independent", SALE_SQL, ""],
    ])
    expect(result.diagnostics[0]!.params).toEqual(
      expect.objectContaining({ name: "Stock", line: 1 })
    )
  })

  it("unknown qualified name", async () => {
    expect(codes(await marked("AccumulationRegister.Nope"))).toContainEqual([
      "reference.unresolved",
      SALE_SQL,
      "",
    ])
    expect(codes(await marked("Nonsense.Stock"))).toContainEqual([
      "reference.unresolved",
      SALE_SQL,
      "",
    ])
  })
})

describe("stage 5: movement query blocks", () => {
  const block = (query: string) => `-- @movements Stock\n${query}\n-- @end\n`
  const run = async (query: string) =>
    await build({ withConstructor: false, sql: block(query) })

  it("a non-select block is an error with the marker line", async () => {
    const result = await run("DELETE FROM stock")
    expect(codes(result)).toEqual([["posting.query-not-select", SALE_SQL, ""]])
    expect(result.diagnostics[0]!.severity).toBe("error")
    expect(result.diagnostics[0]!.params).toEqual({ line: 1 })
  })

  it("several statements are not one select", async () => {
    expect(codes(await run("SELECT 1; SELECT 2"))).toEqual([
      ["posting.query-not-select", SALE_SQL, ""],
    ])
  })

  it("data-modifying CTE and FOR UPDATE in movement block are rejected", async () => {
    // Верхній оператор — SELECT, але CTE з DML змінив би дані під час
    // читання рухів, а FOR UPDATE/FOR SHARE брав би блокування рядків.
    for (const query of [
      "WITH d AS (DELETE FROM stock RETURNING 1 AS x) SELECT x FROM d ORDER BY 1",
      "WITH i AS (INSERT INTO stock DEFAULT VALUES RETURNING 1 AS x) SELECT x FROM i ORDER BY 1",
      "WITH u AS (UPDATE stock SET qty = 0 RETURNING 1 AS x) SELECT x FROM u ORDER BY 1",
      "SELECT 1 AS x FROM stock ORDER BY 1 FOR UPDATE",
      "SELECT x FROM (SELECT 1 AS x FROM stock FOR SHARE) s ORDER BY 1",
    ]) {
      const result = await run(query)
      expect(codes(result), query).toEqual([
        ["posting.query-not-select", SALE_SQL, ""],
      ])
      expect(result.diagnostics[0]!.params, query).toEqual({
        line: 1,
        detail: expect.any(String),
      })
    }
  })

  it("WITH and UNION ALL are selects", async () => {
    const result = await run(
      "WITH a AS (SELECT 1 AS x) SELECT x FROM a UNION ALL SELECT 2 ORDER BY 1"
    )
    expect(result.diagnostics).toEqual([])
  })

  it("an unparsable block keeps the parse detail and position", async () => {
    const result = await run("SELECT 1\nFROM FROM")
    expect(codes(result)).toEqual([["posting.query-not-select", SALE_SQL, ""]])
    expect(result.diagnostics[0]!.params).toEqual({
      line: 1,
      detail: expect.stringContaining("line 3 of the file"),
    })
  })

  it("an empty block is a diagnostic, not a throw", async () => {
    const result = await build({
      withConstructor: false,
      sql: "-- @movements Stock\n-- @end\n",
    })
    expect(codes(result)).toContainEqual(["file.movements-block", SALE_SQL, ""])
  })

  it.each([
    ["empty", ""],
    ["whitespace", " \n\t\n"],
  ])("%s sql file compiles without diagnostics", async (_name, text) => {
    const result = await build({
      extra: { "sql/public/blank.sql": text },
    })
    expect(result.diagnostics).toEqual([])
  })

  it("an empty object sql file compiles", async () => {
    const result = await build({ sql: "" })
    expect(codes(result)).not.toContainEqual(["sql.parse", SALE_SQL, ""])
  })

  it("a select without ORDER BY is a warning", async () => {
    const result = await run("SELECT 1")
    expect(
      result.diagnostics.map((d) => [d.code, d.severity, d.file, d.pointer])
    ).toEqual([["posting.query-order-missing", "warning", SALE_SQL, ""]])
    expect(result.diagnostics[0]!.params).toEqual({ line: 1 })
    expect(result.ok).toBe(true)
  })
})

describe("stage 5: movement query reads no accumulation register", () => {
  const RULE = "posting.movements-reads-register"
  const SHARED = "sql/public/shared.sql"
  const block = (query: string) => `-- @movements Stock\n${query}\n-- @end\n`
  // Подання й функції застосунку — борг ратчета, не предмет цих тестів.
  const reads = async (query: string, shared?: string, extra = {}) => {
    const result = await compile(
      await acceptDebt(
        metaFiles({
          "project.meta.json": project(),
          ...salesDocument({}, { posting: undefined }),
          [SALE_SQL]: block(query),
          ...(shared === undefined ? {} : { [SHARED]: shared }),
          ...extra,
        })
      )
    )
    return result.diagnostics.filter((d) => d.code === RULE)
  }

  it.each([
    ["movements table", "SELECT qty FROM public.stock ORDER BY 1"],
    ["totals", "SELECT qty FROM public.stock_totals ORDER BY 1"],
    [
      "turnovers by month",
      "SELECT qty FROM public.stock_turnovers_month ORDER BY 1",
    ],
    ["unqualified table", "SELECT qty FROM stock ORDER BY 1"],
    [
      "inside a CTE and a union",
      "WITH a AS (SELECT 1 AS x) SELECT x FROM a UNION ALL SELECT 1 FROM stock_totals ORDER BY 1",
    ],
    [
      "virtual table function",
      "SELECT 1 FROM public.stock_balance(now(), NULL, NULL, false) ORDER BY 1",
    ],
    [
      "another generated register function",
      "SELECT public.stock_totals_recalculate() ORDER BY 1",
    ],
  ])("direct read: %s", async (_name, query) => {
    const found = await reads(query)
    expect(found.map((d) => [d.file, d.pointer, d.params?.line])).toEqual([
      [SALE_SQL, "", 1],
    ])
    expect(found[0]!.severity).toBe("error")
    expect(found[0]!.params?.register).toBe("Stock")
  })

  it("read through an application view", async () => {
    const found = await reads(
      "SELECT qty FROM public.v_stock ORDER BY 1",
      "CREATE VIEW public.v_stock AS SELECT * FROM public.stock_balance(now(), NULL, NULL, false);"
    )
    expect(found).toHaveLength(1)
  })

  it("read through two levels of SQL functions", async () => {
    const found = await reads(
      "SELECT public.outer_fn() ORDER BY 1",
      `CREATE FUNCTION public.inner_fn() RETURNS numeric LANGUAGE sql STABLE SET search_path = '' AS 'SELECT sum(qty) FROM public.stock_turnovers_month';
CREATE FUNCTION public.outer_fn() RETURNS numeric LANGUAGE sql STABLE SET search_path = '' AS 'SELECT public.inner_fn()';`
    )
    expect(found).toHaveLength(1)
  })

  it("read through a view over a function (mixed levels)", async () => {
    const found = await reads(
      "SELECT * FROM public.v_top ORDER BY 1",
      `CREATE VIEW public.v_top AS SELECT public.leaf_fn() AS x;
CREATE FUNCTION public.leaf_fn() RETURNS int LANGUAGE sql STABLE SET search_path = '' AS 'SELECT count(*)::int FROM public.stock';`
    )
    expect(found).toHaveLength(1)
  })

  const READS = "'SELECT sum(qty) FROM public.stock_totals'"
  const LEAF = `CREATE FUNCTION public.leaf_fn(i public.item) RETURNS numeric LANGUAGE sql STABLE SET search_path = '' AS ${READS};`
  // Кожен вид посилання, яким запит рухів досягає регістра через код моделі.
  it.each([
    [
      "a function called as an attribute in a view",
      "SELECT v.total FROM public.v_items v ORDER BY 1",
      `${LEAF}\nCREATE VIEW public.v_items AS SELECT i.leaf_fn AS total FROM public.item i;`,
    ],
    [
      "a function called as an attribute of a composite in a view",
      "SELECT v.total FROM public.v_items v ORDER BY 1",
      `${LEAF}\nCREATE VIEW public.v_items AS SELECT (i).leaf_fn AS total FROM public.item i;`,
    ],
    [
      "an aggregate over a function",
      "SELECT public.agg_fn(i.id) FROM public.item i ORDER BY 1",
      `CREATE FUNCTION public.step_fn(s numeric, i uuid) RETURNS numeric LANGUAGE sql STABLE SET search_path = '' AS ${READS};
CREATE AGGREGATE public.agg_fn(uuid) (SFUNC = public.step_fn, STYPE = numeric);`,
    ],
    [
      "a plpgsql body",
      "SELECT public.body_fn() ORDER BY 1",
      `CREATE FUNCTION public.body_fn() RETURNS numeric LANGUAGE plpgsql STABLE SET search_path = '' AS $$ BEGIN RETURN (SELECT sum(qty) FROM public.stock_totals); END $$;`,
    ],
    [
      "literal dynamic text in a plpgsql body",
      "SELECT public.body_fn() ORDER BY 1",
      `CREATE FUNCTION public.body_fn() RETURNS numeric LANGUAGE plpgsql STABLE SET search_path = '' AS $$ DECLARE n numeric; BEGIN EXECUTE 'SELECT sum(qty) FROM public.stock_totals' INTO n; RETURN n; END $$;`,
    ],
    [
      "a default argument",
      "SELECT public.outer_fn() ORDER BY 1",
      `CREATE FUNCTION public.inner_fn() RETURNS numeric LANGUAGE sql STABLE SET search_path = '' AS ${READS};
CREATE FUNCTION public.outer_fn(n numeric DEFAULT public.inner_fn()) RETURNS numeric LANGUAGE sql STABLE SET search_path = '' AS 'SELECT n';`,
    ],
  ])("read through %s", async (_name, query, shared) => {
    const found = await reads(query, shared)
    expect(found.map((d) => d.params?.register)).toEqual(["Stock"])
  })

  it("a view column named like a function that reads the register is refused (fail-closed)", async () => {
    const found = await reads(
      "SELECT v.leaf_fn FROM public.v_items v ORDER BY 1",
      `${LEAF}\nCREATE VIEW public.v_items AS SELECT i.leaf_fn FROM (SELECT 1 AS leaf_fn) i;`
    )
    expect(found).toHaveLength(1)
  })

  it("every overload of a called name is judged (fail-closed)", async () => {
    const found = await reads(
      "SELECT public.helper() ORDER BY 1",
      `CREATE FUNCTION public.helper() RETURNS int LANGUAGE sql STABLE SET search_path = '' AS 'SELECT 1';
CREATE FUNCTION public.helper(n int) RETURNS numeric LANGUAGE sql STABLE SET search_path = '' AS ${READS};`
    )
    expect(found).toHaveLength(1)
  })

  // Виклик поза моделлю й непрочитане тіло обхід не простежує: їх відмовляє
  // інший суддя, борг теж.
  it.each([
    [
      "a body with dynamic text",
      "SELECT public.body_fn('stock_totals') ORDER BY 1",
      `CREATE FUNCTION public.body_fn(t text) RETURNS numeric LANGUAGE plpgsql STABLE SET search_path = '' AS $$ DECLARE n numeric; BEGIN EXECUTE 'SELECT sum(qty) FROM public.' || t INTO n; RETURN n; END $$;`,
      ["sql.function-body-statement", undefined],
    ],
    [
      "a call of a function outside the model",
      "SELECT public.outside_fn() ORDER BY 1",
      "",
      ["sql.head-not-allowed", "public.outside_fn"],
    ],
    [
      "a call outside the model from a function of the model",
      "SELECT public.body_fn() ORDER BY 1",
      `CREATE FUNCTION public.body_fn() RETURNS numeric LANGUAGE sql STABLE SET search_path = '' AS 'SELECT public.outside_fn()';`,
      ["sql.function-body-statement", undefined],
    ],
  ])("refused by another judge: %s", async (_name, query, shared, expected) => {
    const result = await compile(
      await acceptDebt(
        metaFiles({
          "project.meta.json": project(),
          ...salesDocument({}, { posting: undefined }),
          [SALE_SQL]: block(query),
          [SHARED]: shared,
        })
      )
    )
    expect(
      result.diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => [d.code, d.params?.detail])
    ).toEqual([expected])
  })

  it.each([
    [
      "a column named like a function without parameters",
      "SELECT v.leaf_fn FROM public.v_items v ORDER BY 1",
      `CREATE FUNCTION public.leaf_fn() RETURNS numeric LANGUAGE sql STABLE SET search_path = '' AS ${READS};
CREATE VIEW public.v_items AS SELECT i.leaf_fn FROM (SELECT 1 AS leaf_fn) i;`,
    ],
    // Обгортка блоку виконує його з порожнім `search_path`: `i.leaf_fn` там
    // не розв'язується у функцію схеми застосунку.
    [
      "a column of the query itself named like a function",
      "SELECT i.leaf_fn FROM (SELECT 1 AS leaf_fn) i ORDER BY 1",
      LEAF,
    ],
    [
      "a function named like a view that reads the register",
      "SELECT public.same_name() ORDER BY 1",
      `CREATE FUNCTION public.same_name() RETURNS int LANGUAGE sql STABLE SET search_path = '' AS 'SELECT 1';
CREATE VIEW public.same_name AS SELECT qty FROM public.stock_totals;`,
    ],
    [
      "a view named like a function that reads the register",
      "SELECT s.n FROM public.same_name s ORDER BY 1",
      `CREATE FUNCTION public.same_name() RETURNS numeric LANGUAGE sql STABLE SET search_path = '' AS ${READS};
CREATE VIEW public.same_name AS SELECT 1 AS n;`,
    ],
  ])("clean: %s", async (_name, query, shared) => {
    expect(await reads(query, shared)).toEqual([])
  })

  it("a query without register reads is clean", async () => {
    expect(
      await reads(
        "SELECT i.id FROM public.v_items i ORDER BY 1",
        "CREATE VIEW public.v_items AS SELECT id FROM public.item;"
      )
    ).toEqual([])
    expect(await reads("SELECT 1 ORDER BY 1")).toEqual([])
  })

  it("a self-referencing helper does not loop", async () => {
    expect(
      await reads(
        "SELECT public.rec_fn(1) ORDER BY 1",
        "CREATE FUNCTION public.rec_fn(n int) RETURNS int LANGUAGE sql STABLE SET search_path = '' AS 'SELECT public.rec_fn(n)';"
      )
    ).toEqual([])
  })

  it("an information register is not an accumulation register", async () => {
    const found = await reads(
      "SELECT rate FROM public.rates ORDER BY 1",
      undefined,
      {
        "information-registers/Rates/Rates.meta.json": {
          id: "00000000-0000-4000-8000-000000000983",
          kind: "InformationRegister",
          name: "Rates",
          physicalName: "rates",
          kindLabel: "rates",
          periodicity: "NonPeriodic",
          writeMode: "Independent",
          resources: [
            attribute("rate", { type: "Numeric", precision: 15, scale: 4 }),
          ],
        },
      }
    )
    expect(found).toEqual([])
  })
})

describe("stage 5: scope set functions", () => {
  const FUNCTIONS = SCOPE_FUNCTIONS_FILE
  const create = (
    name: string,
    tail = `RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()}`,
    body = "SELECT NULL::uuid"
  ) => `CREATE FUNCTION public.${name}${tail} AS $$ ${body} $$;\n`
  const good = (name: string) => create(`${name}()`)
  // Без переліку боргу: функція множини боргом не буває (спека П2 §3),
  // тож її форму звітує саме `scope.set-function-signature`.
  const buildScoped = async (sql?: string) =>
    await compile(
      metaFiles({
        "project.meta.json": scopedProject(),
        "catalogs/Organization/Organization.meta.json": organization(),
        // Не функція множини, тож без `SECURITY DEFINER`: інакше її, доступну
        // ролям API, відмовила б перевірка викликача (платформна спека §6.7).
        [FUNCTIONS]:
          sql ??
          create("unrelated()", "RETURNS SETOF uuid LANGUAGE sql STABLE"),
      })
    )

  it("missing set functions", async () => {
    const result = await buildScoped()
    expect(codes(result)).toEqual([
      [
        "scope.set-function-missing",
        "project.meta.json",
        "/scopeKinds/0/setFunction",
      ],
      [
        "scope.set-function-missing",
        "project.meta.json",
        "/scopeKinds/1/setFunction",
      ],
    ])
    expect(result.diagnostics[0]!.severity).toBe("error")
  })

  it("set function with the right signature passes", async () => {
    const result = await buildScoped(good("org_ids") + good("user_ids"))
    expectClean(result, { allow: ["rights.scope-kind-unread"] })
  })

  it.each([
    [
      "LANGUAGE plpgsql",
      create(
        "org_ids()",
        "RETURNS SETOF uuid LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''",
        "BEGIN RETURN QUERY SELECT NULL::uuid; END"
      ),
      "language",
    ],
    [
      "without SECURITY DEFINER",
      create(
        "org_ids()",
        "RETURNS SETOF uuid LANGUAGE sql STABLE SET search_path = ''"
      ),
      "security",
    ],
    [
      "without SET search_path = ''",
      create(
        "org_ids()",
        "RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER"
      ),
      "searchPath",
    ],
  ])("set function: %s", async (_name, bad, reason) => {
    const result = await buildScoped(bad + good("user_ids"))
    expect(codes(result)).toEqual([
      [
        "scope.set-function-signature",
        "project.meta.json",
        "/scopeKinds/0/setFunction",
      ],
    ])
    expect(result.diagnostics[0]!.params?.reason).toBe(reason)
  })

  // Тіло оболонку не порушує: його судить суддя голів
  // (`docs/architecture/application-sql.md` «Голови»), без дубля
  // `scope.set-function-signature`.
  it.each([
    [
      "unqualified relation in the body",
      create("org_ids()", undefined, "SELECT m.org_id FROM org_member m"),
      "unqualified",
      "org_member",
    ],
    // Тіло стандарту SQL зв'язує некваліфіковане `org` за search_path сесії
    // під час CREATE, тож перевірка відношень рядкового тіла його не бачить.
    [
      "a BEGIN ATOMIC body",
      `CREATE FUNCTION public.org_ids() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()} BEGIN ATOMIC SELECT id FROM org; END;\n`,
      "sqlBody",
      undefined,
    ],
    [
      "a RETURN body",
      `CREATE FUNCTION public.org_ids() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()} RETURN (SELECT id FROM org LIMIT 1);\n`,
      "sqlBody",
      undefined,
    ],
  ])("set function body: %s", async (_name, bad, construct, detail) => {
    const result = await buildScoped(bad + good("user_ids"))
    expect(
      result.diagnostics.map((d) => [
        d.code,
        d.file,
        d.params?.construct,
        d.params?.detail,
      ])
    ).toEqual([["sql.head-not-allowed", FUNCTIONS, construct, detail]])
  })

  it("set function with qualified relations, a CTE and calls passes", async () => {
    const result = await compile(
      metaFiles({
        "project.meta.json": scopedProject(),
        "catalogs/Organization/Organization.meta.json": organization(),
        "custom-tables/OrgMember/OrgMember.meta.json": customTable(
          "OrgMember",
          {
            scope: "none",
          }
        ),
        [FUNCTIONS]:
          create(
            "org_ids()",
            undefined,
            "WITH mine AS (SELECT m.id FROM public.org_member m WHERE m.id = simetra.current_user_id()) SELECT id FROM mine"
          ) + good("user_ids"),
      })
    )
    expectClean(result, { allow: ["rights.scope-kind-unread"] })
  })

  it.each([
    [
      "RETURNS TABLE",
      "org_ids() RETURNS TABLE (id uuid) LANGUAGE sql STABLE",
      "table",
    ],
    [
      "OUT parameter",
      "org_ids(OUT id uuid) RETURNS SETOF uuid LANGUAGE sql STABLE",
      "OUT",
    ],
  ])("signature problem names the cause: %s", async (_name, def, word) => {
    const result = await buildScoped(
      `CREATE FUNCTION public.${def} AS $$ SELECT NULL::uuid $$;\n` +
        good("user_ids")
    )
    expect(result.diagnostics[0]!.code).toBe("scope.set-function-signature")
    expect(String(result.diagnostics[0]!.params?.problem)).toContain(word)
  })

  it.each([
    // З аргументом це вже не функція множини, а definer-функція застосунку
    // відмовлялася б ще й перевіркою викликача: оболонка без `SECURITY DEFINER`.
    [
      "arguments",
      create("org_ids(a uuid)", "RETURNS SETOF uuid LANGUAGE sql STABLE"),
    ],
    ["not setof", create("org_ids()", "RETURNS uuid LANGUAGE sql STABLE")],
    ["not uuid", create("org_ids()", "RETURNS SETOF text LANGUAGE sql STABLE")],
    [
      "volatile",
      create(
        "org_ids()",
        "RETURNS SETOF uuid LANGUAGE sql SECURITY DEFINER SET search_path = ''"
      ),
    ],
    [
      "immutable",
      create(
        "org_ids()",
        "RETURNS SETOF uuid LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = ''"
      ),
    ],
  ])("wrong signature: %s", async (_name, bad) => {
    const result = await buildScoped(bad + good("user_ids"))
    expect(codes(result)).toEqual([
      [
        "scope.set-function-signature",
        "project.meta.json",
        "/scopeKinds/0/setFunction",
      ],
    ])
    expect(result.diagnostics[0]!.severity).toBe("error")
    expect(typeof result.diagnostics[0]!.params?.problem).toBe("string")
  })
})

describe("stage 5: modules and actions", () => {
  it("modules and actions in the model", async () => {
    const result = await build({ sql: undefined })
    const model = result.model!
    expect(model.modules).toEqual([{ name: "TestApp" }])
    expect(model.objects.every((o) => o.module === "TestApp")).toBe(true)
    const sale = model.objects.find((o) => o.name === "Sale")!
    const stock = model.objects.find((o) => o.name === "Stock")!
    expect(model.actions.find((a) => a.objectId === stock.id)).toEqual({
      objectId: stock.id,
      actions: ["read"],
    })
    expect(
      model.actions.find((a) => a.objectId === sale.id)!.actions
    ).toContain("post")
    const ids = model.actions.map((a) => a.objectId)
    expect(ids).toEqual([...ids].sort())
  })

  it("orphan module file", async () => {
    const result = await build({
      extra: { "documents/Ghost/Ghost.module.ts": "export {}" },
    })
    expect(codes(result)).toEqual([
      ["file.orphan", "documents/Ghost/Ghost.module.ts", ""],
    ])
  })
})

describe("stage 5: bare current user in a policy", () => {
  const TABLE_SQL = "custom-tables/T/T.sql"
  // Дослівна політика — борг модуля прийнятої таблиці; предмет тут — форма
  // виклику, а не ратчет, тож борг фікстури прийнято.
  const policy = async (sql: string) =>
    await compile(
      await acceptDebt(
        metaFiles({
          "project.meta.json": project(),
          "custom-tables/T/T.meta.json": customTable("T", {
            columns: [
              attribute("id", { physicalName: "id", type: "UUID" }),
              attribute("ownerId", { physicalName: "owner_id", type: "UUID" }),
            ],
          }),
          [TABLE_SQL]: `-- політика\n${sql}`,
        })
      )
    )
  const WRAPPED = "(select simetra.current_user_id())"

  it("a bare simetra.current_user_id() in a policy is an error", async () => {
    const result = await policy(
      "CREATE POLICY p ON public.t USING (owner_id = simetra.current_user_id());"
    )
    expect(codes(result)).toEqual([["sql.bare-current-user", TABLE_SQL, ""]])
    expect(result.diagnostics[0]!.severity).toBe("error")
    expect(result.diagnostics[0]!.params).toEqual({
      policy: "policy:public.t.p",
      clause: "USING",
      line: 2,
    })
  })

  it("the wrapped call passes", async () => {
    const result = await policy(
      `CREATE POLICY p ON public.t USING (owner_id = ${WRAPPED}) WITH CHECK (${WRAPPED} IS NOT NULL AND owner_id = ${WRAPPED});`
    )
    expect(result.diagnostics).toEqual([])
  })

  it("WITH CHECK is checked too", async () => {
    const result = await policy(
      `CREATE POLICY p ON public.t FOR INSERT WITH CHECK (owner_id = simetra.current_user_id());`
    )
    expect(codes(result)).toEqual([["sql.bare-current-user", TABLE_SQL, ""]])
    expect(result.diagnostics[0]!.params).toMatchObject({
      clause: "WITH CHECK",
    })
  })

  it("each clause is reported once", async () => {
    const result = await policy(
      "CREATE POLICY p ON public.t USING (owner_id = simetra.current_user_id() OR simetra.current_user_id() IS NULL) WITH CHECK (owner_id = simetra.current_user_id());"
    )
    expect(result.diagnostics.map((d) => d.params?.clause)).toEqual([
      "USING",
      "WITH CHECK",
    ])
  })

  it.each([
    [
      "correlated",
      "(select simetra.current_user_id() from public.t s where s.id = id)",
    ],
    [
      "filtered",
      "(select simetra.current_user_id() where owner_id is not null)",
    ],
    ["with another target", "(select simetra.current_user_id(), 1)"],
    ["cast inside", "(select simetra.current_user_id()::uuid)"],
    ["nested call", "(select coalesce(simetra.current_user_id(), owner_id))"],
    ["limited", "(select simetra.current_user_id() limit 1)"],
    ["union", "(select simetra.current_user_id() union select owner_id)"],
    ["any sublink", "ANY (select simetra.current_user_id())"],
    ["indexed", "(select (simetra.current_user_id())[1])"],
    ["having", "(select simetra.current_user_id() having true)"],
    ["offset", "(select simetra.current_user_id() offset 1)"],
    ["with an argument", "(select simetra.current_user_id(1))"],
  ])("a %s subquery is an error", async (_name, call) => {
    const result = await policy(
      `CREATE POLICY p ON public.t USING (owner_id = ${call});`
    )
    expect(codes(result)).toEqual([["sql.bare-current-user", TABLE_SQL, ""]])
  })

  it("an aliased target is the same form (Р-980-1)", async () => {
    // Каталог друкує політику як `( SELECT f() AS f)`.
    for (const call of [
      "(select simetra.current_user_id() AS uid)",
      "( SELECT simetra.current_user_id() AS current_user_id)",
    ]) {
      const result = await policy(
        `CREATE POLICY p ON public.t USING (owner_id = ${call});`
      )
      expect(result.diagnostics, call).toEqual([])
    }
  })

  it("an EXISTS subquery is an error", async () => {
    const result = await policy(
      "CREATE POLICY p ON public.t USING (EXISTS (select simetra.current_user_id()));"
    )
    expect(codes(result)).toEqual([["sql.bare-current-user", TABLE_SQL, ""]])
  })

  it("names follow the parser: case-folded and quoted forms are the same function", async () => {
    // Postgres зводить неквотовані імена до нижнього регістру, а квотовані
    // імена в нижньому регістрі — ті самі імена: це один і той самий виклик.
    for (const call of [
      "SIMETRA.Current_User_Id()",
      '"simetra"."current_user_id"()',
    ]) {
      const result = await policy(
        `CREATE POLICY p ON public.t USING (owner_id = ${call});`
      )
      expect(codes(result), call).toEqual([
        ["sql.bare-current-user", TABLE_SQL, ""],
      ])
      const wrapped = await policy(
        `CREATE POLICY p ON public.t USING (owner_id = (select ${call}));`
      )
      expect(wrapped.diagnostics, call).toEqual([])
    }
  })

  it("a quoted name in another case is another function", async () => {
    // Чужа функція — не поточний користувач: її відмовляє дозвільний
    // перелік виразів (`docs/architecture/application-sql.md`
    // «Виклики функцій платформи»), а не правило голого виклику.
    const result = await policy(
      'CREATE POLICY p ON public.t USING (owner_id = "Simetra".current_user_id());'
    )
    expect(codes(result)).toEqual([
      ["sql.expression-call-not-allowed", TABLE_SQL, ""],
    ])
  })
})
