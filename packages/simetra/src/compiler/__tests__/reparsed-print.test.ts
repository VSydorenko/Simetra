import { loadModule, scanSync } from "@libpg-query/parser"
import { beforeAll, describe, expect, it } from "vitest"
import { reparsedPrint } from "../sql/reparsed-print"
import { LEXEME } from "../sql/lexeme"
import { loadSqlParser, type SqlParser } from "../sql/parse"

let parse: SqlParser
beforeAll(async () => {
  parse = await loadSqlParser()
  await loadModule()
})

// Пари «перший друк → сталий друк» записано з postgres:17.12; решту видів
// доводить на базі `reparsed-print.db.test.ts` у designer
const V = "character varying"
const PRINTS: [string, string, string][] = [
  [
    "varchar IN",
    `((status)::text = ANY ((ARRAY['b'::${V}, 'a'::${V}])::text[]))`,
    `((status)::text = ANY (ARRAY[('b'::${V})::text, ('a'::${V})::text]))`,
  ],
  [
    "varchar NOT IN",
    `((v)::text <> ALL ((ARRAY['b'::${V}, 'a'::${V}])::text[]))`,
    `((v)::text <> ALL (ARRAY[('b'::${V})::text, ('a'::${V})::text]))`,
  ],
  [
    "a cast chain",
    `((ARRAY['a'::text, 'b'::text])::${V}[])::text[]`,
    `ARRAY[(('a'::text)::${V})::text, (('b'::text)::${V})::text]`,
  ],
  [
    "a nested array: the cast lands on the innermost elements",
    `(ARRAY[ARRAY['a'::${V}, v], ARRAY[v, 'b'::${V}]])::text[]`,
    `ARRAY[ARRAY[('a'::${V})::text, (v)::text], ARRAY[(v)::text, ('b'::${V})::text]]`,
  ],
  [
    "an array column beside a nested array: the cast keeps its brackets",
    `(ARRAY[ARRAY['a'::${V}, v], va])::text[]`,
    "ARRAY[ARRAY[('a'::V)::text, (v)::text], (va)::text[]]".replace("V", V),
  ],
  [
    "a nested array under its own cast",
    `(ARRAY[ARRAY[v, 'c'::${V}], (ARRAY['a'::text, 'b'::text])::${V}[]])::text[]`,
    `ARRAY[ARRAY[(v)::text, ('c'::${V})::text], ARRAY[(('a'::text)::${V})::text, (('b'::text)::${V})::text]]`,
  ],
  [
    "a cast inside an element",
    `(ARRAY[f((ARRAY[v, 'x'::${V}])::text[]), 'y'::${V}])::text[]`,
    `ARRAY[(f(ARRAY[(v)::text, ('x'::${V})::text]))::text, ('y'::${V})::text]`,
  ],
  [
    "a type of several words with a modifier",
    "(ARRAY[now(), '2020-01-01'::date])::timestamp(0) with time zone[]",
    "ARRAY[(now())::timestamp(0) with time zone, ('2020-01-01'::date)::timestamp(0) with time zone]",
  ],
  [
    "a type with two modifiers over numbers of several digits",
    "(ARRAY[n, 10, 1.5])::numeric(7,2)[]",
    "ARRAY[(n)::numeric(7,2), (10)::numeric(7,2), (1.5)::numeric(7,2)]",
  ],
  [
    "an array cast that proves the elements are arrays",
    `(ARRAY[('{x}'::text)::${V}[], va])::text[]`,
    `ARRAY[(('{x}'::text)::${V}[])::text[], (va)::text[]]`,
  ],
  [
    "a CASE, which starts on its own line",
    `(ARRAY['a'::${V}, \nCASE\n    WHEN b THEN v\n    ELSE w\nEND])::text[]`,
    `ARRAY[('a'::${V})::text, (\nCASE\n    WHEN b THEN v\n    ELSE w\nEND)::text]`,
  ],
  [
    "a quoted type with a schema",
    `(ARRAY['a'::text, "b,]"])::app."My (type"[]`,
    `ARRAY[('a'::text)::app."My (type", ("b,]")::app."My (type"]`,
  ],
  [
    "labels that look like the form, and non-ASCII text before the array",
    `(("стан😀")::text = ANY ((ARRAY['it''s, ]::text[]'::${V}, '(ARRAY[''a''])::text[]'::${V}, E'a\\\\b'::${V}])::text[]))`,
    `(("стан😀")::text = ANY (ARRAY[('it''s, ]::text[]'::${V})::text, ('(ARRAY[''a''])::text[]'::${V})::text, (E'a\\\\b'::${V})::text]))`,
  ],
  [
    "beside an OR over several columns",
    `((((v)::text = ANY ((ARRAY['a'::${V}])::text[])) OR (v = w)) OR (v = d))`,
    `(((v)::text = ANY (ARRAY[('a'::${V})::text])) OR (v = w) OR (v = d))`,
  ],
]

const LONG_BODY = `CREATE FUNCTION app.f(z boolean DEFAULT (('a'::${V})::text = ANY ((ARRAY['b'::${V}, 'a'::${V}])::text[])))
 RETURNS boolean
 LANGUAGE sql
AS $function$ select (ARRAY['x'::varchar])::text[] is null ${"-- it's ( long ".repeat(200)}
$function$
`

const tree = (expression: string): string => {
  const parsed = parse(`SELECT ${expression}`)
  if (!parsed.ok) throw new Error(parsed.message)
  return JSON.stringify(parsed.statements[0]!.stmt, (key, value: unknown) =>
    key === "location" ? undefined : value
  )
}

