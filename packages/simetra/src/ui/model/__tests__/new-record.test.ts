import { describe, expect, it } from "vitest"
import type {
  CardSnapshot,
  Mutation,
  RereadAnswer,
  RowView,
} from "simetra/data"
import { isUnknownValue } from "simetra/data"
import { decodeRow, type CatalogEntry, type CommandError } from "simetra/model"
import {
  createFormController,
  type FormController,
  type FormStage,
} from "simetra/ui/model"
import { DataError, what } from "../../../data/errors"
import {
  catalogEntry,
  catalogEntryAttribute,
} from "../../../model/runtime/__tests__/entries"
import {
  HIDDEN,
  PURGED,
  REMOVED,
  fakeReader,
  fakeWriter,
  live,
  snapshot,
} from "./form-ports"

// Миті нового запису, яких сервер фейка сам не дає: читання, що ще триває,
// стара порожня картка, відкликаний доступ. Порти фейкові; рядок сервера й
// кількість записів судить `new-record-core.test.ts`.

const SCOPE = "00000000-0000-4000-8000-0000000000b1"
const EMPTY = snapshot(undefined, { status: "ready" })
const LOST: CommandError = { code: "command.unavailable", fate: "unknown" }

function opened(entry: CatalogEntry = catalogEntry()) {
  const reader = fakeReader()
  reader.set(EMPTY)
  const answers: ((answer: RereadAnswer) => void)[] = []
  const writer = fakeWriter()
  const keys: (string | undefined)[] = []
  /** Ключ кожного запису наявного рядка. */
  const updated: string[] = []
  const form = createFormController({
    target: { new: true, entry, scope: SCOPE },
    open: () => ({
      ...reader,
      reread: () =>
        new Promise<RereadAnswer>((resolve) => void answers.push(resolve)),
    }),
    writer: {
      update(key, values, base) {
        updated.push(key)
        return writer.update({ ...values }, base)
      },
      create(key, values): Mutation {
        keys.push(key)
        return writer.update({ ...values }, { expectedVersion: 0 })
      },
      defaults: () => ({ status: "Open" }),
    },
  })
  const states: ReturnType<FormController["getState"]>[] = []
  const release = form.subscribe(() => void states.push(form.getState()))
  /** Відповідає на останнє повторне читання над знімком `shown`. */
  const read = async (answer: RereadAnswer, shown?: CardSnapshot) => {
    if (shown !== undefined) reader.show(shown)
    answers.at(-1)!(answer)
    await Promise.resolve()
    await Promise.resolve()
  }
  return { reader, writer, form, keys, updated, states, answers, read, release }
}
type Opened = ReturnType<typeof opened>

const type = (form: FormController, field: string, value: unknown) =>
  expect(form.getState().change([{ field, value }])).toEqual(["ok"])

/** Запис створено, рядка ще не прочитано. */
async function created(version: number | undefined = 1): Promise<Opened> {
  const o = opened()
  type(o.form, "title", "sent")
  o.form.save()
  await o.writer.attempts[0]!.succeed(version)
  expect(o.form.getState()).toMatchObject({
    stage: "checking",
    state: "idle",
    key: expect.any(String),
    values: { title: "sent", org: SCOPE },
    canSave: false,
  })
  return o
}
/** Наслідок спроби невідомий, рядка ще не прочитано. */
async function lost(): Promise<Opened> {
  const o = opened()
  type(o.form, "title", "sent")
  o.form.save()
  await o.writer.attempts[0]!.refuse("unknown", LOST)
  expect(o.form.getState()).toMatchObject({ stage: "checking", key: undefined })
  return o
}

/*
 * Наслідок × чернетка змінилась × що сказало читання. Запис без випадку не
 * компілюється: пропущена клітинка — невирішена доля введеного.
 */
