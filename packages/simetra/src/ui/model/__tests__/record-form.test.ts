import type { CommandError } from "simetra/model"
import { describe, expect, it } from "vitest"
import {
  BEFORE_ITS_STEP,
  DECEMBER,
  DECEMBER_START,
  FLAGS,
  KEY,
  NOVEMBER,
  S,
  failed,
  opened,
  ready,
  row,
  shown,
  unconfirmed,
  type Values,
} from "./record-form.support"

// Форма запису регістра (#1508): жодна правка, ні чужа, ні власна, не зникає
// мовчки. Очікування — літерали плану, а не обчислення з коду.

const MOVED = { ...KEY, period: DECEMBER_START }
/** Той самий ключ, як його віддає база в прочитаному записі. */
const STORED = { ...KEY, period: DECEMBER }
const FLAG = { org: S, goods: "tea" }
const NEW = { target: { initial: { org: S, goods: "tea" } } }

/** Новий запис із набраними періодом і ціною. */
function added(options: Parameters<typeof opened>[0] = NEW) {
  const h = opened(options)
  h.form.change("period", DECEMBER)
  h.form.change("price", "12")
  return h
}

/** Запис, чию ціну змінено з 10 на 12 і послано. */
function changed() {
  const h = shown()
  h.form.change("price", "12")
  h.form.save()
  return h
}

/** Запис, перенесений на грудень із новою ціною й посланий. */
function moved() {
  const h = shown()
  h.form.change("period", "2026-12-15T09:00:00Z")
  h.form.change("price", "12")
  h.form.save()
  return h
}

describe("what the user saw", () => {
  it("follows only the confirmed view until the first edit, then stays", () => {
    const h = opened()
    expect(h.in("loading").reads).toEqual([KEY])
    h.read({ ...ready(null), status: "loading" })
    h.read(unconfirmed(row()))
    expect(h.in("loading").values).toEqual({})
    h.read(ready(row()))
    expect(h.in("editing").seen).toEqual(row())
    h.read(unconfirmed(row({ price: "11.00" })))
    expect(h.now().seen).toEqual(row())
    h.read(ready(row({ price: "11.00" })))
    expect(h.now().seen).toEqual(row({ price: "11.00" }))

    h.form.change("note", "mine")
    h.read(ready(row({ price: "99.00" })))
    expect(h.now().seen).toEqual(row({ price: "11.00" }))
    expect(h.now().values).toEqual(row({ price: "11.00", note: "mine" }))
  })

  it("stays also when the user types the old value back", () => {
    const h = shown()
    h.form.change("price", "1")
    h.form.change("price", "10")
    expect(h.now()).toMatchObject({ unsent: false, canSave: false })
    h.read(ready(row({ price: "99.00" })))
    expect(h.now().seen).toEqual(row())
  })

  it("tells a failed first read and a record that is not there", () => {
    const h = opened()
    h.read(failed("command.unavailable"))
    expect(h.in("loading").readError).toMatchObject({
      code: "command.unavailable",
    })
    expect(h.form.change("price", "1")).toBe(false)
    h.read(ready(null))
    expect(h.in("gone")).toMatchObject({
      ...{ open: false, canSave: false, seen: undefined },
      ...{ keepMine: undefined, takeTheirs: undefined },
    })
    h.read(ready(row()))
    expect(h.in("editing").open).toBe(true)
  })

  it("is the same state while nothing changed", () => {
    const h = shown()
    h.form.change("price", "12")
    const { now, states } = h
    const before = now()
    const count = states.length
    h.read(ready(row({ price: "99.00" })))
    h.form.setRights({ read: true, write: true })
    expect(now()).toBe(before)
    expect(states).toHaveLength(count)
  })
})

