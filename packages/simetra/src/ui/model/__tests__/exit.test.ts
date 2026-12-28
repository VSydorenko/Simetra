import { catalogEntry } from "../../../model/runtime/__tests__/entries"
import { describe, expect, it } from "vitest"
import type { MutationStatus, RowMutation, RowView } from "simetra/data"
import type { DraftFacts } from "../draft-view"
import { draftSteps } from "./draft-steps"
import {
  atRisk,
  exitAnswer,
  type ExitAnswer,
  type ExitKind,
  type ExitRisk,
} from "../exit"

// Сторож виходу без React: очікування — літерали таблиці спеки моделі
// інтерфейсу §5.3 «Сторож виходу», а не обчислення з коду.

const KEY = "00000000-0000-4000-8000-000000000001"
const noop = () => true
const error = { code: "command.busy" } as const

const OWN = {
  none: undefined,
  queued: { id: "m1", state: "queued" },
  pending: { id: "m1", state: "pending", cancel: undefined },
  failed: { id: "m1", state: "failed", error, retry: undefined, cancel: noop },
  conflict: {
    id: "m1",
    state: "conflict",
    error,
    cancel: noop,
    overwrite: undefined,
  },
  unknown: { id: "m1", state: "unknown", error, dismiss: noop },
  refused: {
    id: "m1",
    state: "refused",
    error: { code: "command.busy" },
    dismiss: noop,
  },
  dropped: {
    id: "m1",
    state: "dropped",
    error: { code: "command.busy" },
    dismiss: noop,
  },
  succeeded: {
    id: "m1",
    state: "settled",
    result: { ok: true, key: KEY, rows: [], writtenVersions: [] },
  },
  over: { id: "m1", state: "settled", result: { ok: false, error } },
} as unknown as Record<string, MutationStatus | undefined>

const ROW = {
  none: undefined,
  pending: { id: "other", state: "pending" },
  failed: {
    id: "other",
    state: "failed",
    action: "update",
    carries: true,
    error,
    retry: undefined,
    cancel: noop,
  },
  conflict: {
    id: "other",
    state: "conflict",
    error,
    cancel: noop,
    overwrite: undefined,
  },
  unknown: { id: "other", state: "unknown", error, dismiss: noop },
} satisfies Record<string, RowMutation<"live"> | undefined>

type RowName = keyof typeof ROW

/** The row in `state`, or the plain synced row, with the mutation `name`. */
function rowWith(name: RowName, state?: "hidden" | "removed"): RowView {
  const mutation = ROW[name]
  const values = {
    key: KEY,
    version: 5,
    stale: false,
    values: { title: "server" },
    staleFields: [],
    fields: {},
  }
  return {
    ...(state === undefined ? values : { key: KEY }),
    state: state ?? mutation?.state ?? "synced",
    ...(mutation === undefined ? {} : { mutation }),
  } as unknown as RowView
}

type Edits =
  | "no edits"
  | "edits"
  | "edits sent"
  | "edits after sent"
  | "lines"
  | "lines sent"
  | "lines after sent"
  | "all lines removed"

function draftWith(edits: Edits) {
  const store = draftSteps()
  if (edits === "no edits") return store
  const base = { version: 5 }
  const lines = [{ key: KEY, values: { qty: 1 } }]
  if (edits === "all lines removed") {
    const edit = { type: "remove", rowId: KEY } as const
    store.apply({ type: "lines", section: "lines", edit, lines, base })
    return store
  }
  const inLines = edits.startsWith("lines")
  const edit = (value: string) =>
    store.apply(
      inLines
        ? {
            type: "lines",
            section: "lines",
            edit: { type: "cell", rowId: KEY, attribute: "qty", value },
            lines,
            base,
          }
        : { type: "edit", field: "title", value, base }
    )
  edit("mine")
  if (edits !== "edits" && edits !== "lines") store.apply({ type: "sent" })
  if (edits.endsWith("after sent")) edit("later")
  return store
}

function risk(
  edits: Edits,
  own: string,
  row: RowView | undefined,
  purged = false,
  carries = true
): ExitRisk {
  if (!(own in OWN)) throw new Error(`no such own mutation: ${own}`)
  const facts: DraftFacts = {
    ...{ row, purged, editable: true, own: OWN[own] },
    entry: catalogEntry(),
  }
  return atRisk({ ...facts, carries, draft: draftWith(edits).view(facts) })
}