type Outcome = "ok" | "unknown"
type Edited = "та сама" | "змінена"
type Read = "рядок" | "немає" | "не прочитано"
interface Cell {
  readonly stage: FormStage
  readonly state: string
  readonly title: unknown
  readonly canSave: boolean
  readonly risk: string
}
const TABLE: Record<Outcome, Record<Edited, Record<Read, Cell>>> = {
  ok: {
    "та сама": {
      рядок: {
        stage: "existing",
        state: "idle",
        title: "server",
        canSave: false,
        risk: "nothing",
      },
      немає: {
        stage: "final",
        state: "idle",
        title: undefined,
        canSave: false,
        risk: "nothing",
      },
      "не прочитано": {
        stage: "checking",
        state: "idle",
        title: "sent",
        canSave: false,
        risk: "nothing",
      },
    },
    змінена: {
      рядок: {
        stage: "existing",
        state: "idle",
        title: "later",
        canSave: true,
        risk: "unsaved",
      },
      немає: {
        stage: "final",
        state: "idle",
        title: "later",
        canSave: false,
        risk: "unsaved",
      },
      "не прочитано": {
        stage: "checking",
        state: "idle",
        title: "later",
        canSave: false,
        risk: "unsaved",
      },
    },
  },
  unknown: {
    "та сама": {
      рядок: {
        stage: "existing",
        state: "idle",
        title: "server",
        canSave: false,
        risk: "nothing",
      },
      немає: {
        stage: "new",
        state: "failed",
        title: "sent",
        canSave: true,
        risk: "unsaved",
      },
      "не прочитано": {
        stage: "checking",
        state: "unknown",
        title: "sent",
        canSave: false,
        risk: "unsaved",
      },
    },
    змінена: {
      рядок: {
        stage: "existing",
        state: "conflict",
        title: "later",
        canSave: false,
        risk: "unsaved",
      },
      немає: {
        stage: "new",
        state: "failed",
        title: "later",
        canSave: true,
        risk: "unsaved",
      },
      "не прочитано": {
        stage: "checking",
        state: "unknown",
        title: "later",
        canSave: false,
        risk: "unsaved",
      },
    },
  },
}
const CELLS = Object.entries(TABLE).flatMap(([outcome, edits]) =>
  Object.entries(edits).flatMap(([edited, reads]) =>
    Object.entries(reads).map(
      ([read, cell]) => [outcome, edited, read, cell] as const
    )
  )
)

describe("наслідок першої спроби", () => {
  it.each(CELLS)(
    "%s, чернетка %s, рядок: %s",
    async (outcome, edited, read, cell) => {
      const o = opened()
      type(o.form, "title", "sent")
      o.form.save()
      if (edited === "змінена") type(o.form, "title", "later")
      if (outcome === "ok") await o.writer.attempts[0]!.succeed(1)
      else await o.writer.attempts[0]!.refuse("unknown", LOST)
      expect(o.answers).toHaveLength(1)
      if (read === "не прочитано") await o.read("not-read")
      else await o.read("read", read === "рядок" ? snapshot(live(1)) : EMPTY)
      const { stage, state, values, canSave, reread } = o.form.getState()
      expect({
        stage,
        state,
        title: values.title,
        canSave,
        risk: o.form.atRisk(),
      }).toEqual(cell)
      expect(reread !== undefined).toBe(read === "не прочитано")
      // Жодного запису, якого людина не просила.
      expect(o.writer.attempts).toHaveLength(1)
    }
  )
})

