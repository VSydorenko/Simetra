import { catalogEntry } from "../../../model/runtime/__tests__/entries"
import { afterEach, describe, expect, it } from "vitest"
import {
  onMutationStatus,
  type CardSnapshot,
  type RowView,
  type WritableAnswer,
} from "simetra/data"
import type { CommandError } from "simetra/model"
import {
  createFormController,
  type FormController,
  type FormState,
} from "simetra/ui/model"
import {
  HIDDEN,
  PURGED,
  REMOVED,
  SERVER,
  fakeReader,
  fakeWriter,
  live,
  snapshot,
} from "./form-ports"

// Правила контролера форми без React і без рантайму: обидва порти — фейки, тож
// видно, які дії мутації він кличе й скільки разів сповіщає. Над справжнім
// ядром ті самі правила судить `form-controller-core.test.ts`.

const releases: (() => void)[] = []
afterEach(() => {
  for (const release of releases.splice(0)) release()
})

function opened() {
  const reader = fakeReader()
  const writer = fakeWriter()
  const form = createFormController({ entry: catalogEntry(), reader, writer })
  const heard: FormState[] = []
  releases.push(form.subscribe(() => heard.push(form.getState())))
  return { reader, writer, form, heard }
}

const type = (form: FormController, field: string, value: unknown) =>
  form.getState().change([{ field, value }])

const BUSY: CommandError = { code: "command.busy", fate: "not_applied" }
const CONFLICT: CommandError = { code: "command.conflict", fate: "not_applied" }
const LOST: CommandError = { code: "command.unavailable", fate: "unknown" }

/** Чернетка з `title` у стані `conflict` над уже перечитаним рядком версії 2. */
async function conflicted() {
  const o = opened()
  type(o.form, "title", "mine")
  expect(o.form.save()).toBe(true)
  await o.writer.attempts[0]!.refuse("conflict", CONFLICT)
  o.reader.show(snapshot(live(2, { title: "theirs", notes: "n2" })))
  expect(o.form.getState()).toMatchObject({
    state: "conflict",
    serverRead: true,
    base: { version: 1 },
  })
  return o
}

/** Рядок версії `version` в епосі версій `versionEpoch`. */
const inEpoch = (version: number, versionEpoch: string) =>
  snapshot({ ...live(version), versionEpoch } as RowView, { versionEpoch })

