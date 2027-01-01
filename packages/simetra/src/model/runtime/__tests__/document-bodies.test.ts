import { describe, expect, it } from "vitest"
import { z } from "zod"
import {
  DOCUMENT_BODY_SCHEMAS,
  judgeDocumentBody,
  type DocumentBodySchemas,
} from "../document-bodies"

const good = { kind: "defaultVariant", format: 1, variant: "v1" }

describe("judgeDocumentBody", () => {
  it("accepts the production default variant", () => {
    expect(judgeDocumentBody(good)).toEqual({ ok: true })
  })

  it("registers the production kinds and the formats each is read in", () => {
    expect(Object.keys(DOCUMENT_BODY_SCHEMAS)).toEqual([
      "cardVariant",
      "defaultVariant",
      "listVariant",
      "reportVariant",
    ])
    expect(Object.keys(DOCUMENT_BODY_SCHEMAS.defaultVariant)).toEqual(["1"])
    // Збережене людиною у старому форматі читається й далі.
    expect(Object.keys(DOCUMENT_BODY_SCHEMAS.listVariant)).toEqual([
      "1",
      "2",
      "3",
    ])
    expect(Object.keys(DOCUMENT_BODY_SCHEMAS.cardVariant)).toEqual(["1", "2"])
  })

  it.each<[string, unknown, string]>([
    ["not an object", "text", ""],
    ["null", null, ""],
    ["an array", [good], ""],
    ["no kind", { format: 1, variant: "v1" }, "kind"],
    ["unknown kind", { ...good, kind: "formLayer" }, "kind"],
    ["an inherited key as kind", { ...good, kind: "constructor" }, "kind"],
    ["no format", { kind: "defaultVariant", variant: "v1" }, "format"],
    ["format as text", { ...good, format: "1" }, "format"],
    ["format zero", { ...good, format: 0 }, "format"],
    ["fractional format", { ...good, format: 1.5 }, "format"],
    ["unknown field", { ...good, extra: 1 }, "extra"],
    ["missing variant", { kind: "defaultVariant", format: 1 }, "variant"],
    ["empty variant", { ...good, variant: "" }, "variant"],
    ["variant of a wrong type", { ...good, variant: 7 }, "variant"],
  ])("refuses the shape: %s", (_name, body, detail) => {
    expect(judgeDocumentBody(body)).toEqual({
      ok: false,
      reason: "body-shape",
      detail,
    })
  })

  const columns = { kind: "listVariant", format: 1, columns: ["a#code", "b"] }
  it.each<[string, unknown, string | undefined]>([
    ["a choice of columns", columns, undefined],
    ["no column", { ...columns, columns: [] }, "columns"],
    ["a column twice", { ...columns, columns: ["b", "b"] }, "columns"],
    ["an empty id", { ...columns, columns: [""] }, "columns.0"],
    [
      "too many columns",
      { ...columns, columns: Array.from({ length: 201 }, (_, i) => `${i}`) },
      "columns",
    ],
    ["a width", { ...columns, widths: {} }, "widths"],
  ])("list variant: %s", (_name, body, detail) => {
    expect(judgeDocumentBody(body)).toEqual(
      detail === undefined
        ? { ok: true }
        : { ok: false, reason: "body-shape", detail }
    )
  })

  const second = { kind: "listVariant", format: 2 }
  it.each<[string, Record<string, unknown>, string | undefined]>([
    ["columns alone", { columns: ["a#code", "b"] }, undefined],
    ["widths alone", { widths: { "a#code": 60, b: 2000 } }, undefined],
    ["both", { columns: ["b"], widths: { gone: 120 } }, undefined],
    ["neither", {}, ""],
    ["a column twice", { columns: ["b", "b"] }, "columns"],
    ["no column", { columns: [], widths: { b: 120 } }, "columns"],
    ["no width", { columns: ["b"], widths: {} }, "widths"],
    ["too narrow", { widths: { b: 59 } }, "widths.b"],
    ["too wide", { widths: { b: 2001 } }, "widths.b"],
    ["a part of a pixel", { widths: { b: 60.5 } }, "widths.b"],
    ["a width as text", { widths: { b: "120" } }, "widths.b"],
    ["an empty id", { widths: { "": 120 } }, "widths."],
    [
      "too many widths",
      {
        widths: Object.fromEntries(
          Array.from({ length: 201 }, (_, i) => [`c${i}`, 120])
        ),
      },
      "widths",
    ],
    ["an unknown field", { columns: ["b"], sort: 1 }, "sort"],
    // Старий формат незмінний: цих полів і таких id стара збірка не писала.
    ["a look", { columns: ["b"], look: { lines: true } }, "look"],
    ["an id too long", { columns: ["a".repeat(201)] }, "columns.0"],
  ])("list variant, format 2: %s", (_name, fields, detail) => {
    expect(judgeDocumentBody({ ...second, ...fields })).toEqual(
      detail === undefined
        ? { ok: true }
        : { ok: false, reason: "body-shape", detail }
    )
  })

  // Правила вибору однієї таблиці спільні: список несе його сам, картка — за id
  // частини. Межа id — шлях на шість кроків.
  describe.each<[string, (choice: object) => object, string]>([
    [
      "list variant, format 3",
      (one) => ({ kind: "listVariant", format: 3, ...one }),
      "",
    ],
    [
      "card variant, format 2",
      (one) => ({ kind: "cardVariant", format: 2, sections: { a: one } }),
      "sections.a",
    ],
  ])("%s", (_kind, bodyOf, at) => {
    it.each<[string, Record<string, unknown>, string | undefined]>([
      ["columns alone", { columns: ["a/b#code", "b"] }, undefined],
      ["widths alone", { widths: { "a/b#code": 60 } }, undefined],
      ["a look alone", { look: { stripes: true } }, undefined],
      ["a look that is only off", { look: { pinned: false } }, undefined],
      [
        "everything",
        {
          columns: ["b"],
          widths: { b: 2000 },
          look: { stripes: true, lines: false, pinned: true, dense: false },
        },
        undefined,
      ],
      ["nothing", {}, ""],
      ["an empty look", { columns: ["b"], look: {} }, "look"],
      ["a look not as a flag", { look: { dense: 1 } }, "look.dense"],
      ["an unknown look", { look: { zebra: true } }, "look.zebra"],
      ["a column twice", { columns: ["b", "b"] }, "columns"],
      ["too narrow", { widths: { b: 59 } }, "widths.b"],
      ["a long path", { columns: ["a".repeat(541)] }, undefined],
      ["a path too long", { columns: ["a".repeat(542)] }, "columns.0"],
      [
        "a width of a long path",
        { widths: { ["a".repeat(541)]: 90 } },
        undefined,
      ],
      [
        "a width of a path too long",
        { widths: { ["a".repeat(542)]: 90 } },
        `widths.${"a".repeat(542)}`,
      ],
    ])("%s", (_name, fields, detail) => {
      expect(judgeDocumentBody(bodyOf(fields))).toEqual(
        detail === undefined
          ? { ok: true }
          : {
              ok: false,
              reason: "body-shape",
              detail: [at, detail].filter((part) => part !== "").join("."),
            }
      )
    })
  })

  it("card variant, format 2: the id of a section keeps its limit", () => {
    const id = "a".repeat(201)
    const sections = { [id]: { look: { lines: true } } }
    expect(
      judgeDocumentBody({ kind: "cardVariant", format: 2, sections })
    ).toEqual({ ok: false, reason: "body-shape", detail: `sections.${id}` })
  })

  const choice = { columns: ["b"], widths: { b: 120 } }
  it.each<[string, unknown, string | undefined]>([
    ["of several sections", { "a#lines": choice, c: choice }, undefined],
    ["a width alone", { a: { widths: { b: 120 } } }, undefined],
    // Id секції й колонки — непрозорі рядки: шлях «реквізит/реквізит» теж.
    ["opaque ids", { "x y": { columns: ["a/b"] } }, undefined],
    ["no section", {}, "sections"],
    ["a section with nothing chosen", { a: {} }, "sections.a"],
    ["an empty id", { "": choice }, "sections."],
    [
      "an id too long",
      { ["a".repeat(201)]: choice },
      `sections.${"a".repeat(201)}`,
    ],
    [
      "a width out of the limits",
      { a: { widths: { b: 59 } } },
      "sections.a.widths.b",
    ],
    ["an unknown field", { a: { ...choice, sort: 1 } }, "sections.a.sort"],
    ["a look", { a: { ...choice, look: { lines: true } } }, "sections.a.look"],
    [
      "too many sections",
      Object.fromEntries(
        Array.from({ length: 201 }, (_, i) => [`s${i}`, choice])
      ),
      "sections",
    ],
  ])("card variant: %s", (_name, sections, detail) => {
    expect(
      judgeDocumentBody({ kind: "cardVariant", format: 1, sections })
    ).toEqual(
      detail === undefined
        ? { ok: true }
        : { ok: false, reason: "body-shape", detail }
    )
  })

  it("tells an unknown format from a wrong shape", () => {
    expect(judgeDocumentBody({ ...good, format: 2, extra: 1 })).toEqual({
      ok: false,
      reason: "format-unknown",
      detail: "format",
    })
  })

  it("judges with a given registry and reports a nested path", () => {
    const registry: DocumentBodySchemas = {
      test: {
        2: z.strictObject({
          kind: z.literal("test"),
          format: z.literal(2),
          list: z.array(z.strictObject({ n: z.number() })),
        }),
      },
    }
    const body = { kind: "test", format: 2, list: [{ n: 1 }] }
    expect(judgeDocumentBody(body, registry)).toEqual({ ok: true })
    expect(
      judgeDocumentBody({ ...body, list: [{ n: 1, x: 1 }] }, registry)
    ).toEqual({ ok: false, reason: "body-shape", detail: "list.0.x" })
    expect(judgeDocumentBody(good, registry)).toEqual({
      ok: false,
      reason: "body-shape",
      detail: "kind",
    })
  })
})