describe("запис створено, рядка ще не прочитано", () => {
  it.each([
    ["порожня", EMPTY],
    ["removed", snapshot(REMOVED)],
  ])("стара %s картка введеного не стирає", async (_, old) => {
    const o = await created()
    type(o.form, "notes", "typed")
    o.reader.show(old)
    expect(o.form.getState()).toMatchObject({
      stage: "checking",
      values: { title: "sent", notes: "typed" },
    })
    await o.read("read", snapshot(live(1)))
    expect(o.form.getState()).toMatchObject({
      stage: "existing",
      values: { notes: "typed" },
      base: { version: 1 },
    })
  })

  it("доступ відкликано до першого «прочитано»: у тому самому сповіщенні значень немає", async () => {
    const o = await created()
    type(o.form, "notes", "typed")
    const before = o.states.length
    o.reader.show(PURGED)
    const after = o.states.slice(before)
    expect(after).toHaveLength(1)
    expect(after[0]).toMatchObject({
      state: "purged",
      values: {},
      edited: new Set(),
      canSave: false,
    })
    expect(o.form.atRisk()).toBe("nothing")
  })

  it("hidden ховає значення одразу й нічого не стирає; форма не кінцева", async () => {
    const o = await created()
    type(o.form, "notes", "typed")
    o.reader.show(snapshot(HIDDEN))
    expect(o.form.getState()).toMatchObject({ state: "hidden", values: {} })
    expect(o.form.getState().change([{ field: "notes", value: "x" }])).toEqual([
      "hidden",
    ])
    await o.read("read")
    expect(o.form.getState()).toMatchObject({ stage: "existing", values: {} })
    o.reader.show(snapshot(live(1)))
    expect(o.form.getState().values).toMatchObject({ notes: "typed" })
  })

  it("чужа зміна до «прочитано»: база — власний запис, тож форма попереджає", async () => {
    const o = await created(1)
    type(o.form, "notes", "typed")
    await o.read("read", snapshot(live(2)))
    expect(o.form.getState()).toMatchObject({
      base: { version: 1 },
      storeAhead: true,
    })
    o.form.save()
    expect(o.writer.attempts[1]!.base).toEqual({ expectedVersion: 1 })
  })

  it("версії запису не дано, а правки є: конфлікт, базу ставить лише людина", async () => {
    const o = opened()
    type(o.form, "title", "sent")
    o.form.save()
    await o.writer.attempts[0]!.succeed()
    type(o.form, "notes", "typed")
    await o.read("read", snapshot(live(3)))
    expect(o.form.getState()).toMatchObject({
      state: "conflict",
      serverRead: true,
      canSave: false,
      base: undefined,
      edited: new Set(["notes"]),
    })
    // Чергова правка бази не дає.
    type(o.form, "title", "more")
    expect(o.form.getState()).toMatchObject({
      state: "conflict",
      base: undefined,
    })
    expect(o.form.getState().transfer?.()).toBe(true)
    expect(o.form.getState()).toMatchObject({
      state: "idle",
      base: { version: 3 },
      canSave: true,
    })
    expect(o.writer.attempts).toHaveLength(1)
  })

  it("«Взяти серверне» знімає розбіжність разом із правками", async () => {
    const o = opened()
    o.form.save()
    await o.writer.attempts[0]!.succeed()
    type(o.form, "notes", "typed")
    await o.read("read", snapshot(live(3)))
    expect(o.form.getState().cancel?.()).toBe(true)
    expect(o.form.getState()).toMatchObject({
      state: "idle",
      edited: new Set(),
    })
  })

  it("поле, яке пише лише create, після відправлення не приймається", async () => {
    const entry = catalogEntry()
    const o = opened({
      ...entry,
      attributes: entry.attributes.map((a) =>
        a.name === "title" ? { ...a, update: false } : a
      ),
    })
    type(o.form, "title", "sent")
    const seen = o.form.getState()
    o.form.save()
    for (const state of [seen, o.form.getState()])
      expect(state.change([{ field: "title", value: "x" }])).toEqual(["fixed"])
    await o.writer.attempts[0]!.refuse("failed", BUSY)
    type(o.form, "title", "again")
  })

  it("введення зі старого стану форма приймає й після читання", async () => {
    const o = await created()
    const seen = o.form.getState()
    await o.read("read", snapshot(live(1)))
    expect(seen.change([{ field: "notes", value: "late" }])).toEqual(["ok"])
    expect(o.form.getState()).toMatchObject({
      base: { version: 1 },
      values: { notes: "late" },
    })
  })
})