describe("що буде втрачено", () => {
  it.each<[Edits, string, RowName, ExitRisk]>([
    ["no edits", "none", "none", "nothing"],
    // Мутація рядка без чернетки: перемонтована картка (#807).
    ["no edits", "none", "pending", "saving"],
    ["no edits", "none", "failed", "unsaved"],
    ["no edits", "none", "conflict", "unsaved"],
    ["no edits", "none", "unknown", "unsaved"],
    // Правки без спроби: запис рядка в дорозі їх не несе.
    ["edits", "none", "none", "unsaved"],
    ["edits", "none", "pending", "unsaved"],
    ["edits", "none", "failed", "unsaved"],
    ["edits sent", "none", "none", "unsaved"],
    // Власна спроба в дорозі несе правки до посланої ревізії.
    ["edits sent", "queued", "none", "saving"],
    ["edits sent", "pending", "none", "saving"],
    ["edits sent", "pending", "pending", "saving"],
    ["edits after sent", "queued", "none", "unsaved"],
    ["edits after sent", "pending", "none", "unsaved"],
    // Успіх осів, а чернетка посланих полів ще не скинула.
    ["edits sent", "succeeded", "none", "saving"],
    ["edits after sent", "succeeded", "none", "unsaved"],
    // Відмова іншої мутації рядка поруч із власною спробою в дорозі.
    ["edits sent", "pending", "failed", "unsaved"],
    ["edits sent", "failed", "none", "unsaved"],
    ["edits sent", "conflict", "none", "unsaved"],
    ["edits sent", "unknown", "none", "unsaved"],
    ["edits sent", "refused", "none", "unsaved"],
    ["edits sent", "dropped", "none", "unsaved"],
    ["no edits", "failed", "none", "unsaved"],
    ["no edits", "unknown", "none", "unsaved"],
    // Відмову знято деінде: спроби вже немає, а правки лишилися.
    ["edits sent", "over", "none", "unsaved"],
    ["no edits", "over", "none", "nothing"],
    // Змінена ТЧ — така сама правка, як поле шапки.
    ["lines", "none", "none", "unsaved"],
    ["all lines removed", "none", "none", "unsaved"],
    ["lines", "none", "pending", "unsaved"],
    ["lines sent", "queued", "none", "saving"],
    ["lines sent", "pending", "none", "saving"],
    ["lines after sent", "pending", "none", "unsaved"],
    ["lines sent", "succeeded", "none", "saving"],
    ["lines after sent", "succeeded", "none", "unsaved"],
    ["lines sent", "failed", "none", "unsaved"],
    ["lines sent", "unknown", "none", "unsaved"],
    ["lines sent", "over", "none", "unsaved"],
  ])("%s, власна %s, рядок %s — %s", (edits, own, row, expected) => {
    expect(risk(edits, own, rowWith(row))).toBe(expected)
    // На `hidden` умова та сама: чернетка жива.
    expect(risk(edits, own, rowWith(row, "hidden"))).toBe(expected)
  })

  // Відмова дії без правок нічого введеного не тримає; рядок несе ту саму спробу.
  it.each<[Edits, string, RowName | "own failed", ExitRisk]>([
    ["no edits", "failed", "own failed", "nothing"],
    ["no edits", "conflict", "none", "nothing"],
    ["no edits", "pending", "none", "saving"],
    ["no edits", "failed", "failed", "unsaved"],
    ["edits", "failed", "own failed", "unsaved"],
  ])("%s, власна без вмісту %s, рядок %s — %s", (edits, own, row, expected) => {
    const shown =
      row === "own failed"
        ? ({
            ...rowWith("failed"),
            mutation: { ...ROW.failed, id: "m1" },
          } as RowView)
        : rowWith(row)
    expect(risk(edits, own, shown, false, false)).toBe(expected)
  })

  it.each<[string, RowView | undefined, boolean]>([
    ["purged", rowWith("failed"), true],
    ["purged без рядка", undefined, true],
    ["removed", rowWith("failed", "removed"), false],
  ])("%s — втрачати нічого", (_, row, purged) => {
    expect(risk("edits after sent", "failed", row, purged)).toBe("nothing")
    expect(risk("lines after sent", "failed", row, purged)).toBe("nothing")
  })

  it("рядок ще не прочитано — рахується сама чернетка", () => {
    expect(risk("no edits", "none", undefined)).toBe("nothing")
    expect(risk("edits", "none", undefined)).toBe("unsaved")
  })
})

describe("відповідь сторожа", () => {
  it.each<[ExitRisk, ExitKind, ExitAnswer]>([
    ["nothing", "inApp", "leave"],
    ["nothing", "unload", "leave"],
    ["saving", "inApp", "wait"],
    ["saving", "unload", "ask"],
    ["unsaved", "inApp", "ask"],
    ["unsaved", "unload", "ask"],
  ])("%s × %s — %s", (what, exit, answer) => {
    expect(exitAnswer(what, exit)).toBe(answer)
  })
})