describe("введення", () => {
  it("кілька змін — один перехід і одне сповіщення; відповідь — на кожну", () => {
    const { reader, form, heard } = opened()
    reader.show(
      snapshot(live(1), {
        fieldWritable: (field) => (field === "lazy" ? "stale-field" : "ok"),
      })
    )
    heard.length = 0
    expect(
      form.getState().change([
        { field: "title", value: "a" },
        { field: "lazy", value: "b" },
        { field: "notes", value: "c" },
      ])
    ).toEqual(["ok", "stale-field", "ok"])
    expect(heard).toHaveLength(1)
    expect(heard[0]).toMatchObject({
      values: { title: "a", notes: "c" },
      edited: new Set(["title", "notes"]),
      canSave: true,
    })
  })

  it("дві зміни з одного стану в одній події лишають обидві", () => {
    const { form } = opened()
    const seen = form.getState()
    expect(seen.change([{ field: "title", value: "a" }])).toEqual(["ok"])
    expect(form.getState()).not.toBe(seen)
    expect(seen.change([{ field: "notes", value: "b" }])).toEqual(["ok"])
    expect(form.getState().values).toEqual({ title: "a", notes: "b" })
  })

  it("зміна зі стану v1 після приходу v2: приймається з базою v1", () => {
    const { reader, writer, form } = opened()
    const seen = form.getState()
    reader.show(snapshot(live(2)))
    expect(seen.change([{ field: "title", value: "a" }])).toEqual(["ok"])
    expect(form.getState()).toMatchObject({
      base: { version: 1 },
      storeAhead: true,
    })
    form.save()
    expect(writer.attempts[0]!.base).toEqual({ expectedVersion: 1 })
  })

  it("правка зі старого стану під час запису: власний успіх бази не підіймає", async () => {
    const { reader, writer, form } = opened()
    const seen = form.getState()
    reader.show(snapshot(live(2)))
    type(form, "title", "a")
    form.save()
    seen.change([{ field: "notes", value: "b" }])
    await writer.attempts[0]!.succeed(3)
    expect(form.getState()).toMatchObject({
      edited: new Set(["notes"]),
      base: { version: 1 },
    })
  })

  it("власний запис уже показано, а відповідь ще летить: нове поле зі стану v1 відсуває базу", async () => {
    const { reader, writer, form } = opened()
    const seen = form.getState()
    reader.show(snapshot(live(2)))
    type(form, "title", "a")
    form.save()
    reader.show(snapshot(live(3)))
    expect(seen.change([{ field: "notes", value: "b" }])).toEqual(["ok"])
    await writer.attempts[0]!.succeed(3)
    form.save()
    expect(writer.attempts[1]!.base).toEqual({ expectedVersion: 1 })
  })

  it("чернетка старої епохи, нове поле з поточного стану: база лишається старою", () => {
    const { reader, form } = opened()
    reader.show(inEpoch(5, "e"))
    type(form, "title", "a")
    reader.show(inEpoch(5, "f"))
    type(form, "notes", "b")
    expect(form.getState().base).toEqual({ version: 5, versionEpoch: "e" })
  })

  it("нове поле зі стану v1 над чернеткою з базою v2: база стає v1", () => {
    const { reader, form } = opened()
    const seen = form.getState()
    reader.show(snapshot(live(2)))
    type(form, "title", "a")
    expect(form.getState().base).toEqual({ version: 2 })
    seen.change([{ field: "notes", value: "b" }])
    expect(form.getState().base).toEqual({ version: 1 })
    // Поле, вже змінене в чернетці, бази не рухає.
    type(form, "title", "a2")
    expect(form.getState().base).toEqual({ version: 1 })
  })

  it.each<[string, CardSnapshot, WritableAnswer]>([
    ["hidden", snapshot(HIDDEN), "hidden"],
    [
      "removed",
      snapshot(REMOVED, { fieldWritable: () => "removed" }),
      "removed",
    ],
    [
      "purged",
      { ...PURGED, fieldWritable: () => "stale-client" },
      "stale-client",
    ],
  ])("%s: відмова — значенням, також для вже зміненого поля", (_, now, why) => {
    const { reader, form } = opened()
    type(form, "title", "a")
    const seen = form.getState()
    reader.show(now)
    const before = form.getState()
    expect(seen.change([{ field: "title", value: "b" }])).toEqual([why])
    expect(form.getState()).toBe(before)
  })
})

describe("введення зі стану без рядка", () => {
  it("закрита форма правки не приймає й тоді, коли ядро про поле каже ok", () => {
    const { reader, form } = opened()
    const seen = form.getState()
    reader.show({ ...PURGED, fieldWritable: () => "ok" })
    expect(seen.change([{ field: "title", value: "b" }])).toEqual(["stale-row"])
  })

  it("рядок повернувся, а стан ще той: відмова значенням, чернетка порожня", () => {
    const { reader, form } = opened()
    reader.show(snapshot(HIDDEN))
    const seen = form.getState()
    reader.show(snapshot(live(2)))
    expect(seen.change([{ field: "title", value: "a" }])).toEqual(["hidden"])
    expect(form.getState().edited).toEqual(new Set())
  })
})