describe("наслідок невідомий", () => {
  it("рядок знайдено: відмову з журналу знято після того, як форма взяла рядок, одним сповіщенням", async () => {
    const o = await lost()
    const before = o.states.length
    o.reader.set(snapshot(live(1)))
    await o.read("read")
    expect(o.states.slice(before)).toHaveLength(1)
    expect(o.writer.attempts[0]!.acted).toEqual(["dismiss"])
  })

  it("рядок схований: чия це версія, ще не видно — форма чекає, введене ціле", async () => {
    const o = await lost()
    await o.read("read", snapshot(HIDDEN))
    expect(o.form.getState()).toMatchObject({
      stage: "checking",
      state: "hidden",
      values: {},
      canSave: false,
    })
    // Відсутністю рядка це не є, але спитати ще раз людина може.
    expect(o.form.getState().reread).toBeDefined()
    // Правок після спроби немає, а вихід усе одно питає: запис міг створитись.
    expect(o.form.getState().unsent || o.form.atRisk() === "unsaved").toBe(true)
    o.reader.show(EMPTY)
    expect(o.form.getState()).toMatchObject({
      stage: "new",
      values: { title: "sent" },
    })
  })

  it("друга спроба з іншою відмовою: рядка немає — показано її проблему", async () => {
    const o = await lost()
    await o.read("read", EMPTY)
    type(o.form, "title", "second")
    expect(o.form.save()).toBe(true)
    expect(o.keys[1]).toBe(o.keys[0])
    // Невідому заступає сама спроба: дій її форма не кличе.
    expect(o.writer.attempts[0]!.acted).toEqual([])
    const problem: CommandError = {
      code: "command.invalid",
      path: "title",
      pathKind: "attribute",
      fate: "not_applied",
    }
    await o.writer.attempts[1]!.refuse("failed", problem)
    expect(o.form.getState()).toMatchObject({
      stage: "checking",
      canSave: false,
    })
    await o.read("read", EMPTY)
    expect(o.form.getState()).toMatchObject({
      stage: "new",
      state: "failed",
      error: problem,
      fieldErrors: { title: problem },
      values: { title: "second" },
      canSave: true,
    })
  })

  it("знайдений рядок після двох спроб: у правках кожна різниця, також початкове значення", async () => {
    const o = await lost()
    await o.read("read", EMPTY)
    o.form.save()
    await o.writer.attempts[1]!.refuse("unknown", LOST)
    await o.read(
      "read",
      snapshot(live(4, { title: "theirs", status: "Closed", org: SCOPE }))
    )
    expect(o.form.getState()).toMatchObject({
      state: "conflict",
      edited: new Set(["title", "status"]),
      values: { title: "sent", status: "Open" },
    })
  })

  it("доля «записано»: лише читання; рядка не видно — форма кінцева", async () => {
    const o = opened()
    type(o.form, "title", "sent")
    o.form.save()
    await o.writer.attempts[0]!.refuse("unknown", {
      code: "command.internal",
      fate: "applied",
    })
    expect(o.form.getState()).toMatchObject({
      stage: "checking",
      key: expect.any(String),
      canSave: false,
    })
    await o.read("read", EMPTY)
    expect(o.form.getState()).toMatchObject({ stage: "final", canSave: false })
    expect(o.form.save()).toBe(false)
  })
})

describe("вихід, доки наслідок невідомий", () => {
  it("питає й без жодної правки: запис міг створитись", async () => {
    const o = opened()
    o.form.save()
    await o.writer.attempts[0]!.refuse("unknown", LOST)
    expect(o.form.getState()).toMatchObject({
      stage: "checking",
      edited: new Set(),
    })
    expect(o.form.atRisk()).toBe("unsaved")
  })
})

describe("відмова поля", () => {
  it("набране під час створення проблеми не ховає; пізніша правка знімає", async () => {
    const o = opened()
    const problem: CommandError = {
      code: "command.invalid",
      path: "title",
      pathKind: "attribute",
      fate: "not_applied",
    }
    type(o.form, "title", "bad")
    o.form.save()
    type(o.form, "title", "still typing")
    await o.writer.attempts[0]!.refuse("failed", problem)
    expect(o.form.getState()).toMatchObject({
      stage: "new",
      error: problem,
      fieldErrors: { title: problem },
    })
    type(o.form, "title", "good")
    expect(o.form.getState().error).toBeUndefined()
  })
})

describe("відмова до сервера", () => {
  it.each([
    ["refused", new DataError("data.journal-full", what`full`)],
    ["dropped", new DataError("data.mutation-erased", what`erased`)],
  ] as const)("%s лишає введене й дає зберегти знову", async (_, error) => {
    const o = opened()
    type(o.form, "title", "sent")
    o.form.save()
    await o.writer.attempts[0]!.refuse(
      "failed",
      error as unknown as CommandError
    )
    expect(o.form.getState()).toMatchObject({
      stage: "new",
      state: "failed",
      values: { title: "sent" },
      canSave: true,
    })
  })

  it("«Скасувати» знімає відмову й повертає початкові значення; скоуп лишається", async () => {
    const o = opened()
    type(o.form, "title", "sent")
    o.form.save()
    await o.writer.attempts[0]!.refuse("failed", BUSY)
    const seen = o.form.getState()
    expect(seen.cancel?.()).toBe(true)
    expect(seen.cancel?.()).toBe(false)
    expect(o.writer.attempts[0]!.acted).toEqual(["cancel"])
    expect(o.form.getState()).toMatchObject({
      state: "idle",
      values: { status: "Open", org: SCOPE },
      edited: new Set(),
    })
  })
})

