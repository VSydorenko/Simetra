/**
 * AST виразу: конструктора рухів і формул над іменами. Кожен вузол несе півінтервал [start, end) —
 * зміщення в рядку виразу, щоб діагностики вказували на точне місце.
 * Це не схема метаданих, тож тип написано вручну.
 */

/**
 * Межі токена імені всередині вузла: каскад перейменування заміняє рівно їх,
 * а межі вузла (`doc.x`, `sum(s.f)`) захопили б і синтаксис навколо.
 */
export interface Span {
  start: number
  end: number
}

export type BinaryOp =
  "+" | "-" | "*" | "/" | "=" | "!=" | "<" | "<=" | ">" | ">=" | "and" | "or"

/**
 * Форма, яку споживач розбору може дозволити. Дрібніша за `Expr["type"]`:
 * `binary` і `unary` об'єднують оператори, які споживачі розділяють. Дужки —
 * не форма.
 */
export type ExprForm =
  | "field"
  | "sum"
  | "count"
  | "name"
  | "number"
  | "string"
  | "boolean"
  | "null"
  | "arithmetic"
  | "negation"
  | "comparison"
  | "logic"

export type Expr =
  | {
      type: "field"
      base: "doc" | "row"
      name: string
      fieldSpan: Span
      start: number
      end: number
    }
  | {
      type: "sum"
      section: string
      field: string
      sectionSpan: Span
      fieldSpan: Span
      start: number
      end: number
    }
  | {
      type: "count"
      section: string
      sectionSpan: Span
      start: number
      end: number
    }
  /** Голе ім'я; що воно називає, вирішує споживач розбору. */
  | { type: "name"; name: string; nameSpan: Span; start: number; end: number }
  | { type: "number"; value: string; start: number; end: number }
  | { type: "string"; value: string; start: number; end: number }
  | { type: "boolean"; value: boolean; start: number; end: number }
  | { type: "null"; start: number; end: number }
  | {
      type: "unary"
      op: "-" | "not"
      operand: Expr
      start: number
      end: number
    }
  | {
      type: "binary"
      op: BinaryOp
      left: Expr
      right: Expr
      start: number
      end: number
    }

export type ParseResult =
  | { ok: true; expr: Expr }
  | {
      ok: false
      message: string
      offset: number
      /** `form`: the grammar reads it, the consumer of the parse does not allow it. */
      reason: "syntax" | "form"
    }