describe("збереження", () => {
  it("шле всі правки з базою; повторне в дорозі нічого не шле; пізніша правка лишається над версією запису", async () => {
    const { writer, form } = opened()
    expect(form.save()).toBe(false)
    type(form, "title", "a")
    expect(form.save()).toBe(true)
    expect(writer.attempts[0]).toMatchObject({
      values: { title: "a" },
      base: { expectedVersion: 1 },
    })
    expect(form.getState()).toMatchObject({ state: "saving", unsent: false })
    type(form, "notes", "later")
    expect(form.save()).toBe(false)
    await writer.attempts[0]!.succeed(2)
    expect(form.getState()).toMatchObject({
      state: "idle",
      edited: new Set(["notes"]),
      base: { version: 2 },
    })
    expect(writer.attempts).toHaveLength(1)
  })

  it("база після успіху — епоха результату, а не показаного рядка чужої епохи", async () => {
    const { reader, writer, form } = opened()
    reader.show(inEpoch(1, "e"))
    type(form, "title", "a")
    form.save()
    type(form, "title", "b")
    reader.show(inEpoch(2, "f"))
    await writer.attempts[0]!.succeed(2, "e")
    expect(form.getState()).toMatchObject({
      base: { version: 2, versionEpoch: "e" },
      storeAhead: true,
    })
  })

  it("успіх без версії запису (нічого не змінено) бази не рухає", async () => {
    const { writer, form } = opened()
    type(form, "title", "a")
    form.save()
    type(form, "notes", "later")
    await writer.attempts[0]!.succeed()
    expect(form.getState().base).toEqual({ version: 1 })
  })

  it("власну відмову not_applied знято до нової спроби, одним сповіщенням", async () => {
    const { writer, form, heard } = opened()
    type(form, "title", "a")
    form.save()
    await writer.attempts[0]!.refuse("failed", BUSY)
    type(form, "title", "b")
    heard.length = 0
    expect(form.save()).toBe(true)
    expect(writer.order).toEqual(["update m1", "cancel m1", "update m2"])
    expect(heard.map((s) => s.state)).toEqual(["saving"])
    expect(writer.attempts[1]!.values).toEqual({ title: "b" })
  })

  it("відмову з невідомою долею нова спроба не знімає", async () => {
    const { writer, form } = opened()
    type(form, "title", "a")
    form.save()
    await writer.attempts[0]!.refuse("failed", LOST)
    expect(form.save()).toBe(true)
    expect(writer.attempts[0]!.acted).toEqual([])
  })

  it("unknown: зберегти не можна; після «Скасувати показ» — можна, правки цілі", async () => {
    const { writer, form } = opened()
    type(form, "title", "a")
    form.save()
    await writer.attempts[0]!.refuse("unknown", LOST)
    expect(form.getState()).toMatchObject({ state: "unknown", canSave: false })
    expect(form.getState().cancel).toBeUndefined()
    expect(form.save()).toBe(false)
    expect(form.getState().dismiss?.()).toBe(true)
    expect(form.getState()).toMatchObject({
      state: "idle",
      canSave: true,
      values: { title: "a" },
      base: { version: 1 },
    })
  })

  it("порт кинув: правки й база цілі, спроби немає", () => {
    const { reader } = opened()
    const form = createFormController({
      entry: catalogEntry(),
      reader,
      writer: {
        update() {
          throw new Error("caller")
        },
      },
    })
    type(form, "title", "a")
    expect(() => form.save()).toThrow("caller")
    expect(form.getState()).toMatchObject({
      state: "idle",
      canSave: true,
      values: { title: "a" },
      base: { version: 1 },
    })
  })
})

describe("проблема поля", () => {
  it("правка знімає її з показу до наступного збереження", async () => {
    const { writer, form } = opened()
    const problem: CommandError = {
      code: "command.invalid",
      path: "title",
      pathKind: "attribute",
      fate: "not_applied",
    }
    type(form, "title", "bad")
    type(form, "notes", "b")
    form.save()
    await writer.attempts[0]!.refuse("failed", problem)
    expect(form.getState().fieldErrors).toEqual({ title: problem })
    type(form, "notes", "c")
    expect(form.getState().fieldErrors).toEqual({ title: problem })
    expect(form.getState().error).toEqual(problem)
    type(form, "title", "good")
    expect(form.getState().fieldErrors).toEqual({})
    expect(form.getState().error).toBeUndefined()
    form.save()
    await writer.attempts[1]!.refuse("failed", problem)
    expect(form.getState().fieldErrors).toEqual({ title: problem })
  })
})

describe("проблема поля, яке правили під час запису", () => {
  it("набране до приходу відмови її не ховає; знімає лише пізніша правка", async () => {
    const { writer, form } = opened()
    const problem: CommandError = {
      code: "command.invalid",
      path: "title",
      pathKind: "attribute",
      fate: "not_applied",
    }
    type(form, "title", "bad")
    form.save()
    type(form, "title", "still typing")
    await writer.attempts[0]!.refuse("failed", problem)
    expect(form.getState()).toMatchObject({
      state: "failed",
      error: problem,
      fieldErrors: { title: problem },
      values: { title: "still typing" },
    })
    type(form, "title", "good")
    expect(form.getState().error).toBeUndefined()
    expect(form.getState().fieldErrors).toEqual({})
  })
})