const BUSY: CommandError = { code: "command.busy", fate: "not_applied" }
const EXISTS: CommandError = {
  code: "command.conflict",
  reason: "exists",
  fate: "not_applied",
}
/** `title` пише лише створення. */
const createOnly = () => {
  const entry = catalogEntry()
  return {
    ...entry,
    attributes: entry.attributes.map((a) =>
      a.name === "title" ? { ...a, update: false } : a
    ),
  }
}
/** Перша спроба без відповіді, рядка не видно; друга дістає «ключ зайнято». */
async function twice(o: Opened, between: () => void, row: CardSnapshot) {
  type(o.form, "title", "A")
  o.form.save()
  await o.writer.attempts[0]!.refuse("unknown", LOST)
  await o.read("read", EMPTY)
  between()
  o.form.save()
  await o.writer.attempts[1]!.refuse("conflict", EXISTS)
  await o.read("read", row)
}
const row = (values: Record<string, unknown>, version = 1) =>
  snapshot(live(version, { status: "Open", org: SCOPE, ...values }))

describe("знайдений рядок: різниця, якої вже не записати чи яку прибрано", () => {
  it("поле лише для створення: різницю показано, перенесення бере решту", async () => {
    const o = opened(createOnly())
    await twice(
      o,
      () => {
        type(o.form, "title", "B")
        type(o.form, "notes", "mine")
      },
      row({ title: "A", notes: "server" })
    )
    expect(o.form.getState()).toMatchObject({
      stage: "existing",
      state: "conflict",
      edited: new Set(["title", "notes"]),
      values: { title: "B", notes: "mine" },
      shown: { values: { title: "A", notes: "server" } },
    })
    expect(o.form.atRisk()).toBe("unsaved")
    expect(o.form.getState().change([{ field: "title", value: "C" }])).toEqual([
      "fixed",
    ])
    // До натискання форма вже каже, чого не візьме.
    expect(o.form.getState().notTransferable).toEqual(new Set(["title"]))
    expect(o.form.getState().leftOut).toEqual([])
    expect(o.form.getState().acknowledge).toBeUndefined()
    expect(o.form.getState().transfer?.()).toBe(true)
    expect(o.form.getState()).toMatchObject({
      edited: new Set(["notes"]),
      notTransferable: new Set(),
      leftOut: [{ field: "title", value: "B", server: "A" }],
    })
    expect(o.form.getState().change([{ field: "title", value: "x" }])).toEqual([
      "fixed",
    ])
    o.form.save()
    expect(o.writer.attempts[2]!.values).toEqual({ notes: "mine" })
    expect(o.updated).toEqual([o.keys[0]])
    // Нове «Зберегти» знімає повідомлення.
    expect(o.form.getState().leftOut).toEqual([])
  })

  it("різниться лише воно: теж конфлікт, а після згоди форма чиста", async () => {
    const o = opened(createOnly())
    await twice(o, () => type(o.form, "title", "B"), row({ title: "A" }))
    expect(o.form.getState().state).toBe("conflict")
    expect(o.form.getState().transfer?.()).toBe(true)
    expect(o.form.getState()).toMatchObject({
      state: "idle",
      edited: new Set(),
      base: undefined,
      canSave: false,
    })
  })

  it("чого не взято, видно до «Зрозуміло»; hidden ховає, purged стирає, виходу не затримує", async () => {
    const o = opened(createOnly())
    await twice(o, () => type(o.form, "title", "B"), row({ title: "A" }))
    o.form.getState().transfer!()
    const left = [{ field: "title", value: "B", server: "A" }]
    expect(o.form.getState().leftOut).toEqual(left)
    expect(o.form.atRisk()).toBe("nothing")
    o.reader.show(snapshot(HIDDEN))
    expect(o.form.getState()).toMatchObject({
      leftOut: [],
      acknowledge: undefined,
    })
    o.reader.show(row({ title: "newer" }, 2))
    // Серверне значення — на мить згоди, а не теперішнє.
    const seen = o.form.getState()
    expect(seen.leftOut).toEqual(left)
    expect(seen.acknowledge?.()).toBe(true)
    expect(seen.acknowledge?.()).toBe(false)
    expect(o.form.getState().leftOut).toEqual([])

    const p = opened(createOnly())
    await twice(p, () => type(p.form, "title", "B"), row({ title: "A" }))
    p.form.getState().transfer!()
    p.reader.show(PURGED)
    p.reader.show(row({ title: "A" }))
    expect(p.form.getState().leftOut).toEqual([])
  })

  it("значення, якого каталог не знає, — невідоме: конфлікт, перенести не можна", async () => {
    const entry = catalogEntry()
    const o = opened(entry)
    // Мітка й тип пари новіші за каталог: рядок — від справжнього декодера.
    const values = decodeRow(entry, {
      title: "A",
      org_id: SCOPE,
      status: "archived",
      subject_type: "site",
      subject_id: SCOPE,
    })
    await twice(
      o,
      () => type(o.form, "subject", null),
      snapshot(live(1, values), {
        fieldWritable: (field) =>
          isUnknownValue(values, field) ? "stale-client" : "ok",
      })
    )
    // Введене «порожньо» — теж не те саме, що невідоме.
    expect(o.form.getState()).toMatchObject({
      state: "conflict",
      edited: new Set(["status", "subject"]),
      serverUnknown: new Set(["status", "subject"]),
      transfer: undefined,
    })
    expect(o.form.getState().cancel?.()).toBe(true)
    expect(o.form.getState().serverUnknown).toEqual(new Set())
  })

  /*
   * Рядок сервера несе інший запис того самого значення, а `bigint` ще й не
   * має JSON. Різним лишається лише те, що людина справді змінила.
   */
  it.each([
    ["BigInt", "5", 5n],
    ["Numeric", "10", "10.00"],
    ["DateTime", "2026-12-25T10:00:00.000Z", "2026-12-25T10:00:00.000000Z"],
  ])(
    "%s того самого значення не різниться: з пізнішою правкою і з другою спробою",
    async (kind, entered, stored) => {
      const entry = catalogEntry()
      const typed = () => ({
        ...entry,
        attributes: entry.attributes.map((a) =>
          a.name === "title"
            ? catalogEntryAttribute({
                name: "title",
                column: "title",
                type: kind as "BigInt",
                update: true,
                ...(kind === "Numeric" ? { precision: 12, scale: 2 } : {}),
              })
            : a
        ),
      })
      const later = opened(typed())
      type(later.form, "title", entered)
      later.form.save()
      type(later.form, "notes", "later")
      await later.writer.attempts[0]!.refuse("unknown", LOST)
      await later.read("read", row({ title: stored, notes: null }))
      expect(later.form.getState()).toMatchObject({
        stage: "existing",
        state: "conflict",
        edited: new Set(["notes"]),
      })

      const again = opened(typed())
      type(again.form, "title", entered)
      again.form.save()
      await again.writer.attempts[0]!.refuse("unknown", LOST)
      await again.read("read", EMPTY)
      again.form.save()
      await again.writer.attempts[1]!.refuse("conflict", EXISTS)
      await again.read("read", row({ title: stored }))
      expect(again.form.getState()).toMatchObject({
        stage: "existing",
        state: "idle",
        edited: new Set(),
      })
    }
  )

  it("дефект порівняння не замикає форми: виняток іде далі, а читання можна повторити", async () => {
    const o = await lost()
    type(o.form, "notes", "later")
    await o.read("not-read")
    o.form.getState().reread!()
    const broken = {
      ...live(1),
      get values(): never {
        throw new Error("defect")
      },
    } as unknown as RowView
    const thrown: unknown[] = []
    const onReject = (reason: unknown) => void thrown.push(reason)
    process.on("unhandledRejection", onReject)
    await o.read("read", snapshot(broken))
    await new Promise((go) => setTimeout(go, 0))
    process.off("unhandledRejection", onReject)
    expect(thrown).toMatchObject([{ message: "defect" }])
    expect(o.form.getState()).toMatchObject({
      stage: "checking",
      values: { title: "sent", notes: "later" },
    })
    expect(o.form.getState().reread?.()).toBe(true)
    await o.read("read", snapshot(live(1)))
    expect(o.form.getState().stage).toBe("existing")
  })

  it("послане першою спробою, а потім скасоване: різницю видно", async () => {
    const o = opened()
    await twice(o, () => o.form.getState().cancel!(), row({ title: "A" }))
    expect(o.form.getState()).toMatchObject({
      state: "conflict",
      edited: new Set(["title"]),
      values: { title: null },
      shown: { values: { title: "A" } },
    })
  })

  it("відмова кодека переходить у різницю разом зі значенням", async () => {
    const o = await lost()
    const codec: CommandError = {
      code: "command.invalid",
      path: "title",
      pathKind: "attribute",
    }
    o.form.getState().change([{ field: "title", value: "raw", error: codec }])
    await o.read("read", row({ title: "sent" }))
    expect(o.form.getState()).toMatchObject({
      state: "conflict",
      fieldErrors: { title: codec },
    })
  })
})