describe("operations", () => {
  it.each<[string, () => ReturnType<typeof opened>, unknown[]]>([
    [
      "add: a merge that expects nothing, the period cut to its step",
      () => {
        const h = opened(NEW)
        h.form.change("period", "2026-12-15T09:00:00Z")
        h.form.change("price", "12")
        return h
      },
      [
        {
          mode: "merge",
          filter: MOVED,
          records: [{ price: "12" }],
          expected: [],
        },
      ],
    ],
    [
      "change: only the changed fields, with the seen values of them",
      () => {
        const h = shown()
        h.form.change("price", "12")
        h.form.change("note", "x")
        h.form.change("note", "bank")
        return h
      },
      [
        {
          ...{ mode: "merge", filter: KEY },
          ...{ records: [{ price: "12" }], expected: [{ price: "10.00" }] },
        },
      ],
    ],
    [
      "a period of the same step is a change, not another key",
      () => {
        const h = shown()
        h.form.change("period", "2026-11-20T09:00:00Z")
        h.form.change("price", "12")
        return h
      },
      [
        {
          ...{ mode: "merge", filter: KEY },
          ...{ records: [{ price: "12" }], expected: [{ price: "10.00" }] },
        },
      ],
    ],
    [
      "another key: the old one goes with every seen field, the new one gets every field",
      () => {
        const h = shown()
        h.form.change("period", "2026-12-15T09:00:00Z")
        h.form.change("price", "12")
        return h
      },
      [
        {
          ...{ mode: "replace", filter: KEY, records: [] },
          expected: [{ price: "10.00", note: "bank" }],
        },
        {
          ...{ mode: "merge", filter: MOVED },
          ...{ records: [{ price: "12", note: "bank" }], expected: [] },
        },
      ],
    ],
    [
      "a dimension left empty is null in the key",
      () => {
        const h = opened({ target: { initial: { org: S, period: DECEMBER } } })
        h.form.change("price", "12")
        return h
      },
      [
        {
          ...{ mode: "merge", filter: { ...MOVED, goods: null } },
          ...{ records: [{ price: "12" }], expected: [] },
        },
      ],
    ],
    [
      "add in a register without fields",
      () =>
        opened({
          register: FLAGS,
          target: { initial: { org: S, goods: "tea" } },
        }),
      [
        {
          ...{ mode: "merge", filter: { org: S, goods: "tea" } },
          ...{ records: [{}], expected: [] },
        },
      ],
    ],
    [
      "another key in a register without fields",
      () => {
        const key = { org: S, goods: "tea" }
        const h = shown(key, { register: FLAGS, target: { key } })
        h.form.change("goods", "ham")
        return h
      },
      [
        {
          ...{ mode: "replace", filter: { org: S, goods: "tea" } },
          ...{ records: [], expected: [{}] },
        },
        {
          ...{ mode: "merge", filter: { org: S, goods: "ham" } },
          ...{ records: [{}], expected: [] },
        },
      ],
    ],
  ])("%s", (_, prepare, operations) => {
    const h = prepare()
    expect(h.form.save()).toBe(true)
    expect(h.sent()).toEqual(operations)
    expect(h.in("writing").action).toBe("save")
  })

  it("a step may start later than the typed moment", () => {
    const h = opened(NEW)
    h.form.change("period", BEFORE_ITS_STEP)
    expect(h.form.save()).toBe(true)
    expect(h.sent()).toMatchObject([{ filter: MOVED }])
  })

  it("remove: a replace with no records over every field the question named", () => {
    const h = shown()
    const { remove } = h.now()
    // Поки питання відкрите, хтось змінив запис: людина погодилась на інше.
    h.read(ready(row({ price: "99.00" })))
    expect(remove!()).toBe(true)
    expect(h.sent()).toEqual([
      {
        ...{ mode: "replace", filter: KEY, records: [] },
        expected: [{ price: "10.00", note: "bank" }],
      },
    ])
    const key = { org: S, goods: "tea" }
    const flags = shown(key, { register: FLAGS, target: { key } })
    flags.now().remove!()
    expect(flags.sent()).toEqual([
      { mode: "replace", filter: key, records: [], expected: [{}] },
    ])
  })

  it("one press is one attempt, and nothing is taken while it is in flight", async () => {
    const h = changed()
    expect(h.form.save()).toBe(false)
    expect(h.form.change("price", "13")).toBe(false)
    expect(h.now()).toMatchObject({ canSave: false, open: false })
    expect(h.now().remove).toBeUndefined()
    expect(h.attempts).toHaveLength(1)
    await h.last().ok()
    expect(h.in("written").key).toEqual(KEY)
    expect(h.now()).toMatchObject({ unsent: false, open: false })
    expect(h.form.save()).toBe(false)
  })

  it("a press that comes from inside the write is not a second attempt", () => {
    const h = shown()
    h.form.change("price", "12")
    const inner: boolean[] = []
    h.port.during = () => {
      delete h.port.during
      inner.push(h.form.save())
    }
    h.form.save()
    expect(inner).toEqual([false])
    expect(h.attempts).toHaveLength(1)
  })

  it("a second press of an older «remove» does nothing", () => {
    const h = shown()
    const { remove } = h.now()
    remove!()
    expect(remove!()).toBe(false)
    expect(h.attempts).toHaveLength(1)
  })

  it("a write that throws leaves the form open with the input", () => {
    const h = shown()
    h.form.change("price", "12")
    h.port.throws = new Error("caller")
    expect(() => h.form.save()).toThrow("caller")
    expect(h.in("editing").values.price).toBe("12")
    delete h.port.throws
    expect(h.form.change("price", "13")).toBe(true)
    expect(h.form.save()).toBe(true)
  })

  it("input the codec refused is kept and not sent", () => {
    const error: CommandError = { code: "command.invalid" }
    const h = shown()
    h.form.change("note", "x")
    h.form.change("price", "12,,", error)
    expect(h.now()).toMatchObject({
      ...{ canSave: false, unsent: true, errors: { price: error } },
      values: { price: "12,," },
    })
    expect(h.form.save()).toBe(false)
    h.form.change("price", "12")
    expect(h.now()).toMatchObject({ canSave: true, errors: {} })
  })

  it.each([
    ["none", null],
    ["not a moment or out of the years a key has", "soon"],
  ])(
    "a period that cannot be a key (%s) is refused before the write",
    (_, period) => {
      const h = opened(NEW)
      h.form.change("period", period)
      expect(h.form.save()).toBe(true)
      expect(h.in("refused").error).toEqual({
        ...{
          code: "command.invalid",
          path: "filter.period",
          pathKind: "record",
        },
        ...{ operationIndex: 0, fate: "not_applied" },
        object: { kind: "InformationRegister", name: "Rates" },
      })
      expect(h.in("refused").places).toEqual(["period"])
      expect(h.attempts).toHaveLength(0)
    }
  )
})

