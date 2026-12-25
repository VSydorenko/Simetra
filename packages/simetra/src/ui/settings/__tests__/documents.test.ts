import { beforeAll, describe, expect, it } from "vitest"
import type { CardSnapshot, RowView } from "simetra/data"
import {
  catalogIndex,
  standardElementId,
  type CatalogEntry,
  type DocumentKind,
} from "simetra/model"
import {
  documentFields,
  documentItems,
  documentsQuery,
  foundDocument,
  judgeBody,
  openedDocument,
  type DocumentFields,
} from "../documents"
import {
  NOTE,
  OBJECT,
  SCHEMAS,
  documentsCatalog,
  documentsEntry,
  note,
} from "./documents.support"

/** Правила порту особистих документів без React (#1406). */

const TARGET = "00000000-0000-4000-8000-0000000000f1"
const KEY = "00000000-0000-4000-8000-000000000001"

let entry: CatalogEntry
let fields: DocumentFields

beforeAll(async () => {
  entry = documentsEntry(await documentsCatalog())
  fields = documentFields(catalogIndex([entry]))!
})

const row = (values: Record<string, unknown> = {}, facts = {}): RowView =>
  ({
    key: KEY,
    version: 7,
    versionEpoch: "e1",
    state: "synced",
    stale: false,
    staleFields: [],
    fields: {},
    values: {
      description: "First",
      documentKind: "note",
      target: TARGET,
      deletionMark: false,
      ...values,
    },
    ...facts,
  }) as RowView

describe("documentFields", () => {
  it("finds the attributes by the id of the standard element, not by the name", () => {
    const ids = ["description", "documentKind", "body"].map((logicalName) =>
      standardElementId(entry.id, { logicalName })
    )
    const renamed = {
      ...entry,
      name: "Own",
      attributes: entry.attributes.map((a) =>
        ids.includes(a.id!) ? { ...a, name: `x_${a.column}` } : a
      ),
    }
    const found = documentFields(catalogIndex([renamed]))!
    expect(found).toMatchObject({
      object: "Catalog.Own",
      kind: "x_document_kind",
      name: { name: "x_description" },
      body: { name: "x_body" },
    })
  })

  it("no object has the role: there is nothing to work with", () => {
    const { role, ...ordinary } = entry
    expect(role).toBe("personalVariants")
    expect(documentFields(catalogIndex([ordinary]))).toBeUndefined()
  })
})

describe("documentItems", () => {
  it("gives the name and the base of a row, and says the body was not seen", () => {
    expect(documentItems([row()], fields, "note", TARGET)).toEqual([
      {
        id: KEY,
        name: "First",
        base: { version: 7, versionEpoch: "e1", bodySeen: false },
      },
    ])
  })

  it.each<[string, RowView]>([
    ["of another kind", row({ documentKind: "defaultVariant" })],
    ["of another target", row({ target: KEY })],
    ["marked for deletion", row({ deletionMark: true })],
    ["hidden", { key: KEY, state: "hidden" }],
    ["removed", { key: KEY, state: "removed" }],
  ])("leaves out a row %s", (_, one) => {
    expect(documentItems([one], fields, "note", TARGET)).toEqual([])
  })
})

describe("documentsQuery", () => {
  it("asks for the latest changed first", () => {
    expect(documentsQuery(fields, "note", TARGET).orderBy).toEqual([
      { attribute: "updatedAt", direction: "desc" },
    ])
  })
})

describe("foundDocument", () => {
  const untouched = { createdAt: "t1", updatedAt: "t1" }
  const touched = { createdAt: "t1", updatedAt: "t2" }
  const body = note("sent")

  it.each<[string, Record<string, unknown>, unknown]>([
    ["the same content", { body, ...untouched }, "same"],
    ["the same content written again since", { body, ...touched }, "same"],
    [
      "an earlier body of an own attempt",
      { body: note("earlier"), ...untouched },
      { body },
    ],
    [
      "an earlier name of an own attempt",
      { body, description: "Earlier", ...untouched },
      { description: "First" },
    ],
    ["another body, written since", { body: note("x"), ...touched }, "taken"],
    [
      "another name, written since",
      { body, description: "x", ...touched },
      "taken",
    ],
    ["deleted", { body, deletionMark: true, ...touched }, "taken"],
    ["of another kind", { body, documentKind: "other", ...untouched }, "taken"],
    ["of another target", { body, target: KEY, ...untouched }, "taken"],
  ])("a row %s", (_, values, expected) => {
    expect(
      foundDocument(row(values), fields, {
        kind: "note",
        target: TARGET,
        values: { description: "First", body },
      })
    ).toEqual(expected)
  })
})

type Card = Parameters<typeof openedDocument>[0]
const retry = () => {}
const opened = (
  card: Partial<CardSnapshot>,
  writable = "ok",
  kind: DocumentKind = NOTE
) =>
  openedDocument(
    { status: "ready", fieldWritable: () => writable, ...card } as Card,
    fields,
    kind,
    SCHEMAS,
    retry
  )