describe("дії згоди", () => {
  it("перенесення: база — показаний рядок, правки цілі, нічого не послано, одне сповіщення", async () => {
    const { writer, form, heard } = await conflicted()
    heard.length = 0
    expect(form.getState().transfer?.()).toBe(true)
    expect(heard).toHaveLength(1)
    expect(form.getState()).toMatchObject({
      state: "idle",
      base: { version: 2 },
      values: { title: "mine", notes: "n2" },
      shown: { values: { title: "theirs" } },
      canSave: true,
    })
    expect(writer.attempts).toHaveLength(1)
    expect(writer.attempts[0]!.acted).toEqual(["cancel"])
    form.save()
    expect(writer.attempts).toHaveLength(2)
    expect(writer.attempts[1]!.base).toEqual({ expectedVersion: 2 })
  })

  it("перенесення старого стану відмовляє: новіший рядок людина не бачила", async () => {
    const { reader, writer, form } = await conflicted()
    const seen = form.getState()
    expect(seen.transfer).toBeDefined()
    reader.show(snapshot(live(3)))
    expect(seen.transfer?.()).toBe(false)
    expect(form.getState()).toMatchObject({
      state: "conflict",
      base: { version: 1 },
    })
    expect(writer.attempts[0]!.acted).toEqual([])
  })

  it("новіший рядок прийшов під час самого перенесення: база — той, який людина бачила", async () => {
    const { reader, writer, form } = await conflicted()
    releases.push(
      onMutationStatus(writer.attempts[0]!.mutation, () =>
        reader.show(snapshot(live(3)))
      )
    )
    expect(form.getState().transfer?.()).toBe(true)
    expect(form.getState()).toMatchObject({
      base: { version: 2 },
      shown: { version: 3 },
      storeAhead: true,
    })
  })

  it("новіший рядок ще без сповіщення: старий стан відмовляє й тоді", async () => {
    const { reader, form } = await conflicted()
    const seen = form.getState()
    reader.set(snapshot(live(3)))
    expect(seen.transfer?.()).toBe(false)
    expect(form.getState().base).toEqual({ version: 1 })
  })

  it.each<[string, Partial<CardSnapshot>]>([
    [
      "змінене ліниве поле ще не прочитано",
      { fieldWritable: (field) => (field === "title" ? "stale-field" : "ok") },
    ],
    [
      "рядок не редагований",
      { editable: false, fieldWritable: () => "needs-refresh" },
    ],
  ])("перенесення недоступне: %s", async (_, patch) => {
    const { reader, form } = await conflicted()
    reader.show(snapshot(live(2), patch))
    expect(form.getState().state).toBe("conflict")
    expect(form.getState().transfer).toBeUndefined()
  })

  it("перенесення недоступне до перечитування й поза conflict", async () => {
    const { writer, form } = opened()
    expect(form.getState().transfer).toBeUndefined()
    type(form, "title", "a")
    expect(form.getState().transfer).toBeUndefined()
    form.save()
    await writer.attempts[0]!.refuse("conflict", CONFLICT)
    expect(form.getState()).toMatchObject({
      state: "conflict",
      serverRead: false,
    })
    expect(form.getState().transfer).toBeUndefined()
  })

  it("скасування скидає правки й знімає відмову; зі старого стану — відмовляє", async () => {
    const { writer, form } = await conflicted()
    const seen = form.getState()
    type(form, "notes", "typed later")
    expect(seen.cancel?.()).toBe(false)
    expect(form.getState().edited).toEqual(new Set(["title", "notes"]))
    expect(writer.attempts[0]!.acted).toEqual([])
    expect(form.getState().cancel?.()).toBe(true)
    expect(writer.attempts[0]!.acted).toEqual(["cancel"])
    expect(form.getState()).toMatchObject({
      state: "idle",
      edited: new Set(),
      values: { title: "theirs", notes: "n2" },
    })
  })

  it("журнал відповів, що скасування не подіяло: правки цілі", () => {
    const { reader, form } = opened()
    const mutation = {
      id: "other",
      state: "failed",
      error: BUSY,
      retry: undefined,
      cancel: () => false,
    }
    reader.show(
      snapshot({ ...live(1), state: "failed", mutation } as unknown as RowView)
    )
    expect(form.getState().state).toBe("failed")
    expect(form.getState().cancel?.()).toBe(false)
  })

  it("«Повторити» — лише мутації рядка й лише без правок", () => {
    const { reader, form } = opened()
    let retried = 0
    const mutation = {
      id: "other",
      state: "failed",
      error: BUSY,
      retry: () => {
        retried++
        return { id: "next" }
      },
      cancel: () => true,
    }
    reader.show(
      snapshot({ ...live(1), state: "failed", mutation } as unknown as RowView)
    )
    const seen = form.getState()
    expect(seen.retry?.()).toBe(true)
    type(form, "title", "a")
    expect(form.getState().retry).toBeUndefined()
    expect(seen.retry?.()).toBe(false)
    expect(retried).toBe(1)
  })
})