describe("a value the application does not know", () => {
  it("lets another field change, but not the key, the record or itself", () => {
    const h = shown(row({ note: undefined }))
    expect(h.now().remove).toBeUndefined()
    expect(h.now().removeBlocked).toBe("unknown-value")
    expect(h.form.change("note", "mine")).toBe(false)
    h.form.change("price", "12")
    expect(h.now()).toMatchObject({ canSave: true, saveBlocked: undefined })
    h.form.change("goods", "ham")
    expect(h.now()).toMatchObject({
      canSave: false,
      saveBlocked: "unknown-value",
    })
    expect(h.form.save()).toBe(false)
  })

  it("in the key allows no write at all", () => {
    const h = shown(row({ goods: undefined }))
    expect(h.now()).toMatchObject({
      ...{ open: false, saveBlocked: "unknown-value" },
      ...{ remove: undefined, removeBlocked: "unknown-value" },
    })
    expect(h.form.change("price", "12")).toBe(false)
  })

  it("is not an empty one when the record is judged", async () => {
    const h = shown(row({ note: null }))
    h.now().remove!()
    await h.last().refuse("conflict", { operationIndex: 0 })
    h.read(ready(row({ note: undefined })))
    expect(h.in("foreign")).toMatchObject({
      ...{ differs: ["note"], keepMine: undefined },
      saveBlocked: "unknown-value",
    })
  })
})

const AT = (operationIndex: number) => ({ operationIndex })
type Outcome = [
  state: "conflict" | "unknown",
  over?: { operationIndex: number },
]
const MINE_MOVED = row({ period: DECEMBER, price: "12.00" })

