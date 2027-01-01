import { parsePlPgSQLSync, scanSync } from "@libpg-query/parser"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { LEXEME } from "../sql/lexeme"
import {
  loadPlpgsqlParser,
  type PlpgsqlFunction,
  type PlpgsqlParser,
} from "../sql/plpgsql"

// Шпигун викликає справжній розбір: інші тести файлу мусять розбирати далі.
vi.mock("@libpg-query/parser", async (orig) => {
  const real = await orig<typeof import("@libpg-query/parser")>()
  return {
    ...real,
    parsePlPgSQLSync: vi.fn(real.parsePlPgSQLSync),
    scanSync: vi.fn(real.scanSync),
  }
})

let parse: PlpgsqlParser

beforeAll(async () => {
  parse = await loadPlpgsqlParser()
})

// Рядок 1 тіла — рядок відкривального `$$`, тож перший рядок `body` — другий.
const fn = (body: string, extra = "") =>
  `CREATE FUNCTION app.t() RETURNS trigger LANGUAGE plpgsql ${extra} AS $$\n${body}\n$$;`

function parsed(sql: string): PlpgsqlFunction {
  const r = parse(sql)
  if (!r.ok || r.fn === undefined) throw new Error("expected a parsed function")
  return r.fn
}

describe("loadPlpgsqlParser", () => {
  it("lists direct expressions in text order with their lines", () => {
    const r = parse(
      fn(
        `BEGIN\n  NEW.total := NEW.qty * NEW.price;\n  IF NEW.status = 'draft' THEN\n    PERFORM pg_notify('x', 'y');\n  END IF;\n  RETURN NEW;\nEND`
      )
    )
    // `RETURN NEW` приходить виразом `NEW` (обгортка не знає типу результату,
    // тож `retvarno` не ставить); перші чотири оператори — до нього.
    expect(
      r.ok &&
        r.fn?.statements
          .slice(0, 4)
          .map((s) => [
            s.type,
            s.lineno,
            s.expressions.map((e) => [e.role, e.query]),
          ])
    ).toEqual([
      ["block", 2, []],
      ["assign", 3, [["assign", "NEW.total := NEW.qty * NEW.price"]]],
      ["if", 4, [["condition", "NEW.status = 'draft'"]]],
      ["perform", 5, [["statement", "SELECT pg_notify('x', 'y')"]]],
    ])
  })

  it("marks SELECT INTO and PERFORM forms", () => {
    const f = parsed(
      fn(
        `DECLARE v int;\nBEGIN\n  SELECT 1 INTO v;\n  PERFORM 2;\n  SELECT 3;\n  RETURN NEW;\nEND`
      )
    )
    const exprs = f.statements.flatMap((s) => s.expressions)
    expect(
      exprs.map((e) => [e.query.trim().replace(/\s+/g, " "), e.into, e.perform])
    ).toEqual([
      ["SELECT 1", true, undefined],
      ["SELECT 2", undefined, true],
      ["SELECT 3", undefined, undefined],
      ["NEW", undefined, undefined],
    ])
  })

  it("walks nested statements depth first and takes ELSIF/CASE lines from their wrappers", () => {
    const f = parsed(
      fn(
        [
          "DECLARE n int := 1;",
          "BEGIN",
          "  IF n = 1 THEN",
          "    n := 2;",
          "  ELSIF n = 2 THEN",
          "    n := 3;",
          "  ELSE",
          "    n := 4;",
          "  END IF;",
          "  CASE n",
          "    WHEN 1 THEN n := 5;",
          "    WHEN 2 THEN",
          "      n := 6;",
          "  END CASE;",
          "  RETURN NEW;",
          "END",
        ].join("\n")
      )
    )
    const rows = f.statements.map((s) => [s.type, s.depth, s.lineno])
    expect(rows.slice(0, 5)).toEqual([
      ["block", 0, 3],
      ["if", 1, 4],
      ["assign", 2, 5],
      ["assign", 2, 7],
      ["assign", 2, 9],
    ])
    const ifStatement = f.statements.find((s) => s.type === "if")
    // Умова `ELSIF` — вираз оператора `if` з рядком обгортки `PLpgSQL_if_elsif`.
    expect(
      ifStatement?.expressions.map((e) => [e.role, e.query, e.lineno])
    ).toEqual([
      ["condition", "n = 1", 4],
      ["condition", "n = 2", 6],
    ])
    const caseStatement = f.statements.find((s) => s.type === "case")
    expect(caseStatement?.expressions.map((e) => e.lineno)).toEqual([
      11, 12, 13,
    ])
  })

  it("records assignment targets", () => {
    const f = parsed(
      fn(
        `DECLARE n int;\nBEGIN\n  n := 1;\n  NEW.total := 2;\n  RETURN NEW;\nEND`
      )
    )
    expect(
      f.statements.filter((s) => s.type === "assign").map((s) => s.target)
    ).toEqual([{ variable: "n" }, { variable: "new.total" }])
  })

  it("records the record variable a RETURN gives back", () => {
    const returns = (body: string) =>
      parsed(fn(`DECLARE r record;\nBEGIN\n  ${body}\nEND`))
        .statements.filter((s) => s.type === "return")
        .map((s) => [s.returns, s.expressions.map((e) => e.query)])
    expect(returns("RETURN NEW;")).toEqual([[{ variable: "new" }, ["NEW"]]])
    expect(returns("RETURN (Old);")).toEqual([[{ variable: "old" }, ["(Old)"]]])
    expect(returns("r := NEW; RETURN r;")).toEqual([[{ variable: "r" }, ["r"]]])
    expect(returns("RETURN NULL;")).toEqual([[{ null: true }, ["NULL"]]])
    expect(returns("RETURN NEW.total;")).toEqual([[undefined, ["NEW.total"]]])
  })

  it("lists names declared with ALIAS FOR, which the tree does not carry", () => {
    const f = parsed(
      fn(
        `DECLARE\n  new ALIAS FOR OLD;\n  "Row" ALIAS FOR NEW;\n  -- x alias for y\nBEGIN\n  RAISE NOTICE 'a alias for b';\n  RETURN NEW;\nEND`
      )
    )
    expect(f.aliases).toEqual(["new", "Row"])
    expect(f.variables.filter((v) => v.name === "new")).toHaveLength(1)
  })

  it("names INTO fields by the resolved variable, not by the author's text", () => {
    const f = parsed(
      fn(
        `<<b>>\nDECLARE a int; r ALIAS FOR NEW;\nBEGIN\n  SELECT 1, 2 INTO a, b.r.total;\n  SELECT 1 INTO r.total;\n  RETURN NEW;\nEND`
      )
    )
    expect(
      f.statements.filter((s) => s.type === "execsql").map((s) => s.target)
    ).toEqual([{ variable: "a, new.total" }, { variable: "new.total" }])
  })

  it("records GET DIAGNOSTICS targets", () => {
    const f = parsed(
      fn(
        `DECLARE n int;\nBEGIN\n  GET DIAGNOSTICS n = ROW_COUNT, NEW.total = ROW_COUNT;\n  RETURN NEW;\nEND`
      )
    )
    expect(
      f.statements.filter((s) => s.type === "getdiag").map((s) => s.target)
    ).toEqual([{ variable: "n, new.total" }])
  })

  it.each([
    ["EXECUTE format('select 1 from %I', 'sale');", "RETURNS trigger"],
    ["RETURN QUERY EXECUTE 'select 1';", "RETURNS SETOF int"],
    ["FOR r IN EXECUTE 'select 1' LOOP END LOOP;", "RETURNS trigger"],
    ["OPEN c FOR EXECUTE 'select 1';", "RETURNS trigger"],
  ])("finds dynamic SQL: %s", (stmt, returns) => {
    const sql = `CREATE FUNCTION app.t() ${returns} LANGUAGE plpgsql AS $$\nDECLARE r record; c refcursor; BEGIN\n  ${stmt}\nEND\n$$;`
    const f = parsed(sql)
    expect(f.dynamicSqlLines).toEqual([3])
    expect(
      f.statements
        .flatMap((s) => s.expressions)
        .filter((e) => e.role === "dynamic")
    ).toHaveLength(1)
  })

  it("reports declared types as text", () => {
    const f = parsed(
      fn(
        `DECLARE v app.sale.amount%TYPE; n int := 5;\nBEGIN\n  RETURN NEW;\nEND`
      )
    )
    const byName = new Map(f.variables.map((v) => [v.name, v]))
    expect(byName.get("v")).toMatchObject({
      kind: "var",
      lineno: 2,
      typeText: "app.sale.amount%TYPE",
    })
    expect(byName.get("n")?.typeText).toBe("int")
    expect(byName.get("new")).toMatchObject({ kind: "rec" })
    expect(byName.get("old")).toMatchObject({ kind: "rec" })
  })

  it("exposes DECLARE default expressions that read tables", () => {
    const f = parsed(
      fn(
        `DECLARE n int := (SELECT count(*) FROM app.sale);\nBEGIN\n  RETURN NEW;\nEND`
      )
    )
    const declared = f.statements.filter((s) => s.type === "declare")
    expect(
      declared.map((s) => [s.lineno, s.expressions.map((e) => e.query)])
    ).toEqual([[2, ["(SELECT count(*) FROM app.sale)"]]])
  })

  it("exposes a declared cursor query as a declare statement", () => {
    const f = parsed(
      fn(
        `DECLARE c CURSOR FOR SELECT id FROM app.sale;\nBEGIN\n  RETURN NEW;\nEND`
      )
    )
    const declared = f.statements.filter((s) => s.type === "declare")
    expect(
      declared.map((s) => [
        s.lineno,
        s.depth,
        s.expressions.map((e) => [e.role, e.query]),
      ])
    ).toEqual([[2, 0, [["statement", "SELECT id FROM app.sale"]]]])
    // `declare` стоїть після обходу дерева, тож блок лишається першим.
    expect(f.statements[0]?.type).toBe("block")
  })

  it("exposes the initializer of a record variable, which the tree drops", () => {
    // Неініціалізований запис і запис циклу за курсором ініціалізатора не
    // мають; однойменні оголошення в різних блоках — кожне своє.
    const f = parsed(
      fn(
        `DECLARE -- записи\n  r record := ROW(app.f());\n  q RECORD;\n  c CURSOR FOR SELECT 1;\n  s CONSTANT record NOT NULL DEFAULT ROW(1);\nBEGIN\n  FOR k IN c LOOP NULL; END LOOP;\n  DECLARE r record = NEW; BEGIN NULL; END;\n  RETURN NEW;\nEND`
      )
    )
    expect(
      f.statements
        .filter((s) => s.type === "declare")
        .map((s) => [
          s.lineno,
          s.target,
          s.expressions.map((e) => [e.role, e.query]),
        ])
    ).toEqual([
      [3, { variable: "r" }, [["value", "ROW(app.f())"]]],
      [5, { variable: "c" }, [["statement", "SELECT 1"]]],
      [6, { variable: "s" }, [["value", "ROW(1)"]]],
      [9, { variable: "r" }, [["value", "NEW"]]],
    ])
  })

  // `downcase_identifier` Postgres знижує лише ASCII: неквотоване `Ж`
  // лишається `Ж`, тож Unicode-зниження загубило б ініціалізатор.
  it.each([
    { name: "an unquoted non-ASCII", decl: "Ж", variable: "Ж" },
    { name: "a quoted non-ASCII", decl: '"Ж"', variable: "Ж" },
    { name: "an unquoted mixed-case", decl: "Rж", variable: "rж" },
  ])("reads the record initializer of $name name", ({ decl, variable }) => {
    const f = parsed(
      fn(
        `DECLARE ${decl} record := (SELECT public.f());\nBEGIN\n  RETURN NEW;\nEND`
      )
    )
    expect(
      f.statements
        .filter((s) => s.type === "declare")
        .map((s) => [s.target, s.expressions.map((e) => e.query)])
    ).toEqual([[{ variable }, ["(SELECT public.f())"]]])
    expect(f.unreadLines).toEqual([])
  })

  it("reports an initializer the scanner could not match as unread", () => {
    // `r.record = 1` у значенні змінної `a` — для сканера «оголошення» `.`
    // типу `record`, якому немає пари серед змінних: рядок не прочитано.
    const f = parsed(
      fn(`DECLARE r record; a bool := r.record = 1;\nBEGIN\n  RETURN NEW;\nEND`)
    )
    expect(f.unreadLines).toEqual([2])
  })

  it("does not list unnamed INTO rows as variables", () => {
    const f = parsed(
      fn(
        `DECLARE a int; b int;\nBEGIN\n  SELECT 1, 2 INTO a, b;\n  RETURN NEW;\nEND`
      )
    )
    expect(f.variables.map((v) => v.name)).not.toContain("(unnamed row)")
    expect(f.statements.find((s) => s.type === "execsql")?.target).toEqual({
      variable: "a, b",
    })
  })

  it("walks statements inside an EXCEPTION block", () => {
    // Обробник винятку — обгортка, а не оператор: його оператори мають лишитися
    // в обході, інакше запит у `EXCEPTION WHEN` ховався б від переписувача.
    const f = parsed(
      fn(
        [
          "DECLARE n int;",
          "BEGIN",
          "  n := 1;",
          "EXCEPTION WHEN unique_violation THEN",
          "  n := (SELECT 2 FROM app.t2);",
          "  RETURN NEW;",
          "END",
        ].join("\n")
      )
    )
    const handled = f.statements.find(
      (s) => s.expressions[0]?.query === "n := (SELECT 2 FROM app.t2)"
    )
    expect(handled?.type).toBe("assign")
    expect(handled?.lineno).toBe(6)
    expect(handled?.target).toEqual({ variable: "n" })
    expect(f.statements.map((s) => s.type)).toContain("return")
  })

  it("reads expressions of RAISE … USING options", () => {
    const f = parsed(
      fn(
        `BEGIN\n  RAISE EXCEPTION 'x %', 1 USING DETAIL = (SELECT count(*) FROM app.t2)::text, HINT = 'h';\nEND`
      )
    )
    const raise = f.statements.find((s) => s.type === "raise")
    expect(raise?.expressions.map((e) => [e.role, e.query])).toEqual([
      ["value", "1"],
      ["value", "(SELECT count(*) FROM app.t2)::text"],
      ["value", "'h'"],
    ])
  })

  it("records the target of integer and query FOR loops", () => {
    const f = parsed(
      fn(
        [
          "DECLARE n int := 3; r record;",
          "BEGIN",
          "  FOR i IN 1..n LOOP",
          "    PERFORM 1;",
          "  END LOOP;",
          "  FOR r IN SELECT id FROM app.t2 LOOP",
          "    PERFORM 1;",
          "  END LOOP;",
          "  RETURN NEW;",
          "END",
        ].join("\n")
      )
    )
    const integer = f.statements.find((s) => s.type === "fori")
    expect(integer?.target).toEqual({ variable: "i" })
    expect(integer?.expressions.map((e) => e.query)).toEqual(["1", "n"])
    const query = f.statements.find((s) => s.type === "fors")
    expect(query?.target).toEqual({ variable: "r" })
    expect(query?.expressions.map((e) => [e.role, e.query])).toEqual([
      ["statement", "SELECT id FROM app.t2"],
    ])
    // Тіла циклів глибші за сам цикл.
    expect(
      f.statements.filter((s) => s.type === "perform").map((s) => s.depth)
    ).toEqual([2, 2])
  })

  it("records the INTO target of a dynamic EXECUTE", () => {
    const f = parsed(
      fn(
        `DECLARE v int;\nBEGIN\n  EXECUTE 'select 1' INTO v;\n  RETURN NEW;\nEND`
      )
    )
    const dynamic = f.statements.find((s) => s.type === "dynexecute")
    expect(dynamic?.target).toEqual({ variable: "v" })
    expect(dynamic?.expressions.map((e) => [e.role, e.into])).toEqual([
      ["dynamic", true],
    ])
    expect(f.dynamicSqlLines).toEqual([4])
  })

  it("returns fn undefined for a SQL-standard body without calling the WASM parser, and keeps parsing", () => {
    // C-assert на `BEGIN ATOMIC` друкує `Aborted(…)` у stderr раніше за виняток,
    // тож перевірити треба саме відсутність виклику.
    const sql =
      "CREATE FUNCTION app.s() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END;"
    vi.mocked(parsePlPgSQLSync).mockClear()
    expect(parse(sql)).toEqual({ ok: true, fn: undefined })
    expect(parsePlPgSQLSync).not.toHaveBeenCalled()
    expect(parse(fn("BEGIN RETURN NEW; END")).ok).toBe(true)
    expect(parsePlPgSQLSync).toHaveBeenCalledTimes(1)
  })

  it("keeps the Postgres text of a syntax error", () => {
    const r = parse(fn("BEGIN selec 1; END"))
    expect(!r.ok && r.message).toContain("syntax error")
  })

  it("returns fn undefined for LANGUAGE sql", () => {
    const r = parse(
      "CREATE FUNCTION app.s() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;"
    )
    expect(r).toEqual({ ok: true, fn: undefined })
  })

  it("turns a syntax error into ok:false", () => {
    const r = parse(fn("BEGIN selec 1; END"))
    expect(r.ok).toBe(false)
  })

  it("turns a semantic error into ok:false", () => {
    // RETURN QUERY у не-SETOF функції: обгортка кидає SyntaxError із JSON.parse
    expect(parse(fn("BEGIN RETURN QUERY SELECT 1; END")).ok).toBe(false)
  })

  it("parses a body with a 2000-char literal", () => {
    expect(
      parse(fn(`BEGIN PERFORM '${"x".repeat(2000)}'; RETURN NEW; END`)).ok
    ).toBe(true)
  })

  // Сканер бібліотеки обриває відповідь на лексемі понад ~2 КБ. Псевдонім і
  // ініціалізатор запису беруться лише з лексем і їхніх зсувів у байтах.
  const afterLiteral = (literal: string) =>
    fn(
      `DECLARE\n  a text := ${literal};\n  Shadow ALIAS FOR NEW;\n  r record := ROW('ї', 1);\nBEGIN RETURN NEW; END`
    )
  it.each([
    ["1 000 characters", `'${"x".repeat(1000)}'`],
    ["10 000 characters", `'${"x".repeat(10_000)}'`],
    ["Cyrillic", `'${"ґ".repeat(10_000)}'`],
    ["doubled quotes", `'${"it''s ".repeat(2000)}'`],
    ["backslashes", `'${'\\"'.repeat(3000)}\\'`],
    ["two literals", `'${"x".repeat(9000)}' || '${"ї".repeat(9000)}'`],
    [
      "an apostrophe in a comment before it",
      `/* it's */ -- it's\n '${"x".repeat(9000)}'`,
    ],
    [
      "an apostrophe in a dollar-quoted text before it",
      `$q$it's$q$ || '${"x".repeat(9000)}'`,
    ],
    ["an escaped apostrophe before it", `E'it\\'s' || '${"x".repeat(9000)}'`],
    ["text of an alias", `'${"x".repeat(9000)}; inner ALIAS FOR new; '`],
    [
      "text of the filler",
      `'simetra_long_literal0';\n  q record := ROW(2);\n  b text := '${"x".repeat(9000)}'`,
    ],
  ])("reads what follows a long literal: %s", (_, literal) => {
    const r = parsed(afterLiteral(literal))
    expect(r.aliases).toEqual(["shadow"])
    expect(r.unreadLines).toEqual([])
    expect(
      r.statements.flatMap((s) => s.expressions.map((e) => e.query))
    ).toContain("ROW('ї', 1)")
  })

  // Замінити довгий рядок можна лише там, де сканер доводить простий рядок.
  it.each([
    ["a block comment", `/* '${"x".repeat(9000)}' */ ''`],
    ["a nested comment", `/* /* */ '${"x".repeat(9000)}' */ ''`],
    ["a dollar-quoted text", `$q$ '${"x".repeat(9000)}' $q$`],
    ["an escape string", `E'${"x".repeat(9000)}'`],
    ["a quoted name", `(SELECT 1 AS "'${"x".repeat(9000)}'")`],
    ["a continued string", `'${"x".repeat(9000)}'\n'x'`],
    // Продовження через сам `\r` вираз не бачить: його виказує лише сканер.
    ["a string continued after CR", `'${"x".repeat(9000)}'\r'x'`],
  ])("refuses a long text it cannot prove to be a literal: %s", (_, text) => {
    const scanned = vi.mocked(scanSync)
    scanned.mockClear()
    expect(parse(afterLiteral(text))).toMatchObject({
      ok: false,
      unscanned: true,
    })
    expect(scanned.mock.calls.filter(([t]) => t.length > 9000)).toEqual([])
  })

  // Перебір поділів коментаря на `--…` тривав би тут понад секунду, а на
  // довшій лінії не скінчився б.
  it("reads a dashed comment after a string at once", () => {
    const dashed = afterLiteral(`'x' ${"-".repeat(37)}\n || ''`)
    const started = performance.now()
    expect(parsed(dashed).aliases).toEqual(["shadow"])
    expect(performance.now() - started).toBeLessThan(500)
  })

  // Вираз напряму: незакритий текст Postgres відмовляє ще до сканування.
  it.each([
    ["dashes", "-"],
    ["comments", "\n-- c"],
    ["comment starts", "-- "],
    ["spaces and line breaks", " \n "],
    ["doubled quotes", "''"],
    ["continued strings", "\n'x'"],
    ["escaped quotes", "\\'"],
    ["unclosed comments", ` /* ${"c".repeat(40)}`],
    ["a dollar tag", " $a$"],
  ])("finds lexemes in linear time: %s", (_, part) => {
    for (const start of ["'x' ", "E'x"]) {
      const text = `${start}${part.repeat(20_000)}`
      const started = performance.now()
      expect([...text.matchAll(LEXEME)].length).toBeGreaterThan(0)
      expect(performance.now() - started).toBeLessThan(1000)
    }
  })

  it("finds lexemes in linear time: different unclosed dollar tags", () => {
    const text = Array.from({ length: 20_000 }, (_, i) => `$t${i}$`).join(" ")
    const started = performance.now()
    expect([...text.matchAll(LEXEME)].length).toBeGreaterThan(0)
    expect(performance.now() - started).toBeLessThan(1000)
  })

  it("reads a text whose replacement is not proven when nothing in it is long", () => {
    // Вираз бере кінець вкладеного коментаря за рядок; сканер каже, що ні.
    const nested = `/* /* */ '${"x".repeat(300)}' */ ''`
    expect(parsed(afterLiteral(nested)).aliases).toEqual(["shadow"])
  })

  // На довгій лексемі сканер виходить за межі пам'яті модуля, спільного на
  // процес: після серії збоїв він ламався б і на справних текстах.
  it("never gives the scanner a long token, so later texts read the same", () => {
    const text = (n: number) =>
      afterLiteral(`'${n}'; b text := '${"x".repeat(9000 + n)}'`)
    const short = afterLiteral("''")
    const before = parsed(short)
    const scanned = vi.mocked(scanSync)
    scanned.mockClear()
    for (let n = 0; n < 50; n++)
      expect(parsed(text(n)).aliases).toEqual(["shadow"])
    expect(scanned).toHaveBeenCalledTimes(50)
    expect(scanned.mock.calls.filter(([t]) => t.length > 9000)).toEqual([])
    // Пробіл у кінці — інший ключ кешу розбору.
    expect(parsed(`${short} `)).toEqual(before)
  })

  it("caches results by text", () => {
    const sql = fn("BEGIN RETURN NEW; END")
    expect(parse(sql)).toBe(parse(sql))
  })
})