describe("openedDocument", () => {
  const body = note("text")
  const base = { version: 7, versionEpoch: "e1" }

  it("hands out the body together with its base", () => {
    expect(opened({ row: row({ body }) })).toEqual({
      state: "ready",
      name: "First",
      body,
      base: { ...base, bodySeen: true },
    })
  })

  it.each<[string, unknown, string]>([
    ["a newer format", note("x", { format: 2 }), "format-unknown"],
    ["an unknown field", note("x", { color: 1 }), "damaged"],
    [
      "another kind",
      { kind: "defaultVariant", format: 1, variant: "v" },
      "damaged",
    ],
    ["a body that is not an object", [1], "damaged"],
  ])("%s is unreadable with its own reason", (_, bad, reason) => {
    expect(opened({ row: row({ body: bad }) })).toEqual({
      state: "unreadable",
      name: "First",
      reason,
      base: { ...base, bodySeen: false },
    })
  })

  // Рядок приходить зі сховища раніше за тіло, а після чужого запису тіло в
  // ньому старіше за версію.
  it.each<[string, Partial<CardSnapshot>, string, unknown]>([
    ["no row yet", { status: "loading" }, "stale-row", { state: "reading" }],
    ["no body yet", { row: row() }, "stale-field", { state: "reading" }],
    [
      "an older body",
      { row: row({ body }) },
      "stale-field",
      { state: "reading" },
    ],
    [
      "an outdated row",
      { row: row({ body }) },
      "stale-row",
      { state: "reading" },
    ],
    [
      "a hidden row",
      { row: { key: KEY, state: "hidden" } },
      "hidden",
      { state: "reading" },
    ],
    ["no such row", {}, "stale-row", { state: "absent" }],
    [
      "a removed row",
      { row: { key: KEY, state: "removed" } },
      "removed",
      { state: "absent" },
    ],
    [
      "a deleted document",
      { row: row({ body, deletionMark: true }) },
      "ok",
      { state: "absent" },
    ],
    [
      "a withdrawn access",
      { status: "purged" },
      "stale-client",
      { state: "absent" },
    ],
    [
      "a failed read",
      { status: "error", error: { code: "command.unavailable" } },
      "stale-row",
      { state: "failed", error: { code: "command.unavailable" }, retry },
    ],
    [
      "an incompatible client",
      { row: row({ body }) },
      "stale-client",
      {
        state: "failed",
        error: { code: "command.stale-client" },
        retry: undefined,
      },
    ],
  ])("%s", (_, card, writable, expected) => {
    expect(opened(card, writable)).toEqual(expected)
  })

  it("a failed repeat does not take away the document that was read", () => {
    expect(
      opened({
        row: row({ body }),
        status: "error",
        error: { code: "command.unavailable" },
      })
    ).toMatchObject({ state: "ready" })
  })

  it("a list that asks for a refresh does not hide a body that was read", () => {
    expect(opened({ row: row({ body }) }, "needs-refresh")).toMatchObject({
      state: "ready",
    })
  })
})

describe("judgeBody", () => {
  const refused = (reason: string, detail?: string) => ({
    error: {
      code: "command.invalid",
      path: "body",
      pathKind: "attribute",
      reason,
      ...(detail === undefined ? {} : { detail }),
      fate: "not_applied",
    },
  })

  // Ті самі випадки й відмови, що й у суду сервера
  // (`server/__tests__/personal-variants.test.ts`).
  it.each<[string, unknown, string, string | undefined]>([
    ["an unknown kind", note("x", { kind: "nope" }), "body-shape", "kind"],
    ["an unknown field", note("x", { color: 1 }), "body-shape", "color"],
    ["a wrong type", note("x", { text: 5 }), "body-shape", "text"],
    ["a body that is not an object", ["x"], "body-shape", undefined],
    ["a null body", null, "body-shape", undefined],
    ["an unknown format", note("x", { format: 2 }), "format-unknown", "format"],
    ["a body over the limit", note("x".repeat(70_000)), "too-large", undefined],
    [
      "a body over the limit with an unknown field: the size is judged first",
      note("x".repeat(70_000), { color: 1 }),
      "too-large",
      undefined,
    ],
  ])("%s", (_, body, reason, detail) => {
    expect(judgeBody(fields.body, body, SCHEMAS)).toStrictEqual(
      refused(reason, detail)
    )
  })

  it("gives a copy: a later change by the caller is not sent", () => {
    const body = note("before") as unknown as { text: string }
    const judged = judgeBody(fields.body, body, SCHEMAS)
    body.text = "after"
    expect(judged).toEqual({ body: note("before") })
  })

  it("the object is found", () => {
    expect(fields.object).toBe(OBJECT)
  })
})