describe("the judgement by the re-read record", () => {
  // Вихід: стан; `rows` — перечитане за ключами, які форма просить.
  it.each<
    [
      string,
      () => ReturnType<typeof opened>,
      Outcome,
      (Values | null)[],
      string,
    ]
  >([
    [
      "change, mine is there",
      changed,
      ["unknown"],
      [row({ price: "12.00" })],
      "written",
    ],
    [
      "change, mine is there, a foreign one beside",
      changed,
      ["unknown"],
      [row({ price: "12", note: "theirs" })],
      "written",
    ],
    ["change, the seen one is there", changed, ["unknown"], [row()], "editing"],
    [
      "change, the seen one is back after a conflict",
      changed,
      ["conflict", AT(0)],
      [row({ note: "theirs" })],
      "editing",
    ],
    [
      "change, another value",
      changed,
      ["conflict", AT(0)],
      [row({ price: "11" })],
      "foreign",
    ],
    [
      "change, a lost answer and another value",
      changed,
      ["unknown"],
      [row({ price: "11" })],
      "foreign",
    ],
    ["change, no record", changed, ["conflict", AT(0)], [null], "gone"],
    [
      "add, mine is there",
      saved(added),
      ["unknown"],
      [row({ period: DECEMBER, price: "12", note: "default" })],
      "written",
    ],
    ["add, nothing is there", saved(added), ["unknown"], [null], "editing"],
    [
      "add, another record after a lost answer",
      saved(added),
      ["unknown"],
      [row({ period: DECEMBER })],
      "foreign",
    ],
    [
      "add, a taken key whose sent price is the same, the note is not seen",
      saved(added),
      ["conflict", AT(0)],
      [row({ period: DECEMBER, price: "12", note: "theirs" })],
      "keyTaken",
    ],
    [
      "add of a note only, a taken key with a price",
      saved(() => {
        const h = opened(NEW)
        h.form.change("period", DECEMBER)
        h.form.change("note", "bank")
        return h
      }),
      ["conflict", AT(0)],
      [row({ period: DECEMBER, price: "99" })],
      "keyTaken",
    ],
    [
      "add without a field, a taken key",
      saved(() => opened({ target: { initial: MOVED } })),
      ["conflict", AT(0)],
      [row({ period: DECEMBER })],
      "keyTaken",
    ],
    [
      "add in a register without fields, a taken key",
      saved(() => opened({ register: FLAGS, target: { initial: FLAG } })),
      ["conflict", AT(0)],
      [FLAG],
      "keyTaken",
    ],
    [
      "add in a register without fields, a lost answer",
      saved(() => opened({ register: FLAGS, target: { initial: FLAG } })),
      ["unknown"],
      [FLAG],
      "written",
    ],
    [
      "move, a taken key with a record like mine and the old one is gone",
      moved,
      ["conflict", AT(1)],
      [null, MINE_MOVED],
      "keyTaken",
    ],
    [
      "add, the key is taken",
      saved(added),
      ["conflict", AT(0)],
      [row({ period: DECEMBER })],
      "keyTaken",
    ],
    [
      "add, the taken key is free again",
      saved(added),
      ["conflict", AT(0)],
      [null],
      "editing",
    ],
    [
      "move, mine is there and the old is not",
      moved,
      ["unknown"],
      [null, MINE_MOVED],
      "written",
    ],
    [
      "move, mine is there but not whole",
      moved,
      ["unknown"],
      [null, { ...MINE_MOVED, note: "theirs" }],
      "foreign",
    ],
    ["move, nothing happened", moved, ["unknown"], [row(), null], "editing"],
    [
      "move, a lost answer, a record like mine but the old one stands",
      moved,
      ["unknown"],
      [row(), MINE_MOVED],
      "editing",
    ],
    [
      "move, a record like mine but the old one stands",
      moved,
      ["conflict", AT(1)],
      [row(), MINE_MOVED],
      "keyTaken",
    ],
    [
      "move, the key is taken",
      moved,
      ["conflict", AT(1)],
      [row(), row({ period: DECEMBER })],
      "keyTaken",
    ],
    [
      "move, the old record is another one",
      moved,
      ["conflict", AT(0)],
      [row({ note: "theirs" }), null],
      "foreign",
    ],
    [
      "move, the old one was removed",
      moved,
      ["conflict", AT(0)],
      [null, null],
      "gone",
    ],
    [
      "move, the old one was removed and the new key is not mine",
      moved,
      ["conflict", AT(0)],
      [null, row({ period: DECEMBER })],
      "gone",
    ],
    [
      "move, a lost answer beside a foreign record of the key",
      moved,
      ["unknown"],
      [row(), row({ period: DECEMBER })],
      "editing",
    ],
    ["remove, no record", removed, ["unknown"], [null], "deleted"],
    ["remove, the record stands", removed, ["unknown"], [row()], "editing"],
    [
      "remove, another value",
      removed,
      ["conflict", AT(0)],
      [row({ note: "theirs" })],
      "foreign",
    ],
  ])("%s", async (_, start, [state, over], rows, verdict) => {
    const h = start()
    await h.last().refuse(state, over)
    expect(h.in("checking").reads).toHaveLength(rows.length)
    rows.forEach((values, at) => {
      expect(h.now().state).toBe("checking")
      h.read(ready(values), at)
    })
    expect(h.now().state).toBe(verdict)
  })

  it("asks for both keys of a move, the new one cut to its step", async () => {
    const h = moved()
    expect(h.now().reads).toEqual([KEY])
    await h.last().refuse("unknown")
    expect(h.now().reads).toEqual([KEY, MOVED])
  })

  it("waits for a view that is confirmed after the answer", async () => {
    const h = shown()
    h.form.change("price", "12")
    h.form.save()
    // Відповідь на читання, яке почалося до запису.
    h.read(ready(row()))
    await h.last().refuse("unknown")
    expect(h.in("checking")).toMatchObject({ canSave: false, open: false })
    h.read(unconfirmed(row()))
    h.read({ ...ready(row()), status: "refreshing" })
    expect(h.now().state).toBe("checking")
    h.read(ready(row({ price: "12" })))
    expect(h.now().state).toBe("written")
  })

  it("a failed re-read is «unknown» until another one; no write meanwhile", async () => {
    const h = moved()
    await h.last().refuse("unknown")
    h.read(failed("command.unavailable"), 1)
    expect(h.now().state).toBe("checking")
    h.read(ready(row()), 0)
    expect(h.in("unknown")).toMatchObject({
      ...{ canSave: false, remove: undefined, unsent: true },
      readError: { code: "command.unavailable" },
    })
    expect(h.form.save()).toBe(false)
    h.read({ ...unconfirmed(null), status: "refreshing" }, 1)
    expect(h.now().state).toBe("checking")
    h.read(ready(null), 1)
    expect(h.in("editing")).toMatchObject({
      ...{ notWritten: "save", canSave: true, reads: [KEY] },
      values: { period: "2026-12-15T09:00:00Z", price: "12" },
    })
  })

  it.each<[string, () => ReturnType<typeof opened>, number]>([
    ["add", saved(added), 0],
    ["move", moved, 1],
  ])(
    "a late write of the lost %s, found by its repeat, is written",
    async (_, start, at) => {
      const h = start()
      await h.last().refuse("unknown")
      if (at === 1) h.read(ready(row()), 0)
      h.read(ready(null), at)
      expect(h.in("editing").notWritten).toBe("save")
      h.form.save()
      await h.last().refuse("conflict", AT(0))
      if (at === 1) h.read(ready(null), 0)
      h.read(ready(MINE_MOVED), at)
      expect(h.now().state).toBe("written")
    }
  )

  it("a lost attempt at another key says nothing of a taken one", async () => {
    const h = saved(added)()
    await h.last().refuse("unknown")
    h.read(ready(null))
    h.form.change("goods", "ham")
    h.form.save()
    await h.last().refuse("conflict", AT(0))
    h.read(ready(row({ goods: "ham", period: DECEMBER, price: "12" })))
    expect(h.now().state).toBe("keyTaken")
  })

  it("a repeat is one more press and sends the same", async () => {
    const h = changed()
    await h.last().refuse("unknown")
    h.read(ready(row()))
    expect(h.attempts).toHaveLength(1)
    const first = h.sent()
    expect(h.form.save()).toBe(true)
    expect(h.attempts).toHaveLength(2)
    expect(h.sent()).toEqual(first)
  })
})

