import { beforeAll, describe, expect, it } from "vitest"
import type { RowView } from "simetra/data"
import { catalogIndex } from "simetra/model"
import type { SettingsDocumentActions } from "../actions"
import { chosenActions, chosenDocuments } from "../chosen-document-rules"
import {
  documentFields,
  type DocumentFields,
  type SettingsDocument,
} from "../documents"
import { documentsCatalog, documentsEntry } from "./documents.support"

/**
 * Який документ чинний і що робить дія, коли його тим часом змінили: правила без
 * React (#1406, #1806).
 */

const TARGET = "00000000-0000-4000-8000-0000000000f1"

let fields: DocumentFields
beforeAll(async () => {
  const entry = documentsEntry(await documentsCatalog())
  fields = documentFields(catalogIndex([entry]))!
})

const row = (id: string, updatedAt: string, values = {}) =>
  ({
    key: id,
    version: 1,
    state: "synced",
    values: {
      description: id,
      documentKind: "defaultVariant",
      target: TARGET,
      deletionMark: false,
      updatedAt,
      ...values,
    },
  }) as unknown as RowView

it.each<[string, RowView[], string[]]>([
  [
    "the one changed last, whatever its id and place",
    [
      row("b", "2031-01-01T00:00:01Z"),
      row("a", "2031-01-01T00:00:03Z"),
      row("c", "2031-01-01T00:00:02Z"),
    ],
    ["a", "c", "b"],
  ],
  [
    "of one moment the larger id",
    [row("a", "2031-01-01T00:00:01Z"), row("b", "2031-01-01T00:00:01Z")],
    ["b", "a"],
  ],
  // Той самий момент сервер пише з дробом змінної довжини, а `Date` мікросекунд
  // не має.
  [
    "a microsecond later is later",
    [
      row("b", "2031-01-01T00:00:00.1Z"),
      row("a", "2031-01-01T00:00:00.100001Z"),
    ],
    ["a", "b"],
  ],
  [
    "a deleted one, another kind and another target are left out",
    [
      row("a", "2031-01-01T00:00:01Z"),
      row("b", "2031-01-01T00:00:02Z", { deletionMark: true }),
      row("c", "2031-01-01T00:00:03Z", { documentKind: "note" }),
      row("d", "2031-01-01T00:00:04Z", { target: "x" }),
    ],
    ["a"],
  ],
])("%s", (_, rows, expected) => {
  const items = chosenDocuments(rows, fields, "defaultVariant", TARGET)
  expect(items.map(({ id }) => id)).toEqual(expected)
})

describe("a document that appeared since the person looked", () => {
  const BASE = { version: 1, bodySeen: true } as const
  const BODY = { kind: "defaultVariant", format: 1, variant: "mine" } as const
  const SEEN = { id: "theirs", base: BASE }
  const STALE = { ok: false, error: { code: "command.stale-client" } }
  const unreadable = (
    reason: "format-unknown" | "damaged"
  ): SettingsDocument<"defaultVariant"> => ({
    state: "unreadable",
    name: "",
    reason,
    base: { version: 2, bodySeen: false },
  })
  const READY: SettingsDocument<"defaultVariant"> = {
    state: "ready",
    name: "",
    body: BODY,
    base: BASE,
  }

  /** Чинний — перший; запис і зняття за побаченою базою дають конфлікт. */
  function over(
    documents: Readonly<Record<string, SettingsDocument<"defaultVariant">>>
  ) {
    const wrote: string[] = []
    const gone = new Set<string>()
    const conflict = {
      ok: false,
      error: { code: "command.conflict", fate: "not_applied" },
    } as const
    const actions: SettingsDocumentActions = {
      create: async () => {
        wrote.push("create")
        return { ok: true, base: BASE }
      },
      save: async ({ id, base }) => {
        if (base === BASE) return conflict
        wrote.push(`save ${id}`)
        return { ok: true, base }
      },
      rename: () => Promise.reject(new Error("not asked for")),
      remove: async ({ id, base }) => {
        if (base === BASE) return conflict
        wrote.push(`remove ${id}`)
        gone.add(id)
        return { ok: true, base: undefined }
      },
    }
    const choice = chosenActions({
      kind: "defaultVariant",
      target: TARGET,
      actions,
      list: async () => ({
        items: Object.keys(documents)
          .filter((id) => !gone.has(id))
          .map((id) => ({
            id,
            name: "",
            base: { version: 2, bodySeen: false },
          })),
        atEnd: true,
      }),
      open: async (id) => documents[id]!,
    })
    return { choice, wrote }
  }

  // Нова збірка записала свій формат: ні сховати його новішим документом, ні
  // зняти стара вкладка не може.
  it("of a newer format: nothing is created, nothing is taken out", async () => {
    const o = over({ theirs: unreadable("format-unknown"), older: READY })
    expect(await o.choice.set(BODY, SEEN)).toEqual(STALE)
    expect(await o.choice.set(BODY)).toEqual(STALE)
    expect(await o.choice.clear(SEEN)).toEqual(STALE)
    expect(await o.choice.clear()).toEqual(STALE)
    expect(o.wrote).toEqual([])
  })

  it("a newer format behind the one in force is not taken out either", async () => {
    const o = over({ theirs: READY, newer: unreadable("format-unknown") })
    expect(await o.choice.clear()).toEqual(STALE)
    expect(o.wrote).toEqual([])
  })

  // Побачений знімають до переліку: скидання має пережити вихід зі сторінки.
  it("a newer format beside the one the person saw: that one is gone, the newer stays", async () => {
    const o = over({ theirs: READY, newer: unreadable("format-unknown") })
    const seen = { id: "theirs", base: { version: 2, bodySeen: true } as const }
    expect(await o.choice.clear(seen)).toEqual(STALE)
    expect(o.wrote).toEqual(["remove theirs"])
  })

  it("damaged: a new document takes its place, and clearing takes it out", async () => {
    const o = over({ theirs: unreadable("damaged"), older: READY })
    expect(await o.choice.set(BODY, SEEN)).toEqual({ ok: true })
    expect(o.wrote.splice(0)).toEqual(["create"])
    expect(await o.choice.clear(SEEN)).toEqual({ ok: true })
    expect(o.wrote).toEqual(["remove older", "remove theirs"])
  })

  it.each<[string, SettingsDocument<"defaultVariant">, string]>([
    ["being read", { state: "reading" }, "command.unavailable"],
    [
      "not read",
      {
        state: "failed",
        error: { code: "command.forbidden", fate: "not_applied" },
        retry: undefined,
      },
      "command.forbidden",
    ],
  ])("%s: what it holds is not known, so it stays", async (_, opened, code) => {
    const o = over({ theirs: opened })
    expect(await o.choice.clear()).toMatchObject({ ok: false, error: { code } })
    expect(o.wrote).toEqual([])
  })
})