describe("author block", () => {
  const author = (body: string) => parsed(fn(body)).author

  it("gives the first statement of the outer block", () => {
    const { firstStatement, hasExceptionBlock } = author(
      "BEGIN\n  PERFORM simetra.rights_require('read', 'k', NULL);\n  PERFORM 2;\nEND"
    )
    expect(hasExceptionBlock).toBe(false)
    expect(firstStatement?.type).toBe("perform")
    expect(firstStatement?.expressions[0]?.query).toBe(
      "SELECT simetra.rights_require('read', 'k', NULL)"
    )
    expect(firstStatement?.expressions[0]?.perform).toBe(true)
  })

  it("does not take the fictitious RETURN for a statement", () => {
    expect(author("BEGIN END").firstStatement).toBeUndefined()
    // `NULL;` парсер не зберігає: у блоці лишається лише фіктивний RETURN.
    expect(author("BEGIN NULL; END").firstStatement).toBeUndefined()
  })

  it("keeps an authored RETURN as the first statement", () => {
    // Автор закінчив блок `RETURN`: парсер фіктивного не дописує.
    expect(author("BEGIN RETURN NEW; END").firstStatement?.type).toBe("return")
    expect(author("BEGIN RETURN; PERFORM 1; END").firstStatement?.type).toBe(
      "return"
    )
    expect(
      author("BEGIN RETURN; EXCEPTION WHEN OTHERS THEN NULL; END")
        .firstStatement?.type
    ).toBe("return")
  })

  it("takes the first statement of a labelled block", () => {
    expect(author("<<b>> BEGIN PERFORM 1; END").firstStatement?.type).toBe(
      "perform"
    )
  })

  it("keeps a nested block as the first statement, not its contents", () => {
    const { firstStatement } = author("BEGIN BEGIN PERFORM 1; END; END")
    expect(firstStatement?.type).toBe("block")
    expect(firstStatement?.expressions).toEqual([])
  })

  it("flags an EXCEPTION section and still finds the author's first statement", () => {
    const { firstStatement, hasExceptionBlock } = author(
      "BEGIN PERFORM 1; EXCEPTION WHEN OTHERS THEN NULL; END"
    )
    expect(hasExceptionBlock).toBe(true)
    expect(firstStatement?.type).toBe("perform")
  })

  it("detects the EXCEPTION wrapper whatever the return type", () => {
    const r = parsed(
      "CREATE FUNCTION app.t() RETURNS void LANGUAGE plpgsql AS $$\nBEGIN PERFORM 1; EXCEPTION WHEN OTHERS THEN NULL; END\n$$;"
    ).author
    expect(r.hasExceptionBlock).toBe(true)
    expect(r.firstStatement?.type).toBe("perform")
  })

  it("does not flag a nested EXCEPTION section as the author's", () => {
    const { firstStatement, hasExceptionBlock } = author(
      "BEGIN BEGIN PERFORM 1; EXCEPTION WHEN OTHERS THEN NULL; END; END"
    )
    expect(hasExceptionBlock).toBe(false)
    expect(firstStatement?.type).toBe("block")
  })

  it("does not flag an EXCEPTION section deeper in the body", () => {
    expect(
      author(
        "BEGIN PERFORM 1; IF true THEN BEGIN NULL; EXCEPTION WHEN OTHERS THEN NULL; END; END IF; END"
      ).hasExceptionBlock
    ).toBe(false)
  })
})