describe("the choice after a foreign change", () => {
  async function foreign(theirs: Values, over: Values = {}) {
    const h = shown()
    h.form.change("price", "12")
    for (const [name, value] of Object.entries(over)) h.form.change(name, value)
    h.form.save()
    await h.last().refuse("conflict", AT(0))
    h.read(ready(theirs))
    return h
  }

  it("shows theirs beside mine", async () => {
    const h = await foreign(row({ price: "11", note: "theirs" }))
    expect(h.in("foreign")).toMatchObject({
      ...{ action: "save", differs: ["price"], unsent: true },
      ...{ values: { price: "12" }, server: { price: "11", note: "theirs" } },
    })
  })

  it("«keep mine» stands on the re-read value, not on the seen one", async () => {
    const h = await foreign(row({ price: "11", note: "theirs" }))
    expect(h.in("foreign").keepMine!()).toBe(true)
    expect(h.sent()).toEqual([
      {
        ...{ mode: "merge", filter: KEY },
        ...{ records: [{ price: "12" }], expected: [{ price: "11" }] },
      },
    ])
  })

  it("«keep mine» does not send a field typed back to its old value", async () => {
    const h = shown()
    h.form.change("note", "x")
    h.form.change("note", "bank")
    h.form.change("price", "12")
    h.form.save()
    await h.last().refuse("conflict", AT(0))
    h.read(ready(row({ price: "11", note: "theirs" })))
    h.in("foreign").keepMine!()
    expect(h.sent()!.map(({ records }) => records)).toEqual([[{ price: "12" }]])
  })

  it("«keep mine» of a move carries the foreign change of an untouched field", async () => {
    const h = moved()
    await h.last().refuse("conflict", AT(0))
    h.read(ready(row({ note: "theirs" })), 0)
    h.read(ready(null), 1)
    h.in("foreign").keepMine!()
    expect(h.sent()).toEqual([
      {
        ...{ mode: "replace", filter: KEY, records: [] },
        expected: [{ price: "10.00", note: "theirs" }],
      },
      {
        ...{ mode: "merge", filter: MOVED },
        ...{ records: [{ price: "12", note: "theirs" }], expected: [] },
      },
    ])
  })

  it("«keep mine» of a removed record is a new one with every field", async () => {
    const h = changed()
    await h.last().refuse("conflict", AT(0))
    h.read(ready(null))
    expect(h.in("gone").keepMine!()).toBe(true)
    expect(h.sent()).toEqual([
      {
        ...{
          mode: "merge",
          filter: { ...KEY, period: "2026-11-01T00:00:00Z" },
        },
        ...{ records: [{ price: "12", note: "bank" }], expected: [] },
      },
    ])
    // Далі це новий запис: зайнятий ключ чужого не торкає.
    await h.last().refuse("conflict", AT(0))
    h.read(ready(row({ price: "5" })))
    expect(h.in("keyTaken")).toMatchObject({
      key: { ...KEY, period: "2026-11-01T00:00:00Z" },
      values: { price: "12", note: "bank" },
    })
  })

  it.each<[string, Values]>([
    ["an unknown value", row({ note: undefined })],
    ["a field that was not read", { ...KEY, price: "10.00" }],
  ])(
    "«keep mine» of a removed record is not offered over %s",
    async (_, seen) => {
      const h = shown(seen)
      h.form.change("price", "12")
      h.form.save()
      await h.last().refuse("conflict", AT(0))
      h.read(ready(null))
      expect(h.in("gone")).toMatchObject({
        keepMine: undefined,
        saveBlocked: "unknown-value",
      })
    }
  )

  it("«keep mine» after a lost add changes only what the user entered", async () => {
    // Примітку дало типове значення: чужа лишається, хоч її й було послано.
    const h = added({
      target: { initial: { ...KEY, note: "std" } },
    })
    h.form.save()
    await h.last().refuse("unknown")
    h.read(ready(row({ period: DECEMBER, price: "11", note: "theirs" })))
    expect(h.in("foreign").differs).toEqual(["price", "note"])
    h.in("foreign").keepMine!()
    expect(h.sent()).toEqual([
      {
        ...{ mode: "merge", filter: STORED },
        ...{ records: [{ price: "12" }], expected: [{ price: "11" }] },
      },
    ])
    await h.last().ok()
    expect(h.in("written").key).toEqual(MOVED)
  })

  it("«keep mine» after a lost add does not send a default typed back", async () => {
    const h = added({ target: { initial: { ...KEY, note: "std" } } })
    h.form.change("note", "x")
    h.form.change("note", "std")
    h.form.save()
    await h.last().refuse("unknown")
    h.read(ready(row({ period: DECEMBER, price: "11", note: "theirs" })))
    h.in("foreign").keepMine!()
    expect(h.sent()!.map(({ records }) => records)).toEqual([[{ price: "12" }]])
  })

  it("«keep mine» of a removed record, its answer lost, leaves a foreign price", async () => {
    const h = shown()
    h.form.change("note", "mine")
    h.form.save()
    await h.last().refuse("conflict", AT(0))
    h.read(ready(null))
    h.in("gone").keepMine!()
    await h.last().refuse("unknown")
    h.read(ready(row({ price: "100", note: "mine" })))
    expect(h.in("foreign").differs).toEqual(["price"])
    // Ціни людина не вводила: своє вже на місці, писати нема чого.
    expect(h.in("foreign").keepMine!()).toBe(true)
    expect(h.in("written").key).toMatchObject({ goods: "tea" })
    expect(h.attempts).toHaveLength(2)
  })

  it("a move beside a foreign value equal to mine names what changed", async () => {
    const h = moved()
    await h.last().refuse("conflict", AT(0))
    h.read(ready(row({ price: "12" })), 0)
    h.read(ready(null), 1)
    expect(h.in("foreign").differs).toEqual(["price"])
  })

  it("«keep mine» after a lost move goes on with the record of the new key", async () => {
    const h = moved()
    await h.last().refuse("unknown")
    h.read(ready(null), 0)
    h.read(ready(row({ period: DECEMBER, price: "13", note: "theirs" })), 1)
    h.in("foreign").keepMine!()
    expect(h.sent()).toEqual([
      {
        ...{ mode: "merge", filter: STORED },
        ...{ records: [{ price: "12" }], expected: [{ price: "13" }] },
      },
    ])
  })

  it("«keep mine» with nothing left to write is written", async () => {
    const h = moved()
    await h.last().refuse("unknown")
    h.read(ready(null), 0)
    h.read(ready({ ...MINE_MOVED, note: "theirs" }), 1)
    expect(h.in("foreign").keepMine!()).toBe(true)
    expect(h.in("written").key).toEqual(MOVED)
    expect(h.attempts).toHaveLength(1)
  })

  it("«keep mine» of a deletion deletes the record as it is shown", async () => {
    const h = removed()
    await h.last().refuse("conflict", AT(0))
    h.read(ready(row({ price: "11" })))
    expect(h.in("foreign").action).toBe("remove")
    h.in("foreign").keepMine!()
    expect(h.sent()).toMatchObject([
      { mode: "replace", expected: [{ price: "11", note: "bank" }] },
    ])
    await h.last().ok()
    expect(h.in("deleted").key).toEqual(KEY)
  })

  it("«do not delete» keeps the input over the re-read record", async () => {
    const h = shown()
    h.form.change("note", "mine")
    h.now().remove!()
    await h.last().refuse("conflict", AT(0))
    h.read(ready(row({ price: "11" })))
    expect(h.in("foreign").takeTheirs).toBeUndefined()
    expect(h.in("foreign").keepRecord!()).toBe(true)
    expect(h.in("editing")).toMatchObject({
      ...{ seen: row({ price: "11" }), unsent: true, notWritten: undefined },
      values: row({ price: "11", note: "mine" }),
    })
    // Бачене знову стале: набране стоїть на ньому.
    h.read(ready(row({ price: "14" })))
    expect(h.now().seen).toEqual(row({ price: "11" }))
    h.form.save()
    expect(h.sent()).toMatchObject([
      { records: [{ note: "mine" }], expected: [{ note: "bank" }] },
    ])
  })

  it("«do not delete» without input follows the view again", async () => {
    const h = removed()
    await h.last().refuse("conflict", AT(0))
    h.read(ready(row({ price: "11" })))
    const { keepRecord } = h.in("foreign")
    h.read(ready(row({ price: "13" })))
    expect(keepRecord!()).toBe(false)
    expect(h.in("foreign").keepRecord!()).toBe(true)
    h.read(ready(row({ price: "14" })))
    expect(h.in("editing").seen).toEqual(row({ price: "14" }))
  })

  it("«do not delete» is only of a deletion", async () => {
    const h = await foreign(row({ price: "11" }))
    expect(h.in("foreign").keepRecord).toBeUndefined()
  })

  it("«take theirs» drops the input and goes on with the re-read record", async () => {
    const h = await foreign(row({ price: "11" }))
    expect(h.in("foreign").takeTheirs!()).toBe(true)
    expect(h.in("editing")).toMatchObject({
      ...{ seen: row({ price: "11" }), values: row({ price: "11" }) },
      ...{ unsent: false, notWritten: undefined },
    })
    // До нової правки запис знову йде за показом.
    h.read(ready(row({ price: "14" })))
    expect(h.now().seen).toEqual(row({ price: "14" }))
  })

  it("«take theirs» of a removed record drops the input", async () => {
    const h = changed()
    await h.last().refuse("conflict", AT(0))
    h.read(ready(null))
    expect(h.in("gone").unsent).toBe(true)
    expect(h.in("gone").takeTheirs!()).toBe(true)
    expect(h.in("gone")).toMatchObject({ unsent: false, takeTheirs: undefined })
    expect(h.form.atRisk()).toBe("nothing")
  })

  it("a choice made over an older foreign value changes nothing", async () => {
    const h = await foreign(row({ price: "11" }))
    const { keepMine, takeTheirs } = h.in("foreign")
    h.read(ready(row({ price: "13" })))
    expect(h.in("foreign").server.price).toBe("13")
    expect([keepMine!(), takeTheirs!()]).toEqual([false, false])
    expect(h.attempts).toHaveLength(1)
    expect(h.in("foreign").values.price).toBe("12")
  })
})

