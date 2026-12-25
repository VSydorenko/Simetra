import { describe, it, expect } from "vitest"
import { parseExpression, walkExpr, type Expr, type ExprForm } from "../posting"

function ok(text: string): Expr {
  const result = parseExpression(text)
  if (!result.ok) throw new Error(`${result.message} @${result.offset}`)
  return result.expr
}

describe("parseExpression", () => {
  it("parses precedence", () => {
    const expr = ok("row.qty * row.price + doc.delivery")
    expect(expr.type).toBe("binary")
    if (expr.type !== "binary") return
    expect(expr.op).toBe("+")
    expect(expr.left.type).toBe("binary")
    if (expr.left.type === "binary") expect(expr.left.op).toBe("*")
    expect(expr.right).toMatchObject({
      type: "field",
      base: "doc",
      name: "delivery",
    })
  })

  it("parses aggregates", () => {
    expect(ok("sum(goods.amount)")).toMatchObject({
      type: "sum",
      section: "goods",
      field: "amount",
    })
    expect(ok("count(goods)")).toMatchObject({
      type: "count",
      section: "goods",
    })
  })

  it("name tokens carry their own spans", () => {
    const text = "doc . counterparty + sum( goods.amount ) + count(goods)"
    const slice = (span: { start: number; end: number }) =>
      text.slice(span.start, span.end)
    const names: string[] = []
    walkExpr(ok(text), (node) => {
      if (node.type === "field") names.push(slice(node.fieldSpan))
      if (node.type === "sum") {
        names.push(slice(node.sectionSpan), slice(node.fieldSpan))
      }
      if (node.type === "count") names.push(slice(node.sectionSpan))
    })
    expect(names).toEqual(["counterparty", "goods", "amount", "goods"])
  })

  it("rejects expression in sum", () => {
    const result = parseExpression("sum(goods.qty * 2)")
    expect(result).toMatchObject({ ok: false, offset: 14 })
  })

  it("strings with doubled quotes", () => {
    expect(ok("'it''s'")).toMatchObject({ type: "string", value: "it's" })
  })

  it("keywords are case-insensitive", () => {
    const expr = ok("NOT row.active AND doc.posted")
    expect(expr).toMatchObject({ type: "binary", op: "and" })
    if (expr.type === "binary") {
      expect(expr.left).toMatchObject({ type: "unary", op: "not" })
    }
    expect(ok("TRUE")).toMatchObject({ type: "boolean", value: true })
    expect(ok("Null")).toMatchObject({ type: "null" })
  })

  it("reports offset of unexpected token", () => {
    expect(parseExpression("row.qty +")).toMatchObject({
      ok: false,
      offset: 9,
    })
  })

  it("node spans", () => {
    expect(ok("doc.date")).toMatchObject({ start: 0, end: 8 })
  })

  it("parses numbers, unary minus and parentheses", () => {
    expect(ok("12.50")).toMatchObject({ type: "number", value: "12.50" })
    expect(ok("-(row.a + 1)")).toMatchObject({ type: "unary", op: "-" })
    expect(ok("row.a <= 3 or row.b != 4")).toMatchObject({ op: "or" })
  })

  it("rejects trailing tokens, unknown bases and unterminated strings", () => {
    expect(parseExpression("row.a row.b")).toMatchObject({
      ok: false,
      offset: 6,
    })
    expect(parseExpression("foo.bar")).toMatchObject({ ok: false, offset: 0 })
    expect(parseExpression("'abc")).toMatchObject({ ok: false, offset: 0 })
    expect(parseExpression("")).toMatchObject({ ok: false, offset: 0 })
    expect(parseExpression("row.a # 2")).toMatchObject({
      ok: false,
      offset: 6,
    })
  })

  it("spans include parentheses", () => {
    expect(ok("-(row.a + 1)")).toMatchObject({ start: 0, end: 12 })
    expect(ok("(row.a) * 2")).toMatchObject({ start: 0, end: 11 })
    expect(ok("(row.a)")).toMatchObject({ start: 0, end: 7 })
  })

  it("unary spans", () => {
    expect(ok("-row.a")).toMatchObject({ type: "unary", start: 0, end: 6 })
    expect(ok("not row.a")).toMatchObject({ type: "unary", start: 0, end: 9 })
  })

  it("identifiers starting with a keyword are fields", () => {
    const expr = ok("row.order + doc.notes + row.sumTotal")
    expect(expr).toMatchObject({ type: "binary", op: "+" })
    if (expr.type !== "binary") return
    expect(expr.right).toMatchObject({ type: "field", name: "sumTotal" })
    expect(expr.left).toMatchObject({ type: "binary" })
  })

  it("rejects chained comparison", () => {
    expect(parseExpression("row.a < row.b < row.c")).toMatchObject({
      ok: false,
      offset: 14,
    })
  })

  it("is left-associative", () => {
    const expr = ok("1 - 2 - 3")
    expect(expr).toMatchObject({
      type: "binary",
      op: "-",
      right: { type: "number", value: "3" },
      left: {
        type: "binary",
        op: "-",
        left: { value: "1" },
        right: { value: "2" },
      },
    })
  })

  it("rejects malformed aggregate arguments", () => {
    expect(parseExpression("count(goods.x)")).toMatchObject({
      ok: false,
      offset: 11,
    })
    expect(parseExpression("sum(goods)")).toMatchObject({
      ok: false,
      offset: 9,
    })
  })

  it("doc and row are case-insensitive, names are not", () => {
    expect(ok("DOC.date")).toMatchObject({
      type: "field",
      base: "doc",
      name: "date",
    })
    expect(ok("Row.Qty")).toMatchObject({ base: "row", name: "Qty" })
  })
})

