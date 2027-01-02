import { beforeAll, describe, expect, it } from "vitest"
import { loadSqlParser, type SqlParser } from "simetra/compiler"
import { sameCheck } from "../group-rules-expressions"

/**
 * Суд «та сама гарантія» для `CHECK` переліку (#1568). Тексти — форми
 * `pg_get_constraintdef` справжньої бази.
 */

let parse: SqlParser
beforeAll(async () => {
  parse = await loadSqlParser()
})

const list = (labels: readonly string[], type = "text") =>
  labels.map((l) => `'${l}'::${type}`).join(", ")

/** `col IN (…)` колонки `text`. */
const text = (labels: readonly string[], column = "a") =>
  `CHECK ((${column} = ANY (ARRAY[${list(labels)}])))`
/** Те саме колонки `varchar`: приведення колонки й усього масиву. */
const varchar = (labels: readonly string[]) =>
  `CHECK (((a)::text = ANY ((ARRAY[${list(labels, "character varying")}])::text[])))`
/** Масив міток: `col <@ ARRAY[…]`. */
const array = (labels: readonly string[], type = "text", column = "d") =>
  `CHECK ((${column} <@ ARRAY[${list(labels, type)}]))`

const AB = ["a", "b"]
const BA = ["b", "a"]

describe("sameCheck", () => {
  it.each<[string, string, string]>([
    ["a scalar list", text(BA), text(AB)],
    ["the pair type column", text(BA, "h_type"), text(AB, "h_type")],
    ["a varchar column", varchar(BA), varchar(AB)],
    ["a varchar column that became text", varchar(BA), text(AB)],
    ["an array", array(BA), array(AB)],
    [
      "a varchar array",
      array(BA, "character varying"),
      array(AB, "character varying"),
    ],
    // Подвійне приведення без довжини — те саме, що без нього
    [
      "a double cast without a length",
      "CHECK ((a = ANY (ARRAY[('b'::character varying)::text, 'a'::text])))",
      text(AB),
    ],
    ["the written IN form", "CHECK (a IN ('b', 'a'))", text(AB)],
  ])("takes the same labels in another order: %s", (_, was, now) => {
    expect(sameCheck(was, now, parse)).toBe(true)
  })

  it.each<[string, string, string]>([
    ["another label", text(["a", "c"]), text(AB)],
    ["one label more", text(AB), text(["a", "b", "c"])],
    ["one label less", text(["a", "b", "c"]), text(AB)],
    ["another column", text(BA, "x"), text(AB)],
    ["an array instead of a scalar", array(BA, "text", "a"), text(AB)],
    // `'abc'::varchar(2)` допускає `ab`, а не `abc`
    [
      "a length on a literal",
      "CHECK ((a = ANY (ARRAY[('abc'::character varying(2))::text, 'z'::text])))",
      "CHECK ((a = ANY (ARRAY['z'::text, 'abc'::text])))",
    ],
    [
      "a length on the array",
      "CHECK ((d <@ (ARRAY['b'::character varying(2), 'a'::character varying(2)])::text[]))",
      array(AB),
    ],
    [
      "a cast to another type",
      "CHECK ((a = ANY (ARRAY['b'::bpchar, 'a'::bpchar])))",
      "CHECK ((a = ANY (ARRAY['a'::bpchar, 'b'::bpchar])))",
    ],
    ["NOT VALID", `${text(BA)} NOT VALID`, text(AB)],
    ["NO INHERIT", text(BA), `${text(AB)} NO INHERIT`],
    [
      "a condition beside the list",
      "CHECK (((a = ANY (ARRAY['b'::text, 'a'::text])) OR (a IS NULL)))",
      text(AB),
    ],
    [
      "a negated list",
      "CHECK ((a <> ALL (ARRAY['b'::text, 'a'::text])))",
      "CHECK ((a <> ALL (ARRAY['a'::text, 'b'::text])))",
    ],
  ])("keeps the difference: %s", (_, was, now) => {
    expect(sameCheck(was, now, parse)).toBe(false)
    expect(sameCheck(now, was, parse)).toBe(false)
  })
})