describe("a refusal", () => {
  it.each([
    [
      "of another code with the number of the new key",
      { code: "command.forbidden", operationIndex: 1 },
    ],
    ["of a broken rule", { code: "command.constraint", operationIndex: 1 }],
  ] as const)("%s is its own reason, not a taken key", async (_, error) => {
    const h = moved()
    await h.last().refuse("failed", error)
    expect(h.in("refused")).toMatchObject({
      ...{ action: "save", error, canSave: true, open: true, unsent: true },
      ...{ values: { price: "12" }, reads: [KEY] },
    })
  })

  const PRICE = { path: "records.0.price", pathKind: "record" } as const
  it.each<[string, () => ReturnType<typeof opened>, object, string[]]>([
    ["an add", saved(added), { ...PRICE, operationIndex: 0 }, ["price"]],
    ["a change", changed, { ...PRICE, operationIndex: 0 }, ["price"]],
    [
      "a move, of its new record",
      moved,
      { ...PRICE, operationIndex: 1 },
      ["price"],
    ],
    [
      "a move, of its old record",
      moved,
      { path: "filter.period", pathKind: "record", operationIndex: 0 },
      [],
    ],
    [
      "a removal",
      removed,
      { path: "filter.period", pathKind: "record", operationIndex: 0 },
      [],
    ],
    ["a change, without a number", changed, PRICE, []],
  ])("names the fields of %s", async (_, start, error, places) => {
    const h = start()
    await h.last().refuse("failed", error)
    expect(h.in("refused").places).toEqual(places)
  })

  it("goes away with an edit of its field; a general one stays until the next save", async () => {
    const h = changed()
    await h.last().refuse("failed", { ...PRICE, operationIndex: 0 })
    h.form.change("note", "x")
    expect(h.now().state).toBe("refused")
    h.form.change("price", "13")
    expect(h.now().state).toBe("editing")
    h.form.save()
    await h.last().refuse("failed")
    h.form.change("price", "14")
    expect(h.in("refused").places).toEqual([])
    h.form.save()
    expect(h.now().state).toBe("writing")
  })

  it.each<[string, Partial<CommandError>]>([
    [
      "about another object",
      { object: { kind: "Document", name: "Order" }, operationIndex: 1 },
    ],
    [
      "about another register",
      {
        object: { kind: "InformationRegister", name: "Other" },
        operationIndex: 0,
      },
    ],
    ["about no object", { object: undefined, operationIndex: 1 }],
    ["about no operation", {}],
  ])(
    "a conflict %s is a refusal, not judged by the record",
    async (_, over) => {
      const h = moved()
      await h.last().refuse("conflict", over)
      expect(h.in("refused")).toMatchObject({
        ...{ action: "save", canSave: true, unsent: true, reads: [KEY] },
        ...{ error: { code: "command.conflict" }, values: { price: "12" } },
      })
      // Перечитаний запис уже чужий: форма його не судить і набраного не чіпає.
      h.read(ready(row({ price: "11" })))
      expect(h.in("refused").seen).toEqual(row())
    }
  )

  it("of a taken key leaves the old record and takes another key", async () => {
    const h = moved()
    await h.last().refuse("conflict", AT(1))
    h.read(ready(row()), 0)
    h.read(ready(row({ period: DECEMBER })), 1)
    expect(h.in("keyTaken")).toMatchObject({ key: MOVED, reads: [KEY] })
    h.form.change("note", "still taken")
    expect(h.now().state).toBe("keyTaken")
    h.form.change("goods", "ham")
    expect(h.now().state).toBe("editing")
    h.form.save()
    expect(h.sent()).toMatchObject([
      { filter: KEY, expected: [{ price: "10.00", note: "bank" }] },
      { filter: { ...MOVED, goods: "ham" }, expected: [] },
    ])
  })
})

