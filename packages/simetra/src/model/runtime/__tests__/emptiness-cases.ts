import { standardElementId } from "../../schemas/element-id"
import type { RuntimeAttribute } from "../catalog"

/**
 * Спільна таблиця порожнього значення реквізиту: unit T0 (`isAttributeEmpty`) і
 * DB-тест умови ядра (`emptyCondition`) читають ті самі випадки, тож відповідь
 * T0 і SQL одна. Лише значення, які Postgres може зберегти: без `\u0000` і
 * самотніх сурогатів. Символи названо тут літералами, а не з
 * `POSTGRES_WHITESPACE`: перелік T0 не судить сам себе.
 */
export interface EmptinessCase {
  readonly name: string
  readonly attribute: Pick<
    RuntimeAttribute,
    "id" | "type" | "array" | "pair" | "requiredOnPost" | "blankIsEmpty"
  >
  /** Логічне значення; у базі пара — дві колонки, мітка типу й id. */
  readonly value: unknown
  readonly empty: boolean
}

const declared = { id: "55555555-5555-4555-8555-555555555555" }
const string = { ...declared, type: "String" } as const
const text = { ...declared, type: "Text" } as const
const strings = { ...declared, type: "String", array: true } as const
/** Стандартний реквізит (`fileName` файлу): база судить у ньому лише `NULL`. */
const standard = {
  id: standardElementId(declared.id, { logicalName: "fileName" }),
  type: "Text",
} as const
const pair = {
  ...declared,
  type: "Ref",
  pair: {
    typeColumn: "subject_type",
    targets: [
      { object: { kind: "Catalog", name: "Project" }, label: "project" },
    ],
  },
} satisfies EmptinessCase["attribute"]
const PROJECT = "Catalog.Project"
const ID = "44444444-4444-4444-8444-444444444444"

const character = (code: number, empty: boolean): EmptinessCase => ({
  name: `U+${code.toString(16).toUpperCase().padStart(4, "0")} alone`,
  attribute: text,
  value: String.fromCodePoint(code),
  empty,
})

export const EMPTINESS_CASES: readonly EmptinessCase[] = [
  { name: "null", attribute: string, value: null, empty: true },
  { name: "an empty string", attribute: string, value: "", empty: true },
  { name: "spaces, String", attribute: string, value: "   ", empty: true },
  { name: "spaces, Text", attribute: text, value: " \n\t ", empty: true },
  { name: "a letter", attribute: string, value: "a", empty: false },
  {
    name: "a letter after spaces",
    attribute: string,
    value: "  a",
    empty: false,
  },
  {
    name: "a letter before spaces",
    attribute: string,
    value: "a  ",
    empty: false,
  },
  {
    name: "null of a standard attribute",
    attribute: standard,
    value: null,
    empty: true,
  },
  {
    name: "spaces in a standard attribute",
    attribute: standard,
    value: "  ",
    empty: false,
  },
  {
    name: "spaces in a standard attribute that posting requires",
    attribute: { ...standard, requiredOnPost: true },
    value: "  ",
    empty: true,
  },
  // Правило налаштування об'єкта: бази за ним немає, тож DB-тест його минає.
  {
    name: "spaces in a standard attribute a setting requires",
    attribute: { ...standard, blankIsEmpty: true },
    value: " \u001c",
    empty: true,
  },
  {
    name: "a letter in a standard attribute a setting requires",
    attribute: { ...standard, blankIsEmpty: true },
    value: " a",
    empty: false,
  },
  // Якір `$` не стає кінцем рядка тексту.
  {
    name: "a letter on the second line",
    attribute: text,
    value: " \na",
    empty: false,
  },
  {
    name: "a letter on the first line",
    attribute: text,
    value: "a\n ",
    empty: false,
  },
  // Є в `\s` Postgres (ICU), немає в `\s` JS.
  ...[0x1c, 0x1d, 0x1e, 0x1f, 0x85].map((code) => character(code, true)),
  // Є в обох; під libc Postgres цих не бере.
  ...[0xa0, 0x2007, 0x202f].map((code) => character(code, true)),
  // Є в обох.
  ...[
    0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003,
    0x2004, 0x2005, 0x2006, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x205f,
    0x3000,
  ].map((code) => character(code, true)),
  // Є в `\s` JS, немає в `\s` Postgres.
  character(0xfeff, false),
  // Невидимі, але не пробільні в жодному.
  ...[0x08, 0x0e, 0x1b, 0x180e, 0x200b, 0x2060].map((code) =>
    character(code, false)
  ),
  { name: "null of an array", attribute: strings, value: null, empty: true },
  { name: "an empty array", attribute: strings, value: [], empty: false },
  {
    name: "an array of a blank text",
    attribute: strings,
    value: [" "],
    empty: false,
  },
  { name: "null of a pair", attribute: pair, value: null, empty: true },
  {
    name: "a pair without its id",
    attribute: pair,
    value: { type: PROJECT, id: null },
    empty: true,
  },
  {
    name: "a pair without its type",
    attribute: pair,
    value: { type: null, id: ID },
    empty: true,
  },
  {
    name: "a full pair",
    attribute: pair,
    value: { type: PROJECT, id: ID },
    empty: false,
  },
  { name: "zero", attribute: { type: "Integer" }, value: 0, empty: false },
  {
    name: "false",
    attribute: { type: "Boolean" },
    value: false,
    empty: false,
  },
]