describe("краї", () => {
  it("значення з відмовою кодека не шлеться", () => {
    const o = opened()
    o.form.getState().change([
      {
        field: "title",
        value: "raw",
        error: {
          code: "command.invalid",
          path: "title",
          pathKind: "attribute",
        },
      },
    ])
    expect(o.form.getState().canSave).toBe(false)
    expect(o.form.save()).toBe(false)
    expect(o.writer.attempts).toEqual([])
  })

  it("«ключ зайнято» вже на першій спробі: рядок цього ключа читає форма", async () => {
    const o = opened()
    type(o.form, "title", "sent")
    o.form.save()
    await o.writer.attempts[0]!.refuse("conflict", EXISTS)
    expect(o.form.getState().stage).toBe("checking")
  })

  it("невідомий наслідок ні на мить не дає зберегти", async () => {
    const o = await lost()
    expect(
      o.states.filter(
        ({ stage, state }) =>
          stage === "new" && state !== "saving" && state !== "idle"
      )
    ).toEqual([])
  })

  it("чужа зміна прийшла до читання, введення — зі старого стану: база лишається власним записом", async () => {
    const o = await created(1)
    const seen = o.form.getState()
    await o.read("read", snapshot(live(2)))
    expect(seen.change([{ field: "notes", value: "late" }])).toEqual(["ok"])
    o.form.save()
    expect(o.writer.attempts[1]!.base).toEqual({ expectedVersion: 1 })
  })

  it("база після створення — пара: номер і епоха власного запису", async () => {
    const o = opened()
    o.form.save()
    await o.writer.attempts[0]!.succeed(2, "e")
    type(o.form, "notes", "typed")
    await o.read(
      "read",
      snapshot({ ...live(2), versionEpoch: "f" } as RowView, {
        versionEpoch: "f",
      })
    )
    expect(o.form.getState()).toMatchObject({
      base: { version: 2, versionEpoch: "e" },
      storeAhead: true,
    })
  })

  it("рантайм закрито під час читання: форма порожня", async () => {
    const o = await created()
    await o.read("closed")
    expect(o.form.getState()).toMatchObject({ state: "purged", values: {} })
  })

  it("місця для картки немає: читання не вдалось, повтор можливий", async () => {
    const o = opened()
    o.reader.full(true)
    type(o.form, "title", "sent")
    o.form.save()
    await o.writer.attempts[0]!.succeed(1)
    await Promise.resolve()
    await Promise.resolve()
    expect(o.form.getState()).toMatchObject({
      stage: "checking",
      canSave: false,
    })
    expect(o.answers).toHaveLength(0)
    o.reader.full(false)
    expect(o.form.getState().reread?.()).toBe(true)
    await o.read("read", snapshot(live(1)))
    expect(o.form.getState().stage).toBe("existing")
  })

  it("екран пішов і повернувся: старе «прочитано» рядка вже не судить", async () => {
    const o = await lost()
    await o.read("read", snapshot(HIDDEN))
    o.release()
    o.reader.set(EMPTY)
    o.form.subscribe(() => {})
    expect(o.form.getState()).toMatchObject({ stage: "checking" })
    expect(o.form.getState().reread).toBeDefined()
  })

  it("поле лише для створення не править і форма прочитаного рядка", async () => {
    const o = opened(createOnly())
    type(o.form, "title", "sent")
    o.form.save()
    await o.writer.attempts[0]!.succeed(1)
    await o.read("read", snapshot(live(1)))
    expect(
      o.form.getState().change([
        { field: "title", value: "x" },
        { field: "org", value: "x" },
        { field: "notes", value: "x" },
      ])
    ).toEqual(["fixed", "fixed", "ok"])
  })

  it("носія скоупу форма не править і тоді, коли каталог це дозволяє", async () => {
    const entry = catalogEntry()
    const o = opened({
      ...entry,
      attributes: entry.attributes.map((a) => ({ ...a, update: true })),
    })
    o.form.save()
    await o.writer.attempts[0]!.succeed(1)
    await o.read("read", snapshot(live(1)))
    expect(o.form.getState().stage).toBe("existing")
    expect(
      o.form.getState().change([
        { field: "org", value: "x" },
        { field: "title", value: "x" },
      ])
    ).toEqual(["fixed", "ok"])
  })

  it("підписка, що кинула, слухача не лишає: наступна читає рядок", async () => {
    const o = await created()
    await o.read("read", snapshot(live(1)))
    o.release()
    o.reader.full(true)
    expect(() => o.form.subscribe(() => {})).toThrow()
    o.reader.full(false)
    let heard = 0
    o.form.subscribe(() => void heard++)
    o.reader.show(snapshot(live(2)))
    expect(heard).toBe(1)
  })

  it("доля «записано», рядка не видно: відмову з журналу знято", async () => {
    const o = opened()
    o.form.save()
    await o.writer.attempts[0]!.refuse("unknown", {
      code: "command.internal",
      fate: "applied",
    })
    await o.read("read", EMPTY)
    expect(o.writer.attempts[0]!.acted).toEqual(["dismiss"])
    expect(o.form.atRisk()).toBe("nothing")
  })
})