describe("reparsedPrint", () => {
  it.each(PRINTS)("moves the cast to the elements: %s", (_, first, stable) => {
    expect(reparsedPrint(first)).toBe(stable)
    expect(tree(reparsedPrint(first))).toBe(tree(stable))
    expect(reparsedPrint(stable)).toBe(stable)
  })

  it.each([
    ["an array without a cast", "ARRAY['a'::text, 'b'::text]"],
    ["a subquery array", "(ARRAY(SELECT v FROM t))::text[]"],
    [
      "a cast to a type that is not an array",
      "(ARRAY['a'::text, b])::app.tags",
    ],
    [
      "a cast over an expression with an array",
      "(ARRAY['a'::text] || b)::text[]",
    ],
    // `va` може бути масивом: `(va)::text` замість `(va)::text[]` — інший вираз
    [
      "columns and calls whose shape the text does not show",
      "(ARRAY[va, f(v)])::text[]",
    ],
    [
      "a nested array whose elements could be arrays themselves",
      `(ARRAY[ARRAY['a'::${V}], ARRAY[va, va]])::text[]`,
    ],
    [
      "a type without brackets before a clause that has them",
      "JSON_QUERY(j, '$' PASSING (ARRAY['a'::text])::app.tags AS x RETURNING text[])",
    ],
    ["an empty array", "(ARRAY[])::text[]"],
    ["a name in quotes", `"(ARRAY[1])::text[]"`],
    ["a dollar-quoted text", "$a$ (ARRAY[1])::text[] $b$ ' $a$"],
    ["open brackets", "((ARRAY['a'::text])::text[]"],
    ["crossed brackets", "(ARRAY['a'::text, (b])::text[])"],
    ["a bracket closed by another one", "((ARRAY['a'::text])::text[] || f(x])"],
    ["a nested comment", "/* /* ' */ */ (ARRAY['a'::text])::text[]"],
  ])("leaves the text as it is: %s", (_, text) => {
    expect(reparsedPrint(text)).toBe(text)
  })

  it.each([
    [
      "OR",
      "(((a = b) OR (a = c)) OR (a = d))",
      "((a = b) OR (a = c) OR (a = d))",
    ],
    [
      "AND, several levels",
      "((((a <> b) AND (a <> c)) AND (a <> d)) AND (a <> e))",
      "((a <> b) AND (a <> c) AND (a <> d) AND (a <> e))",
    ],
  ])(
    "merges the leftmost operand of the same operator: %s",
    (_, first, stable) => {
      expect(reparsedPrint(first)).toBe(stable)
      expect(tree(first)).toBe(tree(stable))
    }
  )

  it.each([
    ["the second operand", "((a = b) OR ((a = c) OR (a = d)))"],
    ["another operator", "(((a = b) OR (a = c)) AND (a = d))"],
    ["an operator deeper in the operand", "((NOT ((a) OR (b))) OR (c))"],
    ["a label", "((a = ') OR (') OR (b))"],
    ["a subquery", "((SELECT x OR y) OR (b))"],
  ])("keeps the brackets of: %s", (_, text) => {
    expect(reparsedPrint(text)).toBe(text)
  })

  it("rewrites an argument default and not the body, whatever its length", () => {
    const out = reparsedPrint(LONG_BODY)
    expect(out).toContain(`ARRAY[('b'::${V})::text, ('a'::${V})::text]`)
    expect(out.slice(out.indexOf("$function$"))).toBe(
      LONG_BODY.slice(LONG_BODY.indexOf("$function$"))
    )
    expect(parse(out).ok).toBe(true)
    expect(tree("1")).toBe(tree("1 "))
  })

  // Доказ пропустив би чужу копію, якби правило стерло одну з цих різниць
  it.each([
    ["label", "'b'", "'c'"],
    ["operator", "= ANY", "<> ALL"],
    ["length", "::text[]", `::${V}(2)[]`],
    ["element type", `'a'::${V}`, "'a'::bpchar"],
    ["order", `'b'::${V}, 'a'::${V}`, `'a'::${V}, 'b'::${V}`],
  ])("keeps a different %s different", (_, from, to) => {
    const [, first, stable] = PRINTS[0]!
    const other = first.replace(from, to)
    expect(other).not.toBe(first)
    expect(reparsedPrint(other)).not.toBe(stable)
  })
})

describe("LEXEME", () => {
  /** Дужки, коми й `::` поза лексемами — їхні місця в байтах. */
  const marks = (text: string) =>
    [...text.matchAll(new RegExp(`${LEXEME.source}|::|\\S`, "gu"))]
      .filter((m) => /^(?:[()[\],]|::)$/.test(m[0]))
      .map((m) => [m[0], Buffer.byteLength(text.slice(0, m.index))])

  it.each([
    ...PRINTS.flatMap(([name, first, stable]) => [
      [name, first],
      [`${name}, stable`, stable],
    ]),
    ["an escaped quote", "f(E'\\'', (a))"],
    ["a unicode name", `(U&"d\\0061t(a", b)`],
    ["another dollar tag inside", "($a$ ( $b$ ) $a$, b)"],
    ["a doubled quote in a name", `("ім""я(", b)`],
  ])("sees the same brackets as the Postgres scanner: %s", (_, text) => {
    expect(marks(text)).toEqual(
      scanSync(text)
        .tokens.filter((t) => /^(?:[()[\],]|::)$/.test(t.text))
        .map((t) => [t.text, t.start])
    )
  })
})