describe("показ прихованого", () => {
  it("hidden: жодного значення, бази й відмови на кожному сповіщенні; чернетка жива", async () => {
    const { reader, writer, form, heard } = opened()
    type(form, "title", "secret")
    form.save()
    await writer.attempts[0]!.refuse("failed", {
      code: "command.invalid",
      path: "title",
      pathKind: "attribute",
      fate: "not_applied",
    })
    heard.length = 0
    reader.show(snapshot(HIDDEN))
    expect(heard.length).toBeGreaterThan(0)
    for (const state of heard) {
      expect(state).toMatchObject({
        state: "hidden",
        values: {},
        fieldErrors: {},
        base: undefined,
        shown: undefined,
        canSave: false,
      })
      expect(state.error).toBeUndefined()
      expect(JSON.stringify(state)).not.toContain("secret")
    }
    expect(form.atRisk()).toBe("unsaved")
    reader.show(snapshot(live(1)))
    expect(form.getState().values).toMatchObject({ title: "secret" })
  })

  it("purged скидає правки, базу й спробу в тому самому, єдиному сповіщенні", async () => {
    const { reader, writer, form } = opened()
    type(form, "title", "secret")
    form.save()
    await writer.attempts[0]!.refuse("failed", BUSY)
    const states: FormState[] = []
    releases.push(
      form.subscribe(() => {
        // Порт уже знову дає живий рядок: судимо скидання, а не охорону показу.
        reader.set(snapshot(live(7)))
        states.push(form.getState())
      })
    )
    reader.show(PURGED)
    expect(states).toHaveLength(1)
    expect(states[0]).toMatchObject({
      state: "idle",
      edited: new Set(),
      values: SERVER,
      base: undefined,
      fieldErrors: {},
    })
    expect(form.atRisk()).toBe("nothing")
  })

  it("відповідь на спробу до purge нової чернетки не чіпає", async () => {
    const { reader, writer, form } = opened()
    type(form, "title", "old")
    form.save()
    reader.show(PURGED)
    reader.show(snapshot(live(5)))
    type(form, "title", "new")
    await writer.attempts[0]!.succeed(9)
    expect(form.getState()).toMatchObject({
      values: { title: "new" },
      base: { version: 5 },
    })
  })
})

describe("підписники", () => {
  it("читача тримає лише підписник: один на всіх, жодного без них", () => {
    const reader = fakeReader()
    const form = createFormController({
      entry: catalogEntry(),
      reader,
      writer: fakeWriter(),
    })
    form.getState()
    expect(reader.held()).toBe(0)
    const first = form.subscribe(() => {})
    const second = form.subscribe(() => {})
    expect(reader.held()).toBe(1)
    first()
    first()
    expect(reader.held()).toBe(1)
    second()
    expect(reader.held()).toBe(0)
  })

  it.each(["успіх", "відмова"])(
    "останній пішов під час запису, новий прийшов після осідання (%s): введене й наслідок на місці",
    async (how) => {
      const { reader, writer, form } = opened()
      type(form, "title", "a")
      form.save()
      type(form, "notes", "later")
      for (const release of releases.splice(0)) release()
      expect(reader.held()).toBe(0)
      if (how === "успіх") await writer.attempts[0]!.succeed(2)
      else await writer.attempts[0]!.refuse("failed", BUSY)
      releases.push(form.subscribe(() => {}))
      expect(form.getState()).toMatchObject(
        how === "успіх"
          ? {
              state: "idle",
              edited: new Set(["notes"]),
              base: { version: 2 },
            }
          : {
              state: "failed",
              edited: new Set(["title", "notes"]),
              error: BUSY,
              base: { version: 1 },
            }
      )
    }
  )

  it("вихід користувача без підписника: значень немає ні до нової підписки, ні після", () => {
    const { reader, form } = opened()
    type(form, "title", "secret")
    for (const release of releases.splice(0)) release()
    reader.show(PURGED)
    const nothing = { state: "purged", values: {}, shown: undefined }
    expect(form.getState()).toMatchObject(nothing)
    expect(form.atRisk()).toBe("nothing")
    releases.push(form.subscribe(() => {}))
    expect(form.getState()).toMatchObject(nothing)
    reader.show(snapshot(live(1)))
    expect(form.getState()).toMatchObject({
      values: SERVER,
      edited: new Set(),
    })
  })

  it("той самий стан, доки нічого не змінилось", () => {
    const { reader, form, heard } = opened()
    const state = form.getState()
    expect(form.getState()).toBe(state)
    reader.show(reader.getSnapshot())
    expect(heard).toEqual([])
  })
})