describe("rights", () => {
  it("a lost `write` keeps the input and offers no write", async () => {
    const h = shown()
    h.form.change("price", "12")
    h.form.setRights({ read: true, write: false })
    expect(h.in("editing")).toMatchObject({
      ...{ writable: false, open: false, canSave: false, remove: undefined },
      ...{ unsent: true, values: { price: "12" } },
    })
    expect(h.form.save()).toBe(false)
    h.form.setRights({ read: true, write: true })
    expect(h.form.save()).toBe(true)
    await h.last().refuse("conflict", AT(0))
    h.read(ready(row({ price: "11" })))
    const { keepMine } = h.in("foreign")
    h.form.setRights({ read: true, write: false })
    expect(h.in("foreign").keepMine).toBeUndefined()
    expect(keepMine!()).toBe(false)
    expect(h.in("foreign").takeTheirs!()).toBe(true)
  })

  it.each<[string, (h: ReturnType<typeof opened>) => void]>([
    ["the right", (h) => h.form.setRights({ read: false, write: true })],
    ["the session", (h) => h.read({ ...ready(null), status: "purged" })],
    ["a refused read", (h) => h.read(failed("command.forbidden"))],
  ])("a lost read (%s) erases the record and the input", (_, lose) => {
    const h = shown()
    h.form.change("price", "12")
    lose(h)
    expect(h.in("purged")).toMatchObject({
      ...{ values: {}, seen: undefined, unsent: false, open: false },
      ...{ canSave: false, remove: undefined },
    })
    expect(h.now().edited.size).toBe(0)
    expect(h.form.atRisk()).toBe("nothing")
    expect(h.form.change("price", "1")).toBe(false)
  })

  it("a read lost in flight: the late answer brings nothing back", async () => {
    const h = changed()
    h.form.setRights({ read: false, write: false })
    await h.last().refuse("conflict", AT(0))
    expect(h.in("purged").values).toEqual({})
    // Право повернулось: запис читається наново, без набраного.
    h.read(ready(row()))
    expect(h.now().state).toBe("purged")
    h.form.setRights({ read: true, write: true })
    h.read(ready(row({ price: "11" })))
    expect(h.in("editing").values).toEqual(row({ price: "11" }))
  })

  it("a new record is erased too", () => {
    const h = added()
    h.form.setRights({ read: false, write: false })
    h.form.setRights({ read: true, write: true })
    expect(h.in("purged").values).toEqual({})
    expect(h.form.save()).toBe(false)
  })

  it("rows that left the view for a new check of rights keep the input", () => {
    const h = shown()
    h.form.change("price", "12")
    h.read({ ...unconfirmed(null), status: "loading" })
    expect(h.in("editing").values).toEqual(row({ price: "12" }))
  })
})