describe("корінь скоупу", () => {
  const root = () => catalogEntry({ scopeColumn: "id" })

  it("успіх без ключа: форма кінцева, послане на екрані, другого запису немає", async () => {
    const o = opened(root())
    type(o.form, "title", "sent")
    o.form.save()
    type(o.form, "notes", "later")
    await o.writer.attempts[0]!.succeedKeyless()
    expect(o.keys).toEqual([undefined])
    expect(o.form.getState()).toMatchObject({
      stage: "final",
      key: undefined,
      values: { title: "sent", notes: "later" },
      canSave: false,
    })
    // Пізнішу правку записано не буде: вихід про неї питає.
    expect(o.form.atRisk()).toBe("unsaved")
    expect(o.form.save()).toBe(false)
    expect(o.writer.attempts).toHaveLength(1)
  })

  it("«Скасувати показ» після невідомого: послане лишилось, вихід питає лише про пізніше", async () => {
    const o = opened(root())
    type(o.form, "title", "sent")
    o.form.save()
    type(o.form, "notes", "later")
    await o.writer.attempts[0]!.refuse("unknown", LOST)
    expect(o.form.getState().dismiss?.()).toBe(true)
    expect(o.form.getState()).toMatchObject({
      stage: "final",
      values: { title: "sent", notes: "later" },
      edited: new Set(["notes"]),
    })
    expect(o.form.atRisk()).toBe("unsaved")
  })
})

describe("підписники", () => {
  it("перевірка йде й без екрана, а картки після неї ніхто не тримає", async () => {
    const o = opened()
    o.form.save()
    o.release()
    await o.writer.attempts[0]!.succeed(1)
    expect(o.reader.held()).toBe(1)
    await o.read("read", snapshot(live(1)))
    expect(o.reader.held()).toBe(0)
    expect(o.form.getState().stage).toBe("existing")
    const release = o.form.subscribe(() => {})
    expect(o.reader.held()).toBe(1)
    release()
    expect(o.reader.held()).toBe(0)
  })

  it("об'єкт зі скоупом без скоупу: помилка викликача називає виправлення", () => {
    const { writer } = opened()
    expect(() =>
      createFormController({
        target: { new: true, entry: catalogEntry() },
        open: () => {
          throw new Error("not opened")
        },
        writer: {
          update: (_, values, base) => writer.update({ ...values }, base),
          create: () => {
            throw new Error("not sent")
          },
          defaults: () => ({}),
        },
      })
    ).toThrow(/ui\.new-record-scope-missing/)
  })
})