describe("walkExpr", () => {
  it("visits every node in order of appearance", () => {
    const seen: string[] = []
    walkExpr(ok("-row.qty * 2 + sum(goods.amount)"), (node) =>
      seen.push(node.type)
    )
    expect(seen).toEqual([
      "binary",
      "binary",
      "unary",
      "field",
      "number",
      "sum",
    ])
  })
})

describe("parseExpression with names allowed", () => {
  const forms: ReadonlySet<ExprForm> = new Set([
    "name",
    "number",
    "arithmetic",
    "negation",
  ])
  const parse = (text: string) => parseExpression(text, forms)

  it("parses bare names with arithmetic", () => {
    expect(parse("-(closing - opening) / opening * 100")).toMatchObject({
      ok: true,
      expr: { type: "binary", op: "*" },
    })
  })

  it("name carries its own span inside parentheses", () => {
    const text = "1 + ( Closing )"
    const result = parse(text)
    if (!result.ok) throw new Error(result.message)
    const spans: string[] = []
    walkExpr(result.expr, (node) => {
      if (node.type === "name") {
        spans.push(text.slice(node.nameSpan.start, node.nameSpan.end))
        expect(node.name).toBe("Closing")
      }
    })
    expect(spans).toEqual(["Closing"])
  })

  it.each([
    ["a + doc.x", 4],
    ["row.x", 0],
    ["a + sum(goods.amount)", 4],
    ["count(goods)", 0],
    ["a = b", 2],
    ["a <= 1", 2],
    ["a and b", 2],
    ["a or b", 2],
    ["not a", 0],
    ["a * 't'", 4],
    ["a + null", 4],
    ["True", 0],
    ["a + or", 4],
    ["-not", 1],
  ])("rejects %s at offset %i", (text, offset) => {
    expect(parse(text)).toMatchObject({ ok: false, offset })
  })

  it.each([
    ["a = b", "form"],
    ["row.x", "form"],
    ["a + null", "form"],
    ["a +", "syntax"],
    ["(a", "syntax"],
    ["a + 'x", "syntax"],
    ["a ? b", "syntax"],
    ["a + or", "syntax"],
  ])("says why %s is rejected: %s", (text, reason) => {
    expect(parse(text)).toMatchObject({ ok: false, reason })
  })

  it.each<[string, ExprForm, string, number]>([
    ["a number", "number", "a + 1", 4],
    ["arithmetic", "arithmetic", "a + b", 2],
    ["a negation", "negation", "-a", 0],
  ])("without its form rejects %s", (_, form, text, offset) => {
    const narrowed = new Set([...forms].filter((f) => f !== form))
    expect(parseExpression(text, narrowed)).toMatchObject({
      ok: false,
      reason: "form",
      offset,
    })
  })
})

describe("parseExpression without names", () => {
  it("rejects a bare name with its place", () => {
    expect(parseExpression("1 + closing")).toEqual({
      ok: false,
      offset: 4,
      reason: "form",
      message:
        'Unknown identifier "closing"; expected doc.<field>, row.<field>, sum(...) or count(...)',
    })
  })
})