describe("what leaving would lose", () => {
  it("follows the input and the attempt", async () => {
    const h = shown()
    expect(h.form.atRisk()).toBe("nothing")
    h.form.change("price", "12")
    expect(h.form.atRisk()).toBe("unsaved")
    h.form.save()
    expect(h.form.atRisk()).toBe("saving")
    await h.last().refuse("unknown")
    expect(h.form.atRisk()).toBe("unsaved")
    h.read(ready(row({ price: "12" })))
    expect(h.form.atRisk()).toBe("nothing")
  })

  it("asks while nobody knows whether the record was deleted", async () => {
    const h = removed()
    await h.last().refuse("unknown")
    expect(h.form.atRisk()).toBe("unsaved")
    h.read(ready(row()))
    expect(h.in("editing").notWritten).toBe("remove")
    expect(h.form.atRisk()).toBe("nothing")
  })

  it("a new record with initial values only loses nothing", () => {
    const h = opened(NEW)
    expect(h.in("editing").unsent).toBe(false)
    expect(h.form.atRisk()).toBe("nothing")
    h.form.change("period", NOVEMBER)
    expect(h.form.atRisk()).toBe("unsaved")
  })
})

function removed() {
  const h = shown()
  h.now().remove!()
  return h
}

function saved(start: () => ReturnType<typeof opened>) {
  return () => {
    const h = start()
    h.form.save()
    return h
  }
}
